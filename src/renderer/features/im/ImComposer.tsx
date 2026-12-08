import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent,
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
import { CosmicIcon, SpacefoldButton, SpacefoldOrb, type StatusTone } from '../../components/ui';
import { getErrorMessage } from '../../lib/bridge';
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

export const ImComposer = memo(function ImComposer({
  api,
  chat,
  topic,
  disabled,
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
    return () => {
      flushPendingImDraft(api.im, cache, prevChatId, prevTopicId);
    };
  }, [api.im, chat.id, composerCacheRef, topic?.id]);

  // Auto-resize textarea smoothly up to 160px
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(160, Math.max(40, el.scrollHeight))}px`;
  }, [draftEntry.text, scopeKey]);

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
    cache.uploadingScopes.add(scopeKey);
    notifyImComposerCache(cache);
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
      cache.uploadingScopes.delete(scopeKey);
      notifyImComposerCache(cache);
    }
  }, [api.im, appendAttachmentsToScope, composerCacheRef, disabled, onNotify, scopeKey]);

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
      const targetScope = scopeKey;
      const cache = composerCacheRef.current;
      cache.uploadingScopes.add(targetScope);
      notifyImComposerCache(cache);

      void (async () => {
        try {
          const uploaded: LocalImAttachment[] = [];
          for (const file of imageFiles) {
            if (file.size > LOCAL_IM_MAX_ATTACHMENT_BYTES) {
              onNotify(`图片 ${file.name || '剪贴板图片'} 超过 16 MiB 限制`, 'amber');
              continue;
            }
            const ext = (file.type.split('/')[1] || 'png').replace(/[^a-z0-9]/gi, '');
            const name =
              file.name && file.name.trim().length > 0
                ? file.name.trim()
                : `paste-${Date.now()}.${ext}`;
            const dataBase64 = await readBlobAsBase64(file);
            const res = await api.im.uploadAttachment({
              name,
              mimeType: file.type || 'image/png',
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
          onNotify(getErrorMessage(error, '粘贴上传图片失败'), 'crimson');
        } finally {
          cache.uploadingScopes.delete(targetScope);
          notifyImComposerCache(cache);
        }
      })();
    },
    [api.im, appendAttachmentsToScope, composerCacheRef, onNotify, scopeKey],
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
    <div className="relative shrink-0 border-t border-[var(--sf-border-subtle)] bg-sf-surface px-4 py-3">
      {/* Slash Command Autocomplete Palette (.sf-popover — ZERO backdrop-blur) */}
      {activeSlash && visibleSlashCommands.length > 0 ? (
        <div
          role="listbox"
          aria-label="斜杠命令补全"
          className="sf-popover absolute bottom-full left-4 right-4 z-30 mb-2 max-h-60 overflow-y-auto rounded-2xl border border-[var(--sf-border-strong)] p-1.5 shadow-sf-glass"
        >
          <div className="flex items-center justify-between px-2.5 py-1 text-[10px] font-medium text-sf-muted">
            <span>斜杠指令</span>
            <span className="font-mono">↑↓ 选择 · Tab/Enter 补全 · Esc 关闭</span>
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
                className={`flex w-full items-center justify-between gap-3 rounded-xl px-2.5 py-1.5 text-left transition-colors ${
                  active
                    ? 'bg-sf-accent-soft text-sf-text'
                    : 'text-sf-text/85 hover:bg-sf-recessed'
                }`}
              >
                <span className="font-mono text-xs font-semibold text-sf-text shrink-0">
                  {spec.usage}
                </span>
                <span className="truncate text-[11px] text-sf-muted">{spec.description}</span>
              </button>
            );
          })}
        </div>
      ) : null}

      {/* Quote-Reply Preview Chip */}
      {draftEntry.replyTo ? (
        <div className="mb-2 flex items-center justify-between gap-2 rounded-xl border border-[var(--sf-border)] bg-sf-recessed px-3 py-1.5">
          <div className="min-w-0 flex-1 border-l-2 border-[var(--sf-border-strong)] pl-2">
            <p className="text-[10.5px] font-semibold text-sf-text">
              引用回复 · {draftEntry.replyTo.senderName || (draftEntry.replyTo.senderRole === 'user' ? '我' : 'Agent')}
            </p>
            <p className="truncate text-[11px] text-sf-muted">{draftEntry.replyTo.preview}</p>
          </div>
          <SpacefoldButton
            variant="ghost"
            size="xs"
            icon="closeX"
            aria-label="取消引用回复"
            onClick={handleClearReplyTo}
          />
        </div>
      ) : null}

      {/* Pending Uploaded Attachments Strip */}
      {draftEntry.attachments.length > 0 || uploading ? (
        <div className="mb-2 flex flex-wrap items-center gap-1.5">
          {draftEntry.attachments.map((att) => (
            <div
              key={att.id}
              className="inline-flex max-w-[220px] items-center gap-1.5 rounded-lg border border-[var(--sf-border)] bg-sf-recessed px-2 py-1 text-[11px]"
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
                className="rounded p-0.5 text-sf-muted hover:text-sf-text"
              >
                <CosmicIcon glyph="closeX" size={10} />
              </button>
            </div>
          ))}
          {uploading ? (
            <span className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--sf-border)] bg-sf-recessed px-2 py-1 text-[11px] text-sf-muted">
              <SpacefoldOrb size={13} />
              <span>上传附件中…</span>
            </span>
          ) : null}
        </div>
      ) : null}

      {/* Main Composer Box */}
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="mx-auto flex w-full max-w-4xl items-end gap-2 rounded-2xl border border-[var(--sf-border-strong)] bg-sf-elevated px-3 py-2 shadow-[inset_0_1px_0_rgba(255,255,255,0.04)] transition-colors focus-within:border-sf-accent/45"
      >
        <SpacefoldButton
          variant="ghost"
          size="sm"
          icon="fileUpload"
          disabled={disabled || uploading}
          aria-label="添加图片或文件附件"
          title="上传附件（或直接 ⌘V 粘贴截图）"
          onClick={() => void handlePickFiles()}
        />

        <textarea
          ref={textareaRef}
          rows={1}
          disabled={disabled}
          value={draftEntry.text}
          onChange={(e) => handleTextareaChange(e.target.value, e.target.selectionStart ?? e.target.value.length)}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
          placeholder={
            chat.kind === 'channel'
              ? '输入追问内容或 /status 指令…（Enter 发送，Shift+Enter 换行）'
              : '输入指令，或键入 / 呼出斜杠命令…（支持 ⌘V 粘贴图片）'
          }
          aria-label="发送消息输入框"
          className="max-h-40 min-h-[36px] flex-1 resize-none bg-transparent py-1.5 text-[13px] leading-relaxed text-sf-text placeholder:text-sf-muted/70 focus:outline-none disabled:opacity-50"
        />

        <SpacefoldButton
          variant="primary"
          size="sm"
          icon="paperSend"
          loading={sending}
          disabled={!canSend}
          type="submit"
          aria-label="发送消息"
          title="发送 (Enter)"
        >
          发送
        </SpacefoldButton>
      </form>
    </div>
  );
});
