import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
} from 'react';
import {
  applySlackFormatCommand,
  applySlackLinkInsert,
  handleSlackRichEnter,
  handleSlackRichPaste,
  normalizeSafeSlackLinkUrl,
  normalizeToSlackMrkdwn,
  type SlackFormatCommand,
} from '../../../../shared/slack-rich-text';
import type {
  SlackContextMessage,
  SlackMentionCandidate,
  SlackPickedMention,
  SlackReplyAssistAction,
  SlackReplyAssistTone,
  SlackTodoCounts,
  SlackTodoDraft,
  SlackTodoItem,
  SpacefoldDeskApi,
} from '../../../../shared/types';
import type { StatusTone } from '../../../components/ui';
import { createClientId, getErrorMessage } from '../../../lib/bridge';
import { assertNever } from '../../../lib/exhaustive';
import { useLocalStorageFlag, type SetLocalStorageFlag } from '../../../lib/useLocalStorageFlag';
import {
  applyMentionSelection,
  countMentionOccurrencesBefore,
  detectActiveMentionQuery,
  encodeSlackMentions,
  extractContextMentionIds,
  filterMentionCandidates,
  insertMentionTriggerAtCursor,
  reconcilePickedMentionsAfterRewrite,
  type ActiveMentionQuery,
  type PickedSlackMention,
  type SlackMentionOption,
} from '../slack-mentions';
import {
  isDirectMessage,
  type EnsureSlackContextResult,
  type SlackActivePopover,
} from '../slack-ui-utils';

const SLACK_FORMAT_BAR_STORAGE_KEY = 'spacefold-desk:slack-composer-format-bar';
const DRAFT_SAVE_DEBOUNCE_MS = 400;
const ACTIVE_FOCUS_CONFLICT_WINDOW_MS = 1500;

export interface SlackComposerAssistInFlight {
  readonly todoId: number;
  readonly action: SlackReplyAssistAction;
  readonly requestId: string;
}

export interface SlackComposerDraftCache {
  draftsByTodoId: Readonly<Record<number, string>>;
  previousDraftByTodoId: Readonly<Record<number, string>>;
  pickedMentionsByTodoId: Readonly<Record<number, readonly PickedSlackMention[]>>;
  streamingTextByTodoId: Readonly<Record<number, string>>;
  selectedTone: SlackReplyAssistTone;
  replyInFlightTodoId: number | null;
  assistInFlight: SlackComposerAssistInFlight | null;
  focusedTodoId: number | null;
  readonly lastLocalEditAtByTodoId: Record<number, number>;
  readonly pendingSaveTimers: Map<number, ReturnType<typeof setTimeout>>;
  readonly listeners: Set<() => void>;
}

export function createSlackComposerDraftCache(): SlackComposerDraftCache {
  return {
    draftsByTodoId: {},
    previousDraftByTodoId: {},
    pickedMentionsByTodoId: {},
    streamingTextByTodoId: {},
    selectedTone: 'default',
    replyInFlightTodoId: null,
    assistInFlight: null,
    focusedTodoId: null,
    lastLocalEditAtByTodoId: {},
    pendingSaveTimers: new Map(),
    listeners: new Set(),
  };
}

function notifyComposerCache(cache: SlackComposerDraftCache): void {
  for (const listener of cache.listeners) {
    listener();
  }
}

function toPersistedMentions(mentions: readonly PickedSlackMention[]): SlackPickedMention[] {
  return mentions.slice(0, 64).map((item) => ({
    displayName: item.label,
    token: item.token,
  }));
}

function fromPersistedMentions(mentions: readonly SlackPickedMention[]): readonly PickedSlackMention[] {
  return mentions.map((item) => ({
    label: item.displayName,
    token: item.token,
  }));
}

export function cancelPendingDraftSave(cache: SlackComposerDraftCache, todoId: number): void {
  const existing = cache.pendingSaveTimers.get(todoId);
  if (existing !== undefined) {
    clearTimeout(existing);
    cache.pendingSaveTimers.delete(todoId);
  }
}

export function clearAllPendingDraftSaves(cache: SlackComposerDraftCache): void {
  for (const timer of cache.pendingSaveTimers.values()) {
    clearTimeout(timer);
  }
  cache.pendingSaveTimers.clear();
}

export function schedulePersistDraft(
  api: SpacefoldDeskApi,
  cache: SlackComposerDraftCache,
  todoId: number,
): void {
  cancelPendingDraftSave(cache, todoId);
  const timer = setTimeout(() => {
    cache.pendingSaveTimers.delete(todoId);
    const draftText = cache.draftsByTodoId[todoId] ?? '';
    const pickedMentions = toPersistedMentions(cache.pickedMentionsByTodoId[todoId] ?? []);
    void api
      .saveSlackDraft({
        todoId,
        draftText,
        pickedMentions,
      })
      .catch(() => undefined);
  }, DRAFT_SAVE_DEBOUNCE_MS);
  cache.pendingSaveTimers.set(todoId, timer);
}

export function hydrateComposerDraftsFromServer(
  cache: SlackComposerDraftCache,
  drafts: readonly SlackTodoDraft[],
): void {
  if (drafts.length === 0) {
    return;
  }
  let changed = false;
  const nextDrafts = { ...cache.draftsByTodoId };
  const nextPicked = { ...cache.pickedMentionsByTodoId };

  for (const draft of drafts) {
    if (cache.lastLocalEditAtByTodoId[draft.todoId] !== undefined) {
      continue;
    }
    if (draft.draftText.length === 0 && draft.pickedMentions.length === 0) {
      continue;
    }
    nextDrafts[draft.todoId] = draft.draftText;
    nextPicked[draft.todoId] = fromPersistedMentions(draft.pickedMentions);
    changed = true;
  }

  if (changed) {
    cache.draftsByTodoId = nextDrafts;
    cache.pickedMentionsByTodoId = nextPicked;
    notifyComposerCache(cache);
  }
}

export function applyRemoteDraftUpdate(
  cache: SlackComposerDraftCache,
  todoId: number,
  draft: SlackTodoDraft | null,
): void {
  const isActivelyFocused = cache.focusedTodoId === todoId;
  const hasPendingLocalSave = cache.pendingSaveTimers.has(todoId);
  const lastLocalEditAt = cache.lastLocalEditAtByTodoId[todoId] ?? 0;

  if (draft === null) {
    if (isActivelyFocused && hasPendingLocalSave) {
      return;
    }
    if (!(todoId in cache.draftsByTodoId) && !(todoId in cache.pickedMentionsByTodoId)) {
      return;
    }
    const nextDrafts = { ...cache.draftsByTodoId };
    delete nextDrafts[todoId];
    cache.draftsByTodoId = nextDrafts;

    if (todoId in cache.pickedMentionsByTodoId) {
      const nextPicked = { ...cache.pickedMentionsByTodoId };
      delete nextPicked[todoId];
      cache.pickedMentionsByTodoId = nextPicked;
    }
    notifyComposerCache(cache);
    return;
  }

  if (isActivelyFocused) {
    const recentlyEditedLocally =
      hasPendingLocalSave ||
      Date.now() - lastLocalEditAt < ACTIVE_FOCUS_CONFLICT_WINDOW_MS ||
      draft.updatedAt <= lastLocalEditAt;
    if (recentlyEditedLocally) {
      return;
    }
  }

  const currentText = cache.draftsByTodoId[todoId] ?? '';
  const incomingMentions = fromPersistedMentions(draft.pickedMentions);
  const currentMentions = cache.pickedMentionsByTodoId[todoId] ?? [];
  const sameMentions =
    currentMentions.length === incomingMentions.length &&
    currentMentions.every(
      (item, idx) =>
        item.label === incomingMentions[idx]?.label && item.token === incomingMentions[idx]?.token,
    );

  if (currentText === draft.draftText && sameMentions) {
    return;
  }

  cache.draftsByTodoId = { ...cache.draftsByTodoId, [todoId]: draft.draftText };
  cache.pickedMentionsByTodoId = {
    ...cache.pickedMentionsByTodoId,
    [todoId]: incomingMentions,
  };
  notifyComposerCache(cache);
}

export function applyComposerAssistStream(
  cache: SlackComposerDraftCache,
  event: {
    readonly todoId: number;
    readonly action: SlackReplyAssistAction;
    readonly requestId?: string;
    readonly fullText: string;
    readonly done: boolean;
  },
): void {
  if (event.action === 'summarize') {
    return;
  }
  const active = cache.assistInFlight;
  if (!active || active.todoId !== event.todoId || active.action !== event.action) {
    return;
  }
  if (event.requestId && active.requestId && event.requestId !== active.requestId) {
    return;
  }
  cache.streamingTextByTodoId = {
    ...cache.streamingTextByTodoId,
    [event.todoId]: event.fullText,
  };
  notifyComposerCache(cache);
}

export interface AgyToneOptionSpec {
  readonly id: SlackReplyAssistTone;
  readonly label: string;
}

export const AGY_TONE_OPTIONS: readonly AgyToneOptionSpec[] = [
  { id: 'default', label: '默认' },
  { id: 'concise', label: '简短确认' },
  { id: 'polite_decline', label: '礼貌推迟' },
  { id: 'ask_details', label: '追问细节' },
  { id: 'pro_en', label: '专业英文' },
];

export interface AgyAssistActionSpec {
  readonly action: SlackReplyAssistAction;
  readonly label: string;
  readonly shortLabel: string;
  readonly requiresDraft: boolean;
  readonly title: string;
}

export const AGY_ASSIST_ACTIONS: readonly AgyAssistActionSpec[] = [
  {
    action: 'draft',
    label: 'AGY 拟草稿',
    shortLabel: '拟草稿',
    requiresDraft: false,
    title: '结合原消息与上下文生成草稿；若输入框已写要点，则按要点扩写为自然回复（仅填草稿、不自动发送）',
  },
  {
    action: 'translate_en',
    label: '转英语',
    shortLabel: '转英语',
    requiresDraft: true,
    title: '将当前草稿翻译为地道简洁的职场英语（保留 @mention 和代码块）',
  },
  {
    action: 'translate_zh',
    label: '转中文',
    shortLabel: '转中文',
    requiresDraft: true,
    title: '将当前草稿翻译为自然简洁的职场中文',
  },
  {
    action: 'polish',
    label: '润色精简',
    shortLabel: '润色',
    requiresDraft: true,
    title: '保持原语种，优化表达更清晰干练',
  },
];

function assistSuccessLabel(action: SlackReplyAssistAction): string {
  switch (action) {
    case 'draft':
      return 'AGY 已拟好回复草稿';
    case 'translate_en':
      return 'AGY 已转为英语';
    case 'translate_zh':
      return 'AGY 已转为中文';
    case 'polish':
      return 'AGY 已完成润色精简';
    case 'summarize':
      return 'AGY 已生成线程摘要';
    default:
      return assertNever(action, 'Unhandled SlackReplyAssistAction');
  }
}

export interface ReplySuccessPayload {
  readonly todoId: number;
  readonly counts?: SlackTodoCounts;
  readonly dm: boolean;
  readonly sendToMainChannel: boolean;
}

export interface UseSlackComposerOptions {
  readonly api: SpacefoldDeskApi;
  readonly todo: SlackTodoItem;
  readonly cachedContextMessages: readonly SlackContextMessage[];
  readonly mentionTargets: readonly SlackMentionCandidate[];
  readonly activePopover: SlackActivePopover;
  readonly externalAgyBusy?: boolean;
  readonly onSetActivePopover: (popover: SlackActivePopover) => void;
  readonly ensureContextForTodo: (todoId: number) => Promise<EnsureSlackContextResult>;
  readonly draftCacheRef: RefObject<SlackComposerDraftCache>;
  readonly onBeginLocalMutation: () => void;
  readonly onEndLocalMutation: (options: {
    readonly refresh: boolean;
    readonly counts?: SlackTodoCounts;
  }) => Promise<void>;
  readonly onReplySuccess: (payload: ReplySuccessPayload) => void;
  readonly onSubmittingChange?: (submitting: boolean) => void;
  readonly onNotify: (message: string, tone: StatusTone) => void;
}

export interface UseSlackComposerResult {
  readonly currentReplyDraft: string;
  readonly streamingReplyText: string;
  readonly hasPreviousDraft: boolean;
  readonly selectedTone: SlackReplyAssistTone;
  readonly setSelectedTone: (tone: SlackReplyAssistTone) => void;
  readonly formatBarOpen: boolean;
  readonly setFormatBarOpen: SetLocalStorageFlag;
  readonly effectivePreviewMode: boolean;
  readonly previewRenderedText: string;
  readonly sendToMainChannel: boolean;
  readonly setSendToMainChannel: (value: boolean) => void;
  readonly submittingReply: boolean;
  readonly assistingState: {
    readonly todoId: number;
    readonly action: SlackReplyAssistAction;
  } | null;
  readonly activeMention: ActiveMentionQuery | null;
  readonly mentionMenuVisible: boolean;
  readonly visibleMentionOptions: readonly SlackMentionOption[];
  readonly safeMentionIndex: number;
  readonly setMentionActiveIndex: (index: number) => void;
  readonly clearActiveMention: () => void;
  readonly linkLabelInput: string;
  readonly setLinkLabelInput: (value: string) => void;
  readonly linkUrlInput: string;
  readonly setLinkUrlInput: (value: string) => void;
  readonly linkUrlError: string | null;
  readonly setLinkUrlError: (value: string | null) => void;
  readonly linkUrlInputRef: RefObject<HTMLInputElement | null>;
  readonly replyTextareaRef: RefObject<HTMLTextAreaElement | null>;
  readonly mentionOptionRefs: RefObject<Record<number, HTMLButtonElement | null>>;
  readonly handleTextareaFocus: () => void;
  readonly handleTextareaBlur: () => void;
  readonly handleReplyDraftChange: (nextValue: string, cursorPos: number) => void;
  readonly handleReplyCaretSync: (text: string, cursorPos: number) => void;
  readonly handleReplyKeyDown: (event: ReactKeyboardEvent<HTMLTextAreaElement>) => void;
  readonly handleReplyPaste: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
  readonly handleApplyFormatCommand: (command: SlackFormatCommand) => void;
  readonly handleOpenLinkPopover: () => void;
  readonly handleConfirmInsertLink: (event: FormEvent<HTMLFormElement>) => void;
  readonly handleClickMentionTrigger: () => void;
  readonly handleSelectMentionOption: (option: SlackMentionOption) => void;
  readonly handleTogglePreview: () => void;
  readonly handleAgyAssist: (action: SlackReplyAssistAction) => Promise<void>;
  readonly handleCancelAgyAssist: () => Promise<void>;
  readonly handleUndoAgyAssist: () => void;
  readonly handleExplicitReplySubmit: (event?: FormEvent<HTMLFormElement>) => Promise<void>;
}

export function useSlackComposer({
  api,
  todo,
  cachedContextMessages,
  mentionTargets,
  activePopover,
  externalAgyBusy = false,
  onSetActivePopover,
  ensureContextForTodo,
  draftCacheRef,
  onBeginLocalMutation,
  onEndLocalMutation,
  onReplySuccess,
  onSubmittingChange,
  onNotify,
}: UseSlackComposerOptions): UseSlackComposerResult {
  const [draftsByTodoId, setDraftsByTodoId] = useState<Readonly<Record<number, string>>>(
    () => draftCacheRef.current.draftsByTodoId,
  );
  const [previousDraftByTodoId, setPreviousDraftByTodoId] = useState<
    Readonly<Record<number, string>>
  >(() => draftCacheRef.current.previousDraftByTodoId);
  const [pickedMentionsByTodoId, setPickedMentionsByTodoId] = useState<
    Readonly<Record<number, readonly PickedSlackMention[]>>
  >(() => draftCacheRef.current.pickedMentionsByTodoId);
  const [streamingTextByTodoId, setStreamingTextByTodoId] = useState<
    Readonly<Record<number, string>>
  >(() => draftCacheRef.current.streamingTextByTodoId);
  const [selectedTone, setSelectedToneState] = useState<SlackReplyAssistTone>(
    () => draftCacheRef.current.selectedTone,
  );

  const [formatBarOpen, setFormatBarOpen] = useLocalStorageFlag(
    SLACK_FORMAT_BAR_STORAGE_KEY,
    true,
  );
  const [replyPreviewMode, setReplyPreviewMode] = useState<boolean>(false);
  const [sendToMainChannel, setSendToMainChannel] = useState<boolean>(false);
  const [submittingReply, setSubmittingReply] = useState<boolean>(
    () => draftCacheRef.current.replyInFlightTodoId !== null,
  );

  const [assistingState, setAssistingState] = useState<SlackComposerAssistInFlight | null>(
    () => draftCacheRef.current.assistInFlight,
  );

  const [activeMention, setActiveMention] = useState<ActiveMentionQuery | null>(null);
  const [mentionActiveIndex, setMentionActiveIndex] = useState<number>(0);

  const [linkLabelInput, setLinkLabelInput] = useState<string>('');
  const [linkUrlInput, setLinkUrlInput] = useState<string>('');
  const [linkUrlError, setLinkUrlError] = useState<string | null>(null);
  const linkSelectionRef = useRef<{ readonly start: number; readonly end: number }>({
    start: 0,
    end: 0,
  });

  const linkUrlInputRef = useRef<HTMLInputElement | null>(null);
  const replyTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const mentionOptionRefs = useRef<Record<number, HTMLButtonElement | null>>({});

  // Subscribe mounted composer to parent-held cache so drafts and in-flight locks survive tab unmount/remount
  useEffect(() => {
    const cache = draftCacheRef.current;
    const syncFromCache = (): void => {
      setDraftsByTodoId(cache.draftsByTodoId);
      setPreviousDraftByTodoId(cache.previousDraftByTodoId);
      setPickedMentionsByTodoId(cache.pickedMentionsByTodoId);
      setStreamingTextByTodoId(cache.streamingTextByTodoId);
      setSelectedToneState(cache.selectedTone);
      setSubmittingReply(cache.replyInFlightTodoId !== null);
      setAssistingState(cache.assistInFlight);
    };
    syncFromCache();
    cache.listeners.add(syncFromCache);
    return () => {
      cache.listeners.delete(syncFromCache);
      if (cache.focusedTodoId === activeTodoIdRef.current) {
        cache.focusedTodoId = null;
      }
    };
  }, [draftCacheRef]);

  // Reset ephemeral per-todo composer state when switching selected todo
  useEffect(() => {
    setSendToMainChannel(false);
    setActiveMention(null);
    setMentionActiveIndex(0);
    setReplyPreviewMode(false);
    setLinkUrlError(null);
  }, [todo.id]);

  // Keep activeMention in sync if another popover took focus
  useEffect(() => {
    if (activePopover !== 'mention' && activeMention !== null) {
      setActiveMention(null);
    }
  }, [activeMention, activePopover]);

  const linkPopoverOpen = activePopover === 'link';

  // Focus URL field when link insertion popover opens
  useEffect(() => {
    if (!linkPopoverOpen) {
      return;
    }
    const timer = window.setTimeout(() => {
      linkUrlInputRef.current?.focus();
      linkUrlInputRef.current?.select();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [linkPopoverOpen]);

  const todoId = todo.id;
  const todoIsDeleted = Boolean(todo.isDeleted);
  const externalAgyBusyRef = useRef<boolean>(externalAgyBusy);
  externalAgyBusyRef.current = externalAgyBusy;
  const activeTodoIdRef = useRef<number>(todoId);
  activeTodoIdRef.current = todoId;
  const selectedIsDm = isDirectMessage(todo);
  const currentReplyDraft = draftsByTodoId[todoId] ?? '';
  const streamingReplyText =
    assistingState?.todoId === todoId ? (streamingTextByTodoId[todoId] ?? '') : '';
  const hasPreviousDraft = previousDraftByTodoId[todoId] !== undefined;

  const setSelectedTone = useCallback(
    (tone: SlackReplyAssistTone): void => {
      const cache = draftCacheRef.current;
      cache.selectedTone = tone;
      notifyComposerCache(cache);
    },
    [draftCacheRef],
  );

  const handleTextareaFocus = useCallback((): void => {
    draftCacheRef.current.focusedTodoId = todoId;
  }, [draftCacheRef, todoId]);

  const handleTextareaBlur = useCallback((): void => {
    if (draftCacheRef.current.focusedTodoId === todoId) {
      draftCacheRef.current.focusedTodoId = null;
    }
  }, [draftCacheRef, todoId]);

  const focusComposerTextarea = useCallback((expectedTodoId?: number): void => {
    window.requestAnimationFrame(() => {
      if (expectedTodoId !== undefined && activeTodoIdRef.current !== expectedTodoId) {
        return;
      }
      const textarea = replyTextareaRef.current;
      if (textarea && !textarea.disabled && textarea.isConnected) {
        textarea.focus();
        const len = textarea.value.length;
        textarea.setSelectionRange(len, len);
      }
    });
  }, []);

  const updateCurrentDraft = useCallback(
    (nextValue: string): void => {
      const cache = draftCacheRef.current;
      cache.draftsByTodoId = { ...cache.draftsByTodoId, [todoId]: nextValue };
      cache.lastLocalEditAtByTodoId[todoId] = Date.now();
      notifyComposerCache(cache);
      schedulePersistDraft(api, cache, todoId);
    },
    [api, draftCacheRef, todoId],
  );

  const clearActiveMention = useCallback((): void => {
    setActiveMention(null);
    setMentionActiveIndex(0);
  }, []);

  const visibleMentionOptions = useMemo<readonly SlackMentionOption[]>(() => {
    if (activePopover !== 'mention' || activeMention === null) {
      return [];
    }
    const extracted = extractContextMentionIds(todo.displayText);
    const priorityNames = [
      todo.senderName,
      ...cachedContextMessages.map((msg) => msg.senderName),
    ];
    return filterMentionCandidates(mentionTargets, activeMention.query, {
      isDm: selectedIsDm,
      priorityUserIds: [todo.senderId, ...extracted.userIds],
      priorityGroupIds: extracted.groupIds,
      priorityNames,
      limit: 14,
    });
  }, [
    activeMention,
    activePopover,
    cachedContextMessages,
    mentionTargets,
    selectedIsDm,
    todo.displayText,
    todo.senderId,
    todo.senderName,
  ]);

  const mentionMenuVisible =
    activePopover === 'mention' &&
    activeMention !== null &&
    (visibleMentionOptions.length > 0 ||
      activeMention.query.length === 0 ||
      (!activeMention.query.includes(' ') && activeMention.query.length <= 16));

  const safeMentionIndex =
    visibleMentionOptions.length > 0
      ? Math.min(mentionActiveIndex, visibleMentionOptions.length - 1)
      : 0;

  useEffect(() => {
    if (!mentionMenuVisible) {
      return;
    }
    const el = mentionOptionRefs.current[safeMentionIndex];
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [mentionMenuVisible, safeMentionIndex]);

  const effectivePreviewMode = replyPreviewMode && currentReplyDraft.trim().length > 0;

  const previewRenderedText = useMemo<string>(() => {
    if (!effectivePreviewMode) {
      return '';
    }
    const picked = pickedMentionsByTodoId[todoId] ?? [];
    const labeledMentions: PickedSlackMention[] = picked.map((item) => {
      if (item.token.startsWith('<@') && item.token.endsWith('>') && !item.token.includes('|')) {
        return {
          label: item.label,
          token: `<@${item.token.slice(2, -1)}|${item.label}>`,
        };
      }
      if (
        item.token.startsWith('<!subteam^') &&
        item.token.endsWith('>') &&
        !item.token.includes('|')
      ) {
        return {
          label: item.label,
          token: `<!subteam^${item.token.slice('<!subteam^'.length, -1)}|@${item.label}>`,
        };
      }
      return item;
    });
    return normalizeToSlackMrkdwn(encodeSlackMentions(currentReplyDraft, labeledMentions), {
      stripFenceLanguage: true,
    });
  }, [currentReplyDraft, effectivePreviewMode, pickedMentionsByTodoId, todoId]);

  const applyTextareaEdit = useCallback(
    (nextText: string, selectionStart: number, selectionEnd: number): void => {
      updateCurrentDraft(nextText);
      setActiveMention(null);
      if (activePopover === 'mention') {
        onSetActivePopover('none');
      }
      window.requestAnimationFrame(() => {
        const textarea = replyTextareaRef.current;
        if (textarea) {
          textarea.focus();
          textarea.setSelectionRange(selectionStart, selectionEnd);
        }
      });
    },
    [activePopover, onSetActivePopover, updateCurrentDraft],
  );

  const handleSelectMentionOption = useCallback(
    (option: SlackMentionOption): void => {
      if (!activeMention) {
        return;
      }
      const { nextText, nextCursorPos } = applyMentionSelection(
        currentReplyDraft,
        activeMention.start,
        activeMention.end,
        option.insertLabel,
      );
      const cache = draftCacheRef.current;
      const existing = cache.pickedMentionsByTodoId[todoId] ?? [];
      const nextEntry: PickedSlackMention = {
        id: option.id,
        label: option.insertLabel,
        token: option.slackToken,
        handle: option.handle,
      };
      const sameLabelEntries = existing.filter((item) => item.label === option.insertLabel);
      const hasOnlySameTokenForLabel =
        sameLabelEntries.length > 0 &&
        sameLabelEntries.every((item) => item.token === option.slackToken);

      let nextPicked: readonly PickedSlackMention[];
      if (hasOnlySameTokenForLabel) {
        nextPicked = existing;
      } else if (sameLabelEntries.length === 0) {
        nextPicked = [...existing, nextEntry];
      } else {
        const occurrenceBefore = countMentionOccurrencesBefore(
          currentReplyDraft,
          option.insertLabel,
          activeMention.start,
        );
        const updated: PickedSlackMention[] = [];
        let seenForLabel = 0;
        let inserted = false;
        for (const item of existing) {
          if (item.label === option.insertLabel && seenForLabel === occurrenceBefore && !inserted) {
            updated.push(nextEntry);
            inserted = true;
          }
          updated.push(item);
          if (item.label === option.insertLabel) {
            seenForLabel += 1;
          }
        }
        if (!inserted) {
          updated.push(nextEntry);
        }
        nextPicked = updated;
      }

      cache.draftsByTodoId = { ...cache.draftsByTodoId, [todoId]: nextText };
      cache.pickedMentionsByTodoId = {
        ...cache.pickedMentionsByTodoId,
        [todoId]: nextPicked,
      };
      cache.lastLocalEditAtByTodoId[todoId] = Date.now();
      notifyComposerCache(cache);
      schedulePersistDraft(api, cache, todoId);
      setActiveMention(null);
      setMentionActiveIndex(0);
      onSetActivePopover('none');
      window.requestAnimationFrame(() => {
        const textarea = replyTextareaRef.current;
        if (textarea) {
          textarea.focus();
          textarea.setSelectionRange(nextCursorPos, nextCursorPos);
        }
      });
    },
    [activeMention, api, currentReplyDraft, draftCacheRef, onSetActivePopover, todoId],
  );

  const handleReplyDraftChange = useCallback(
    (nextValue: string, cursorPos: number): void => {
      updateCurrentDraft(nextValue);
      const currentPicked = pickedMentionsByTodoId[todoId] ?? [];
      const detected = detectActiveMentionQuery(nextValue, cursorPos, currentPicked);
      if (detected) {
        setActiveMention(detected);
        setMentionActiveIndex(0);
        if (activePopover !== 'mention') {
          onSetActivePopover('mention');
        }
      } else if (activeMention !== null || activePopover === 'mention') {
        setActiveMention(null);
        if (activePopover === 'mention') {
          onSetActivePopover('none');
        }
      }
    },
    [activeMention, activePopover, onSetActivePopover, pickedMentionsByTodoId, todoId, updateCurrentDraft],
  );

  const handleReplyCaretSync = useCallback(
    (text: string, cursorPos: number): void => {
      if (activeMention === null) {
        return;
      }
      const currentPicked = pickedMentionsByTodoId[todoId] ?? [];
      const detected = detectActiveMentionQuery(text, cursorPos, currentPicked);
      setActiveMention(detected);
      if (!detected && activePopover === 'mention') {
        onSetActivePopover('none');
      } else if (detected && detected.query !== activeMention.query) {
        setMentionActiveIndex(0);
      }
    },
    [activeMention, activePopover, onSetActivePopover, pickedMentionsByTodoId, todoId],
  );

  const handleApplyFormatCommand = useCallback(
    (command: SlackFormatCommand): void => {
      if (todoIsDeleted || submittingReply || assistingState?.todoId === todoId) {
        return;
      }
      setReplyPreviewMode(false);
      if (activePopover === 'link' || activePopover === 'mention') {
        onSetActivePopover('none');
      }
      const textarea = replyTextareaRef.current;
      const selStart = textarea?.selectionStart ?? currentReplyDraft.length;
      const selEnd = textarea?.selectionEnd ?? currentReplyDraft.length;
      const res = applySlackFormatCommand(currentReplyDraft, selStart, selEnd, command);
      applyTextareaEdit(res.nextText, res.selectionStart, res.selectionEnd);
    },
    [
      activePopover,
      applyTextareaEdit,
      assistingState?.todoId,
      currentReplyDraft,
      onSetActivePopover,
      submittingReply,
      todoId,
      todoIsDeleted,
    ],
  );

  const handleOpenLinkPopover = useCallback((): void => {
    if (todoIsDeleted || submittingReply || assistingState?.todoId === todoId) {
      return;
    }
    if (activePopover === 'link') {
      onSetActivePopover('none');
      return;
    }
    setReplyPreviewMode(false);
    setActiveMention(null);
    const textarea = replyTextareaRef.current;
    const selStart = textarea?.selectionStart ?? currentReplyDraft.length;
    const selEnd = textarea?.selectionEnd ?? currentReplyDraft.length;
    linkSelectionRef.current = { start: selStart, end: selEnd };
    const selected = currentReplyDraft.slice(selStart, selEnd).trim();
    const looksLikeUrl = selected.length > 0 && /^https?:\/\/\S+$/i.test(selected);
    setLinkUrlInput(looksLikeUrl ? selected : '');
    setLinkLabelInput(looksLikeUrl || selected.includes('\n') ? '' : selected);
    setLinkUrlError(null);
    onSetActivePopover('link');
  }, [
    activePopover,
    assistingState?.todoId,
    currentReplyDraft,
    onSetActivePopover,
    submittingReply,
    todoId,
    todoIsDeleted,
  ]);

  const handleConfirmInsertLink = useCallback(
    (event: FormEvent<HTMLFormElement>): void => {
      event.preventDefault();
      const safeUrl = normalizeSafeSlackLinkUrl(linkUrlInput);
      if (!safeUrl) {
        setLinkUrlError('请输入有效的 http:// 或 https:// 链接地址');
        return;
      }
      const { start, end } = linkSelectionRef.current;
      const res = applySlackLinkInsert(currentReplyDraft, start, end, safeUrl, linkLabelInput);
      if (!res) {
        setLinkUrlError('链接格式无效');
        return;
      }
      onSetActivePopover('none');
      setLinkUrlError(null);
      applyTextareaEdit(res.nextText, res.selectionStart, res.selectionEnd);
    },
    [applyTextareaEdit, currentReplyDraft, linkLabelInput, linkUrlInput, onSetActivePopover],
  );

  const handleReplyPaste = useCallback(
    (event: ClipboardEvent<HTMLTextAreaElement>): void => {
      const pasted = event.clipboardData.getData('text/plain');
      if (!pasted) {
        return;
      }
      const selStart = event.currentTarget.selectionStart ?? 0;
      const selEnd = event.currentTarget.selectionEnd ?? 0;
      const res = handleSlackRichPaste(currentReplyDraft, selStart, selEnd, pasted);
      if (!res) {
        return;
      }
      event.preventDefault();
      applyTextareaEdit(res.nextText, res.selectionStart, res.selectionEnd);
    },
    [applyTextareaEdit, currentReplyDraft],
  );

  // Hard safety guard: reply only executes on explicit user submit with confirmed: true & parent-held cache lock
  const handleExplicitReplySubmit = useCallback(
    async (event?: FormEvent<HTMLFormElement>): Promise<void> => {
      event?.preventDefault();
      if (todoIsDeleted) {
        return;
      }
      const cache = draftCacheRef.current;
      if (cache.replyInFlightTodoId !== null || cache.assistInFlight !== null) {
        return;
      }
      const targetTodoId = todoId;
      const cleanText = (cache.draftsByTodoId[targetTodoId] ?? '').trim();
      if (cleanText.length === 0) {
        return;
      }
      const dm = selectedIsDm;
      const pickedMentions = cache.pickedMentionsByTodoId[targetTodoId] ?? [];
      const encodedText = normalizeToSlackMrkdwn(encodeSlackMentions(cleanText, pickedMentions), {
        stripFenceLanguage: true,
      });
      setActiveMention(null);
      onSetActivePopover('none');
      setReplyPreviewMode(false);
      cache.replyInFlightTodoId = targetTodoId;
      notifyComposerCache(cache);
      onSubmittingChange?.(true);
      onBeginLocalMutation();
      let succeeded = false;
      let nextCounts: SlackTodoCounts | undefined;
      try {
        const res = await api.replySlackTodo({
          todoId: targetTodoId,
          text: encodedText,
          sendToMainChannel: dm ? false : sendToMainChannel,
          confirmed: true,
        });
        if (res.ok) {
          succeeded = true;
          nextCounts = res.counts;
          cancelPendingDraftSave(cache, targetTodoId);
          const nextDrafts = { ...cache.draftsByTodoId };
          delete nextDrafts[targetTodoId];
          cache.draftsByTodoId = nextDrafts;

          const nextPrev = { ...cache.previousDraftByTodoId };
          delete nextPrev[targetTodoId];
          cache.previousDraftByTodoId = nextPrev;

          if (targetTodoId in cache.pickedMentionsByTodoId) {
            const nextPicked = { ...cache.pickedMentionsByTodoId };
            delete nextPicked[targetTodoId];
            cache.pickedMentionsByTodoId = nextPicked;
          }
          notifyComposerCache(cache);
          onReplySuccess({
            todoId: targetTodoId,
            counts: res.counts,
            dm,
            sendToMainChannel,
          });
        } else {
          onNotify(res.message, 'crimson');
        }
      } catch (error: unknown) {
        onNotify(getErrorMessage(error, '发送 Slack 回复失败'), 'crimson');
      } finally {
        cache.replyInFlightTodoId = null;
        notifyComposerCache(cache);
        onSubmittingChange?.(false);
        await onEndLocalMutation({ refresh: succeeded, counts: nextCounts });
        if (succeeded) {
          focusComposerTextarea();
        }
      }
    },
    [
      api,
      draftCacheRef,
      focusComposerTextarea,
      onBeginLocalMutation,
      onEndLocalMutation,
      onNotify,
      onReplySuccess,
      onSetActivePopover,
      onSubmittingChange,
      selectedIsDm,
      sendToMainChannel,
      todoId,
      todoIsDeleted,
    ],
  );

  const handleReplyKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) {
        return;
      }

      if (mentionMenuVisible) {
        if (event.key === 'Escape') {
          event.preventDefault();
          setActiveMention(null);
          onSetActivePopover('none');
          return;
        }
        if (visibleMentionOptions.length > 0) {
          if (event.key === 'ArrowDown') {
            event.preventDefault();
            setMentionActiveIndex((prev) => (prev + 1) % visibleMentionOptions.length);
            return;
          }
          if (event.key === 'ArrowUp') {
            event.preventDefault();
            setMentionActiveIndex(
              (prev) => (prev - 1 + visibleMentionOptions.length) % visibleMentionOptions.length,
            );
            return;
          }
          if (
            (event.key === 'Enter' &&
              !event.shiftKey &&
              !event.metaKey &&
              !event.ctrlKey &&
              !event.altKey) ||
            event.key === 'Tab'
          ) {
            const targetOption = visibleMentionOptions[safeMentionIndex];
            if (targetOption) {
              event.preventDefault();
              handleSelectMentionOption(targetOption);
              return;
            }
          }
        }
      }

      if ((event.metaKey || event.ctrlKey) && !event.altKey) {
        if (!event.shiftKey && event.key === 'Enter') {
          const cache = draftCacheRef.current;
          const cleanDraft = (cache.draftsByTodoId[todoId] ?? '').trim();
          if (
            !todoIsDeleted &&
            cleanDraft.length > 0 &&
            cache.replyInFlightTodoId === null &&
            cache.assistInFlight === null
          ) {
            event.preventDefault();
            void handleExplicitReplySubmit();
          }
          return;
        }
        const key = event.key.toLowerCase();
        if (!event.shiftKey && key === 'b') {
          event.preventDefault();
          handleApplyFormatCommand('bold');
          return;
        }
        if (!event.shiftKey && key === 'i') {
          event.preventDefault();
          handleApplyFormatCommand('italic');
          return;
        }
        if (event.shiftKey && key === 'x') {
          event.preventDefault();
          handleApplyFormatCommand('strike');
          return;
        }
        if (!event.shiftKey && key === 'k') {
          event.preventDefault();
          handleOpenLinkPopover();
          return;
        }
        if (!event.shiftKey && key === 'e') {
          event.preventDefault();
          handleApplyFormatCommand('code');
          return;
        }
        if (event.shiftKey && key === 'c') {
          event.preventDefault();
          handleApplyFormatCommand('codeblock');
          return;
        }
        if (event.shiftKey && (event.key === '7' || event.key === '&')) {
          event.preventDefault();
          handleApplyFormatCommand('ordered');
          return;
        }
        if (event.shiftKey && (event.key === '8' || event.key === '*')) {
          event.preventDefault();
          handleApplyFormatCommand('bullet');
          return;
        }
        if (event.shiftKey && (event.key === '9' || event.key === '(')) {
          event.preventDefault();
          handleApplyFormatCommand('quote');
          return;
        }
      }

      if (
        event.key === 'Enter' &&
        !event.shiftKey &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey
      ) {
        const selStart = event.currentTarget.selectionStart ?? currentReplyDraft.length;
        const selEnd = event.currentTarget.selectionEnd ?? currentReplyDraft.length;
        const continued = handleSlackRichEnter(currentReplyDraft, selStart, selEnd);
        if (continued) {
          event.preventDefault();
          applyTextareaEdit(continued.nextText, continued.selectionStart, continued.selectionEnd);
        }
      }
    },
    [
      applyTextareaEdit,
      currentReplyDraft,
      draftCacheRef,
      handleApplyFormatCommand,
      handleExplicitReplySubmit,
      handleOpenLinkPopover,
      handleSelectMentionOption,
      mentionMenuVisible,
      onSetActivePopover,
      safeMentionIndex,
      todoId,
      todoIsDeleted,
      visibleMentionOptions,
    ],
  );

  const handleClickMentionTrigger = useCallback((): void => {
    if (todoIsDeleted) {
      return;
    }
    if (mentionMenuVisible) {
      setActiveMention(null);
      onSetActivePopover('none');
      return;
    }
    setReplyPreviewMode(false);
    const textarea = replyTextareaRef.current;
    const selStart = textarea?.selectionStart ?? currentReplyDraft.length;
    const selEnd = textarea?.selectionEnd ?? currentReplyDraft.length;
    const { nextText, nextCursorPos } = insertMentionTriggerAtCursor(
      currentReplyDraft,
      selStart,
      selEnd,
    );
    updateCurrentDraft(nextText);
    setActiveMention({
      start: nextCursorPos - 1,
      end: nextCursorPos,
      query: '',
    });
    setMentionActiveIndex(0);
    onSetActivePopover('mention');
    window.requestAnimationFrame(() => {
      const el = replyTextareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(nextCursorPos, nextCursorPos);
      }
    });
  }, [currentReplyDraft, mentionMenuVisible, onSetActivePopover, todoIsDeleted, updateCurrentDraft]);

  const handleTogglePreview = useCallback((): void => {
    if (activePopover === 'link' || activePopover === 'mention') {
      onSetActivePopover('none');
    }
    setActiveMention(null);
    setReplyPreviewMode((prev) => !prev);
  }, [activePopover, onSetActivePopover]);

  const handleAgyAssist = useCallback(
    async (action: SlackReplyAssistAction): Promise<void> => {
      if (todoIsDeleted || externalAgyBusyRef.current) {
        return;
      }
      const cache = draftCacheRef.current;
      if (cache.replyInFlightTodoId !== null || cache.assistInFlight !== null) {
        return;
      }
      const targetTodoId = todoId;
      const priorDraft = cache.draftsByTodoId[targetTodoId] ?? '';
      if (action !== 'draft' && action !== 'summarize' && priorDraft.trim().length === 0) {
        onNotify('请先输入草稿内容，或点击「AGY 拟草稿」', 'amber');
        return;
      }

      const requestId = createClientId('agy');
      cache.assistInFlight = { todoId: targetTodoId, action, requestId };
      const isStillCurrent = (): boolean => cache.assistInFlight?.requestId === requestId;
      if (targetTodoId in cache.streamingTextByTodoId) {
        const nextStream = { ...cache.streamingTextByTodoId };
        delete nextStream[targetTodoId];
        cache.streamingTextByTodoId = nextStream;
      }
      notifyComposerCache(cache);
      let assistSucceeded = false;
      try {
        let rawContextMessages: readonly SlackContextMessage[] = cachedContextMessages;
        if (action === 'draft' && rawContextMessages.length === 0) {
          const ctxResult = await ensureContextForTodo(targetTodoId);
          if (!isStillCurrent()) {
            return;
          }
          rawContextMessages = ctxResult.messages;
          if (!ctxResult.ok) {
            onNotify('线程上下文拉取失败，仅基于当前消息生成草稿', 'amber');
          }
        }
        const contextMessages = rawContextMessages.map((msg) => ({
          senderName: msg.senderName,
          text: msg.text,
          isTarget: msg.isTarget,
        }));

        const res = await api.assistSlackReply({
          todoId: targetTodoId,
          action,
          draftText: priorDraft,
          contextMessages,
          tone: cache.selectedTone,
          requestId,
        });
        if (!isStillCurrent()) {
          return;
        }
        if (res.ok) {
          assistSucceeded = true;
          const pickedMentions = cache.pickedMentionsByTodoId[targetTodoId] ?? [];
          const reconciled = reconcilePickedMentionsAfterRewrite(
            priorDraft,
            res.text,
            pickedMentions,
          );
          cache.previousDraftByTodoId = {
            ...cache.previousDraftByTodoId,
            [targetTodoId]: priorDraft,
          };
          cache.draftsByTodoId = {
            ...cache.draftsByTodoId,
            [targetTodoId]: reconciled.text,
          };
          cache.lastLocalEditAtByTodoId[targetTodoId] = Date.now();
          notifyComposerCache(cache);
          schedulePersistDraft(api, cache, targetTodoId);
          const secLabel =
            res.durationMs >= 100 ? `（${(res.durationMs / 1000).toFixed(1)}s）` : '';
          if (reconciled.missingMentions.length > 0) {
            const missingLabels = Array.from(
              new Set(reconciled.missingMentions.map((item) => `@${item.label}`)),
            ).join('、');
            onNotify(
              `${assistSuccessLabel(action)}${secLabel}，但 ${missingLabels} 未能在改写后匹配，请重新用 @ 选择确认`,
              'amber',
            );
          } else {
            onNotify(`${assistSuccessLabel(action)}${secLabel}`, 'emerald');
          }
        } else {
          onNotify(res.message, res.message.includes('已取消') ? 'neutral' : 'crimson');
        }
      } catch (error: unknown) {
        if (!isStillCurrent()) {
          return;
        }
        onNotify(getErrorMessage(error, 'AGY 助手调用失败'), 'crimson');
      } finally {
        if (isStillCurrent()) {
          cache.assistInFlight = null;
          if (targetTodoId in cache.streamingTextByTodoId) {
            const nextStream = { ...cache.streamingTextByTodoId };
            delete nextStream[targetTodoId];
            cache.streamingTextByTodoId = nextStream;
          }
          notifyComposerCache(cache);
        }
        if (assistSucceeded) {
          focusComposerTextarea(targetTodoId);
        }
      }
    },
    [
      api,
      cachedContextMessages,
      draftCacheRef,
      ensureContextForTodo,
      focusComposerTextarea,
      onNotify,
      todoId,
      todoIsDeleted,
    ],
  );

  const handleCancelAgyAssist = useCallback(async (): Promise<void> => {
    const cache = draftCacheRef.current;
    const inFlight = cache.assistInFlight;
    if (inFlight !== null) {
      cache.assistInFlight = null;
      if (inFlight.todoId in cache.streamingTextByTodoId) {
        const nextStream = { ...cache.streamingTextByTodoId };
        delete nextStream[inFlight.todoId];
        cache.streamingTextByTodoId = nextStream;
      }
      notifyComposerCache(cache);
    }
    try {
      await api.cancelSlackReplyAssist();
    } catch {
      // Ignore cancel errors
    }
  }, [api, draftCacheRef]);

  const handleUndoAgyAssist = useCallback((): void => {
    const cache = draftCacheRef.current;
    const previous = cache.previousDraftByTodoId[todoId];
    if (previous === undefined) {
      return;
    }
    cache.draftsByTodoId = { ...cache.draftsByTodoId, [todoId]: previous };
    cache.lastLocalEditAtByTodoId[todoId] = Date.now();
    const nextPrev = { ...cache.previousDraftByTodoId };
    delete nextPrev[todoId];
    cache.previousDraftByTodoId = nextPrev;
    notifyComposerCache(cache);
    schedulePersistDraft(api, cache, todoId);
    onNotify('已恢复改写前的草稿', 'neutral');
  }, [api, draftCacheRef, onNotify, todoId]);

  return {
    currentReplyDraft,
    streamingReplyText,
    hasPreviousDraft,
    selectedTone,
    setSelectedTone,
    formatBarOpen,
    setFormatBarOpen,
    effectivePreviewMode,
    previewRenderedText,
    sendToMainChannel,
    setSendToMainChannel,
    submittingReply,
    assistingState,
    activeMention,
    mentionMenuVisible,
    visibleMentionOptions,
    safeMentionIndex,
    setMentionActiveIndex,
    clearActiveMention,
    linkLabelInput,
    setLinkLabelInput,
    linkUrlInput,
    setLinkUrlInput,
    linkUrlError,
    setLinkUrlError,
    linkUrlInputRef,
    replyTextareaRef,
    mentionOptionRefs,
    handleTextareaFocus,
    handleTextareaBlur,
    handleReplyDraftChange,
    handleReplyCaretSync,
    handleReplyKeyDown,
    handleReplyPaste,
    handleApplyFormatCommand,
    handleOpenLinkPopover,
    handleConfirmInsertLink,
    handleClickMentionTrigger,
    handleSelectMentionOption,
    handleTogglePreview,
    handleAgyAssist,
    handleCancelAgyAssist,
    handleUndoAgyAssist,
    handleExplicitReplySubmit,
  };
}
