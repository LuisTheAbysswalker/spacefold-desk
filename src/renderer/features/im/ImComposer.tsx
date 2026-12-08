import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
  type RefObject,
} from 'react';
import {
  LOCAL_IM_MAX_ATTACHMENT_BYTES,
  type LocalImAttachment,
  type LocalImChat,
  type LocalImTopic,
  type SpacefoldDeskApi,
} from '../../../shared/types';
import { CosmicIcon, SpacefoldOrb, type StatusTone } from '../../components/ui';
import { getErrorMessage } from '../../lib/bridge';
import { useDismissableLayer } from '../../lib/useDismissableLayer';
import {
  applySlashCommandSelection,
  detectActiveSlashCommand,
  filterSlashCommands,
  type ActiveSlashQuery,
  type ImSlashCommandSpec,
} from './im-slash-commands';
import {
  chatScopeKey,
  flushPendingImDraft,
  formatFileSize,
  getDraftEntry,
  notifyImComposerCache,
  schedulePersistImDraft,
  type ImComposerCache,
  type ImDraftEntry,
} from './im-ui-utils';

export interface ImComposerProps {
  readonly api: SpacefoldDeskApi;
  readonly chat: LocalImChat;
  readonly topic: LocalImTopic | null;
  readonly disabled: boolean;
  readonly disabledReason?: string | null;
  readonly composerCacheRef: RefObject<ImComposerCache>;
  readonly onSendMessage: (input: {
    readonly chatId: string;
    readonly topicId: string | null;
    readonly text: string;
    readonly replyToId: string | null;
    readonly attachments: readonly LocalImAttachment[];
  }) => Promise<boolean>;
  readonly onNotify: (message: string, tone: StatusTone) => void;
}

function readBlobAsBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取剪贴板图片失败'));
    reader.onload = () => {
      const raw = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = raw.indexOf(',');
      if (commaIdx === -1) {
        reject(new Error('无法解析图片数据'));
        return;
      }
      resolve(raw.slice(commaIdx + 1));
    };
    reader.readAsDataURL(blob);
  });
}

const uploadRefCountByCache = new WeakMap<ImComposerCache, Map<string, number>>();

function acquireUploadScope(cache: ImComposerCache, scope: string): void {
  let counts = uploadRefCountByCache.get(cache);
  if (!counts) {
    counts = new Map<string, number>();
    uploadRefCountByCache.set(cache, counts);
  }
  const next = (counts.get(scope) ?? 0) + 1;
  counts.set(scope, next);
  cache.uploadingScopes.add(scope);
  notifyImComposerCache(cache);
}

function releaseUploadScope(cache: ImComposerCache, scope: string): void {
  const counts = uploadRefCountByCache.get(cache);
  const next = Math.max(0, (counts?.get(scope) ?? 1) - 1);
  if (counts) {
    if (next === 0) {
      counts.delete(scope);
    } else {
      counts.set(scope, next);
    }
  }
  if (next === 0) {
    cache.uploadingScopes.delete(scope);
  }
  notifyImComposerCache(cache);
}

export const ImComposer = memo(function ImComposer({
  api,
  chat,
  topic,
  disabled,
  disabledReason,
  composerCacheRef,
  onSendMessage,
  onNotify,
}: ImComposerProps): ReactElement {
  const scopeKey = chatScopeKey(chat.id, topic?.id);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const slashOptionRefs = useRef<Record<number, HTMLButtonElement | null>>({});

  const [draftEntry, setDraftEntry] = useState<ImDraftEntry>(() =>
    getDraftEntry(composerCacheRef.current, scopeKey),
  );
  const [sending, setSending] = useState<boolean>(() =>
    composerCacheRef.current.sendingScopes.has(scopeKey),
  );
  const [uploading, setUploading] = useState<boolean>(() =>
    composerCacheRef.current.uploadingScopes.has(scopeKey),
  );
  const [activeSlash, setActiveSlash] = useState<ActiveSlashQuery | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);

  const composerRootRef = useRef<HTMLDivElement | null>(null);
  const attachMenuRef = useRef<HTMLDivElement | null>(null);
  const closeAttachMenu = useCallback((): void => {
    setAttachMenuOpen(false);
  }, []);
  const closeSlashPalette = useCallback((): void => {
    setActiveSlash(null);
  }, []);

  useDismissableLayer({
    open: attachMenuOpen,
    containerRef: attachMenuRef,
    onDismiss: closeAttachMenu,
  });

  useDismissableLayer({
    open: activeSlash !== null,
    containerRef: composerRootRef,
    onDismiss: closeSlashPalette,
  });

  // Subscribe to parent-owned composer cache so drafts & in-flight locks survive scope/tab switches
  useEffect(() => {
    const cache = composerCacheRef.current;
    const sync = (): void => {
      setDraftEntry(getDraftEntry(cache, scopeKey));
      setSending(cache.sendingScopes.has(scopeKey));
      setUploading(cache.uploadingScopes.has(scopeKey));
    };
    sync();
    cache.listeners.add(sync);
    return () => {
      cache.listeners.delete(sync);
    };
  }, [composerCacheRef, scopeKey]);

  // Flush pending draft debounce timer when switching away from this chat/topic
  useEffect(() => {
    const prevChatId = chat.id;
    const prevTopicId = topic?.id ?? null;
    const cache = composerCacheRef.current;
    setActiveSlash(null);
    setSlashIndex(0);
    setAttachMenuOpen(false);
    setDragOver(false);
    return () => {
      flushPendingImDraft(api.im, cache, prevChatId, prevTopicId);
    };
  }, [api.im, chat.id, composerCacheRef, topic?.id]);

  // Auto-resize textarea synchronously before paint + re-measure on container width resize
  const syncTextareaHeight = useCallback((): void => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(160, Math.max(36, el.scrollHeight))}px`;
  }, []);

  useLayoutEffect(() => {
    syncTextareaHeight();
  }, [draftEntry.text, scopeKey, syncTextareaHeight]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el || typeof ResizeObserver !== 'function') return;
    let prevWidth = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth !== prevWidth) {
        prevWidth = el.clientWidth;
        syncTextareaHeight();
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [syncTextareaHeight]);

  // Focus textarea automatically when a new quote-reply target is set in the active scope
  const prevReplyStateRef = useRef<{ readonly scopeKey: string; readonly replyId: string | null }>({
    scopeKey,
    replyId: draftEntry.replyTo?.id ?? null,
  });
  useEffect(() => {
    const nextReplyId = draftEntry.replyTo?.id ?? null;
    const prev = prevReplyStateRef.current;
    prevReplyStateRef.current = { scopeKey, replyId: nextReplyId };
    if (prev.scopeKey === scopeKey && nextReplyId && nextReplyId !== prev.replyId && !disabled) {
      textareaRef.current?.focus();
    }
  }, [disabled, draftEntry.replyTo?.id, scopeKey]);

  const visibleSlashCommands = useMemo<readonly ImSlashCommandSpec[]>(() => {
    if (!activeSlash) {
      return [];
    }
    return filterSlashCommands(activeSlash.query);
  }, [activeSlash]);

  const safeSlashIndex =
    visibleSlashCommands.length > 0
      ? Math.min(slashIndex, visibleSlashCommands.length - 1)
      : 0;

  useEffect(() => {
    if (!activeSlash || visibleSlashCommands.length === 0) return;
    const el = slashOptionRefs.current[safeSlashIndex];
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [activeSlash, safeSlashIndex, visibleSlashCommands.length]);

  const updateDraftText = useCallback(
    (nextText: string): void => {
      const cache = composerCacheRef.current;
      const cur = getDraftEntry(cache, scopeKey);
      cache.draftsByScope = {
        ...cache.draftsByScope,
        [scopeKey]: { ...cur, text: nextText },
      };
      cache.lastLocalEditAtByScope[scopeKey] = Date.now();
      notifyImComposerCache(cache);
      schedulePersistImDraft(api.im, cache, chat.id, topic?.id ?? null);
    },
    [api.im, chat.id, composerCacheRef, scopeKey, topic?.id],
  );

  const handleClearReplyTo = useCallback((): void => {
    const cache = composerCacheRef.current;
    const cur = getDraftEntry(cache, scopeKey);
    cache.draftsByScope = {
      ...cache.draftsByScope,
      [scopeKey]: { ...cur, replyTo: null },
    };
    cache.lastLocalEditAtByScope[scopeKey] = Date.now();
    notifyImComposerCache(cache);
    schedulePersistImDraft(api.im, cache, chat.id, topic?.id ?? null);
  }, [api.im, chat.id, composerCacheRef, scopeKey, topic?.id]);

  const handleRemoveAttachment = useCallback(
    (attachmentId: string): void => {
      const cache = composerCacheRef.current;
      const cur = getDraftEntry(cache, scopeKey);
      cache.draftsByScope = {
        ...cache.draftsByScope,
        [scopeKey]: {
          ...cur,
          attachments: cur.attachments.filter((att) => att.id !== attachmentId),
        },
      };
      notifyImComposerCache(cache);
    },
    [composerCacheRef, scopeKey],
  );

  const appendAttachmentsToScope = useCallback(
    (targetScope: string, added: readonly LocalImAttachment[]): void => {
      if (added.length === 0) return;
      const cache = composerCacheRef.current;
      const cur = getDraftEntry(cache, targetScope);
      const existingIds = new Set(cur.attachments.map((a) => a.id));
      const merged = [...cur.attachments, ...added.filter((a) => !existingIds.has(a.id))].slice(
        0,
        20,
      );
      cache.draftsByScope = {
        ...cache.draftsByScope,
        [targetScope]: { ...cur, attachments: merged },
      };
      notifyImComposerCache(cache);
    },
    [composerCacheRef],
  );

  const handlePickFiles = useCallback(async (): Promise<void> => {
    const cache = composerCacheRef.current;
    if (disabled || cache.uploadingScopes.has(scopeKey)) {
      return;
    }
    acquireUploadScope(cache, scopeKey);
    try {
      const res = await api.im.pickAndUploadAttachments();
      if (!res.canceled) {
        appendAttachmentsToScope(scopeKey, res.attachments);
        if (res.errors && res.errors.length > 0) {
          onNotify(res.errors[0] ?? '部分附件上传失败', 'amber');
        }
      }
    } catch (error: unknown) {
      onNotify(getErrorMessage(error, '上传附件失败'), 'crimson');
    } finally {
      releaseUploadScope(cache, scopeKey);
    }
  }, [api.im, appendAttachmentsToScope, composerCacheRef, disabled, onNotify, scopeKey]);

  const uploadRawFiles = useCallback(
    (files: readonly File[]): void => {
      if (disabled || files.length === 0) return;
      const targetScope = scopeKey;
      const cache = composerCacheRef.current;
      acquireUploadScope(cache, targetScope);

      void (async () => {
        try {
          const uploaded: LocalImAttachment[] = [];
          for (const file of files) {
            if (file.size > LOCAL_IM_MAX_ATTACHMENT_BYTES) {
              onNotify(`文件 ${file.name || '附件'} 超过 16 MiB 限制`, 'amber');
              continue;
            }
            const ext = (file.type.split('/')[1] || 'bin').replace(/[^a-z0-9]/gi, '');
            const name =
              file.name && file.name.trim().length > 0
                ? file.name.trim()
                : `attachment-${Date.now()}.${ext}`;
            const dataBase64 = await readBlobAsBase64(file);
            const res = await api.im.uploadAttachment({
              name,
              mimeType: file.type || 'application/octet-stream',
              dataBase64,
            });
            if (res.ok) {
              uploaded.push(res.attachment);
            } else {
              onNotify(res.message, 'crimson');
            }
          }
          appendAttachmentsToScope(targetScope, uploaded);
        } catch (error: unknown) {
          onNotify(getErrorMessage(error, '上传附件失败'), 'crimson');
        } finally {
          releaseUploadScope(cache, targetScope);
        }
      })();
    },
    [api.im, appendAttachmentsToScope, composerCacheRef, disabled, onNotify, scopeKey],
  );

  const handlePaste = useCallback(
    (event: ClipboardEvent<HTMLTextAreaElement>): void => {
      const items = event.clipboardData?.items;
      if (!items || items.length === 0) {
        return;
      }
      const imageFiles: File[] = [];
      for (const item of Array.from(items)) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const file = item.getAsFile();
          if (file) {
            imageFiles.push(file);
          }
        }
      }
      if (imageFiles.length === 0) {
        return;
      }
      event.preventDefault();
      uploadRawFiles(imageFiles);
    },
    [uploadRawFiles],
  );

  const handleDragOver = useCallback(
    (event: DragEvent<HTMLDivElement>): void => {
      if (disabled) return;
      if (event.dataTransfer?.types?.includes('Files')) {
        event.preventDefault();
        setDragOver(true);
      }
    },
    [disabled],
  );

  const handleDragLeave = useCallback((event: DragEvent<HTMLDivElement>): void => {
    if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
      setDragOver(false);
    }
  }, []);

  const handleDrop = useCallback(
    (event: DragEvent<HTMLDivElement>): void => {
      event.preventDefault();
      setDragOver(false);
      if (disabled) return;
      const dropped = event.dataTransfer?.files ? Array.from(event.dataTransfer.files) : [];
      if (dropped.length > 0) {
        uploadRawFiles(dropped);
      }
    },
    [disabled, uploadRawFiles],
  );

  const handleToggleSlashPalette = useCallback((): void => {
    if (disabled) return;
    setAttachMenuOpen(false);
    if (activeSlash) {
      setActiveSlash(null);
      return;
    }
    const current = draftEntry.text;
    let cursorPos = 1;
    if (current.trim().length === 0) {
      updateDraftText('/');
      setActiveSlash(detectActiveSlashCommand('/', 1));
      setSlashIndex(0);
    } else if (current.startsWith('/')) {
      cursorPos = current.length;
      const detected = detectActiveSlashCommand(current, cursorPos);
      setActiveSlash(detected ?? { query: '', start: 0, end: 1 });
      setSlashIndex(0);
    } else {
      const next = `/ ${current.trimStart()}`;
      updateDraftText(next);
      setActiveSlash(detectActiveSlashCommand(next, 1));
      setSlashIndex(0);
    }
    window.requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (el) {
        el.focus();
        el.setSelectionRange(cursorPos, cursorPos);
      }
    });
  }, [activeSlash, disabled, draftEntry.text, updateDraftText]);

  const handleInsertQuickCommand = useCallback(
    (cmd: string): void => {
      setAttachMenuOpen(false);
      setActiveSlash(null);
      updateDraftText(cmd);
      window.requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(cmd.length, cmd.length);
        }
      });
    },
    [updateDraftText],
  );

  const handleSelectSlashCommand = useCallback(
    (spec: ImSlashCommandSpec): void => {
      if (!activeSlash) {
        return;
      }
      const { nextText, nextCursorPos } = applySlashCommandSelection(
        draftEntry.text,
        activeSlash,
        spec,
      );
      updateDraftText(nextText);
      setActiveSlash(null);
      setSlashIndex(0);
      window.requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(nextCursorPos, nextCursorPos);
        }
      });
    },
    [activeSlash, draftEntry.text, updateDraftText],
  );

  const handleSubmit = useCallback(
    async (event?: FormEvent<HTMLFormElement>): Promise<void> => {
      if (event) {
        event.preventDefault();
      }
      const cache = composerCacheRef.current;
      if (disabled || cache.sendingScopes.has(scopeKey) || cache.uploadingScopes.has(scopeKey)) {
        return;
      }
      const cur = getDraftEntry(cache, scopeKey);
      const sentRawText = cur.text;
      const trimmedText = sentRawText.trim();
      if (trimmedText.length === 0 && cur.attachments.length === 0) {
        return;
      }
      const sentReplyToId = cur.replyTo?.id ?? null;
      const sentAttachments = cur.attachments;
      const sentAttachmentIds = new Set(sentAttachments.map((a) => a.id));

      // Cancel any pending draft save timer before sending
      const timer = cache.pendingSaveTimers.get(scopeKey);
      if (timer !== undefined) {
        clearTimeout(timer);
        cache.pendingSaveTimers.delete(scopeKey);
      }

      setActiveSlash(null);

      const ok = await onSendMessage({
        chatId: chat.id,
        topicId: topic?.id ?? null,
        text: trimmedText,
        replyToId: sentReplyToId,
        attachments: sentAttachments,
      });
      if (ok) {
        // Preserve any text/replyTo/attachments the user added while the send was in flight,
        // stripping the already-sent prefix so it is never sent twice.
        const latest = getDraftEntry(cache, scopeKey);
        const remainingText =
          latest.text === sentRawText
            ? ''
            : latest.text.startsWith(sentRawText)
              ? latest.text.slice(sentRawText.length).trimStart()
              : latest.text;
        const remainingReplyTo =
          latest.replyTo?.id === sentReplyToId ? null : latest.replyTo;
        const remainingAttachments = latest.attachments.filter(
          (a) => !sentAttachmentIds.has(a.id),
        );
        cache.draftsByScope = {
          ...cache.draftsByScope,
          [scopeKey]: {
            text: remainingText,
            replyTo: remainingReplyTo,
            attachments: remainingAttachments,
          },
        };
        cache.lastLocalEditAtByScope[scopeKey] = Date.now();
        notifyImComposerCache(cache);
        void api.im
          .saveDraft({
            chatId: chat.id,
            topicId: topic?.id ?? undefined,
            text: remainingText,
            replyToId: remainingReplyTo?.id ?? null,
          })
          .catch(() => undefined);
      } else {
        // Reschedule draft persistence so server draft stays aligned after a failed send
        schedulePersistImDraft(api.im, cache, chat.id, topic?.id ?? null);
      }
    },
    [api.im, chat.id, composerCacheRef, disabled, onSendMessage, scopeKey, topic?.id],
  );

  const handleTextareaChange = useCallback(
    (nextText: string, cursorPos: number): void => {
      updateDraftText(nextText);
      const detected = detectActiveSlashCommand(nextText, cursorPos);
      setActiveSlash(detected);
      if (detected) {
        setSlashIndex(0);
      }
    },
    [updateDraftText],
  );

  const handleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLTextAreaElement>): void => {
      // IME composition guard (per PITFALLS.md)
      if (event.nativeEvent.isComposing || event.keyCode === 229) {
        return;
      }

      if (activeSlash && visibleSlashCommands.length > 0) {
        if (event.key === 'ArrowDown') {
          event.preventDefault();
          setSlashIndex((prev) => (prev + 1) % visibleSlashCommands.length);
          return;
        }
        if (event.key === 'ArrowUp') {
          event.preventDefault();
          setSlashIndex(
            (prev) => (prev - 1 + visibleSlashCommands.length) % visibleSlashCommands.length,
          );
          return;
        }
        if (event.key === 'Tab') {
          event.preventDefault();
          const target = visibleSlashCommands[safeSlashIndex];
          if (target) {
            handleSelectSlashCommand(target);
          }
          return;
        }
        if (event.key === 'Enter' && !event.shiftKey) {
          const target = visibleSlashCommands[safeSlashIndex];
          if (target) {
            // If user hasn't typed the exact complete command yet, autocomplete first
            const typed = draftEntry.text.trim();
            if (typed !== target.command) {
              event.preventDefault();
              handleSelectSlashCommand(target);
              return;
            }
          }
        }
        if (event.key === 'Escape') {
          event.preventDefault();
          setActiveSlash(null);
          return;
        }
      }

      if (event.key === 'Enter' && !event.shiftKey && !event.metaKey && !event.ctrlKey) {
        event.preventDefault();
        void handleSubmit();
      }
    },
    [
      activeSlash,
      draftEntry.text,
      handleSelectSlashCommand,
      handleSubmit,
      safeSlashIndex,
      visibleSlashCommands,
    ],
  );

  const canSend =
    !disabled &&
    !sending &&
    !uploading &&
    (draftEntry.text.trim().length > 0 || draftEntry.attachments.length > 0);

  return (
    <div
      ref={composerRootRef}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className={`relative shrink-0 border-t bg-[var(--sf-hud-sheet)] transition-colors focus-within:border-[var(--sf-border-strong)] ${
        dragOver
          ? 'border-[var(--sf-border-strong)]'
          : 'border-[var(--sf-border)]'
      }`}
    >
      {/* Drag-and-Drop Overlay Hint (.sf-popover opaque surface with dashed border & upload icon) */}
      {dragOver ? (
        <div className="sf-popover pointer-events-none absolute inset-1 z-20 flex items-center justify-center gap-2 rounded-xl border border-dashed border-[var(--sf-border-strong)] text-xs font-medium text-sf-text shadow-sf-card">
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
            className="shrink-0 text-sf-muted"
            aria-hidden="true"
          >
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
            <polyline points="17 8 12 3 7 8" />
            <line x1="12" y1="3" x2="12" y2="15" />
          </svg>
          <span>松开鼠标即可添加图片或文件附件</span>
        </div>
      ) : null}

      {/* Slash Command Autocomplete Palette (.sf-popover — ZERO backdrop-blur) */}
      {activeSlash && visibleSlashCommands.length > 0 ? (
        <div
          role="listbox"
          aria-label="斜杠命令补全"
          className="sf-popover absolute bottom-full left-3.5 right-3.5 z-30 mb-2 max-h-60 overflow-y-auto rounded-2xl border border-[var(--sf-border-strong)] p-1.5 shadow-sf-glass"
        >
          <div className="flex items-center justify-between px-3 py-1.5 text-[10.5px] font-medium text-sf-muted">
            <span>斜杠指令</span>
            <span className="font-mono text-[10px]">↑↓ 选择 · Tab/Enter 补全 · Esc 关闭</span>
          </div>
          {visibleSlashCommands.map((spec, idx) => {
            const active = idx === safeSlashIndex;
            return (
              <button
                key={spec.command}
                ref={(el) => {
                  slashOptionRefs.current[idx] = el;
                }}
                type="button"
                role="option"
                aria-selected={active}
                onMouseDown={(e) => {
                  e.preventDefault();
                  handleSelectSlashCommand(spec);
                }}
                className={`flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2 text-left transition-colors ${
                  active
                    ? 'bg-sf-accent-soft text-sf-text'
                    : 'text-sf-text/85 hover:bg-sf-recessed'
                }`}
              >
                <span className="shrink-0 font-mono text-[12.5px] font-semibold text-sf-text">
                  {spec.usage}
                </span>
                <span className="truncate text-[11.5px] text-sf-muted">{spec.description}</span>
              </button>
            );
          })}
        </div>
      ) : null}

      {/* Flush Telegram-Style Quote-Reply Bar */}
      {draftEntry.replyTo ? (
        <div className="flex items-center justify-between gap-3 border-b border-[var(--sf-border-subtle)] bg-sf-recessed px-4 py-2">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <span aria-hidden="true" className="h-7 w-[2.5px] shrink-0 rounded-full bg-sf-accent" />
            <div className="min-w-0 flex-1">
              <p className="text-[11px] font-semibold leading-tight text-sf-text">
                回复 {draftEntry.replyTo.senderName || (draftEntry.replyTo.senderRole === 'user' ? '我' : 'Agent')}
              </p>
              <p className="mt-0.5 truncate text-[11.5px] leading-tight text-sf-muted">
                {draftEntry.replyTo.preview}
              </p>
            </div>
          </div>
          <button
            type="button"
            aria-label="取消引用回复"
            onClick={handleClearReplyTo}
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-sf-muted transition hover:bg-sf-accent-soft hover:text-sf-text"
          >
            <CosmicIcon glyph="closeX" size={12} />
          </button>
        </div>
      ) : null}

      {/* Pending Uploaded Attachments Strip */}
      {draftEntry.attachments.length > 0 || uploading ? (
        <div className="flex flex-wrap items-center gap-1.5 border-b border-[var(--sf-border-subtle)] px-4 py-2">
          {draftEntry.attachments.map((att) => (
            <div
              key={att.id}
              className="inline-flex max-w-[220px] items-center gap-1.5 rounded-full border border-[var(--sf-border)] bg-sf-recessed px-2.5 py-1 text-[11px]"
            >
              <CosmicIcon
                glyph={att.kind === 'image' ? 'portalDisplay' : 'stellarVault'}
                size={12}
                className="shrink-0 text-sf-muted"
              />
              <span className="truncate text-sf-text">{att.name}</span>
              <span className="shrink-0 text-[10px] text-sf-muted sf-tabular">
                {formatFileSize(att.sizeBytes)}
              </span>
              <button
                type="button"
                aria-label={`移除附件 ${att.name}`}
                onClick={() => handleRemoveAttachment(att.id)}
                className="rounded-full p-0.5 text-sf-muted transition hover:bg-sf-accent-soft hover:text-sf-text"
              >
                <CosmicIcon glyph="closeX" size={10} />
              </button>
            </div>
          ))}
          {uploading ? (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--sf-border)] bg-sf-recessed px-2.5 py-1 text-[11px] text-sf-muted">
              <SpacefoldOrb size={13} />
              <span>上传附件中…</span>
            </span>
          ) : null}
        </div>
      ) : null}

      {/* Contextual Disabled Reason Hint (when composer is disabled with explicit reason) */}
      {disabled && disabledReason ? (
        <div className="flex items-center gap-1.5 border-b border-[var(--sf-border-subtle)] bg-sf-recessed px-4 py-1.5 text-[11px] text-sf-muted">
          <CosmicIcon glyph="warning" size={11} className="shrink-0 text-sf-muted" />
          <span className="truncate">{disabledReason}</span>
        </div>
      ) : null}

      {/* Telegram macOS-Style Flush Bottom Input Bar */}
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="flex min-h-[54px] w-full items-end gap-1.5 px-3 py-2"
      >
        {/* Left: Iconic Paperclip Trigger + Floating Telegram-Style Attach Popover */}
        <div ref={attachMenuRef} className="relative shrink-0">
          <button
            type="button"
            disabled={disabled || uploading}
            aria-label="添加图片或文件附件"
            aria-expanded={attachMenuOpen}
            aria-haspopup="menu"
            title="附件与快捷操作（也可直接 ⌘V 粘贴或拖拽文件）"
            onClick={() => {
              setActiveSlash(null);
              setAttachMenuOpen((prev) => !prev);
            }}
            className={`flex h-9 w-9 items-center justify-center rounded-full transition-colors disabled:pointer-events-none disabled:opacity-45 ${
              attachMenuOpen
                ? 'bg-sf-accent-soft text-sf-text'
                : 'text-sf-muted hover:bg-sf-accent-soft hover:text-sf-text'
            }`}
          >
            <svg
              width="19"
              height="19"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
            </svg>
          </button>

          {attachMenuOpen ? (
            <div
              role="menu"
              aria-label="附件与快捷操作菜单"
              className="sf-popover absolute bottom-full left-0 z-30 mb-2.5 w-[204px] rounded-2xl border border-[var(--sf-border-strong)] p-1.5 shadow-sf-glass"
            >
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setAttachMenuOpen(false);
                  void handlePickFiles();
                }}
                className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-[13px] font-medium text-sf-text transition-colors hover:bg-sf-accent-soft"
              >
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="shrink-0 text-sf-muted"
                  aria-hidden="true"
                >
                  <rect x="3" y="3" width="18" height="18" rx="3" />
                  <circle cx="8.5" cy="8.5" r="1.5" />
                  <path d="M21 15l-5-5L5 21" />
                </svg>
                <span>图片或文件</span>
              </button>

              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  handleToggleSlashPalette();
                }}
                className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-[13px] font-medium text-sf-text transition-colors hover:bg-sf-accent-soft"
              >
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.75"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  className="shrink-0 text-sf-muted"
                  aria-hidden="true"
                >
                  <path d="M7 20l10-16" />
                </svg>
                <span>斜杠指令面板</span>
              </button>

              <div className="my-1 h-px bg-[var(--sf-border-subtle)]" />

              <button
                type="button"
                role="menuitem"
                onClick={() => handleInsertQuickCommand('/m')}
                className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-[13px] font-medium text-sf-text transition-colors hover:bg-sf-accent-soft"
              >
                <CosmicIcon glyph="sparkle" size={15} className="shrink-0 text-sf-muted" />
                <span>切换模型 (/m)</span>
              </button>

              <button
                type="button"
                role="menuitem"
                onClick={() => handleInsertQuickCommand('/status')}
                className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-[13px] font-medium text-sf-text transition-colors hover:bg-sf-accent-soft"
              >
                <CosmicIcon glyph="pulsarOps" size={15} className="shrink-0 text-sf-muted" />
                <span>会话状态 (/status)</span>
              </button>

              <button
                type="button"
                role="menuitem"
                onClick={() => handleInsertQuickCommand('/compact')}
                className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-[13px] font-medium text-sf-text transition-colors hover:bg-sf-accent-soft"
              >
                <CosmicIcon glyph="stellarVault" size={15} className="shrink-0 text-sf-muted" />
                <span>压缩上下文 (/compact)</span>
              </button>
            </div>
          ) : null}
        </div>

        {/* Center: Clean Borderless Auto-Expanding Telegram Textarea */}
        <textarea
          ref={textareaRef}
          rows={1}
          disabled={disabled}
          value={draftEntry.text}
          onChange={(e) =>
            handleTextareaChange(e.target.value, e.target.selectionStart ?? e.target.value.length)
          }
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          placeholder={disabled && disabledReason ? disabledReason : '输入消息…'}
          aria-label="发送消息输入框"
          className="max-h-40 min-h-[36px] flex-1 resize-none bg-transparent px-1.5 py-[7px] text-[13.5px] leading-[1.48] text-sf-text placeholder:text-sf-muted/65 focus:outline-none disabled:opacity-50"
        />

        {/* Right: Minimal Slash Command Icon + Circular Telegram Send Button */}
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            disabled={disabled}
            aria-label="斜杠命令"
            aria-pressed={Boolean(activeSlash)}
            title="斜杠指令 (/)"
            onClick={handleToggleSlashPalette}
            className={`flex h-9 w-9 items-center justify-center rounded-full font-mono text-[14px] font-semibold transition-colors disabled:pointer-events-none disabled:opacity-45 ${
              activeSlash
                ? 'bg-sf-accent-soft text-sf-text'
                : 'text-sf-muted hover:bg-sf-accent-soft hover:text-sf-text'
            }`}
          >
            /
          </button>

          <button
            type="submit"
            disabled={!canSend}
            aria-label="发送消息"
            title="发送 (Enter · Shift+Enter 换行)"
            className={`flex h-9 w-9 items-center justify-center rounded-full transition-all duration-150 ${
              canSend
                ? 'bg-sf-accent text-sf-on-accent shadow-[0_2px_10px_rgba(0,0,0,0.22)] hover:opacity-90 active:scale-95'
                : 'text-sf-muted/55 cursor-default'
            }`}
          >
            {sending ? (
              <SpacefoldOrb size={16} />
            ) : (
              <svg
                width="17"
                height="17"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M12 19V5" />
                <path d="M5 12l7-7 7 7" />
              </svg>
            )}
          </button>
        </div>
      </form>
    </div>
  );
});
