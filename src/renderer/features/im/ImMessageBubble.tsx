import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactElement,
  type RefObject,
} from 'react';
import type {
  LocalImAttachment,
  LocalImAttachmentDataResult,
  LocalImBackend,
  LocalImEffort,
  LocalImMessage,
  LocalImReactionState,
  SpacefoldDeskApi,
} from '../../../shared/types';
import agentMascotUrl from '../../assets/agent-mascot.jpg';
import { CosmicIcon, SpacefoldButton, SpacefoldOrb, StatusPill } from '../../components/ui';
import { getErrorMessage } from '../../lib/bridge';
import { ImAvatar } from './ImAvatar';
import type { ImLightboxImage } from './ImFilePreviewModal';
import { ImMarkdownContent } from './im-markdown';
import {
  formatFileSize,
  formatImClock,
  IM_BACKEND_LABELS,
  IM_EFFORT_LABELS,
  type ImDisplayMessage,
} from './im-ui-utils';
import { stabilizeStreamingMarkdown, useSmoothStreamText } from './useSmoothStreamText';

export interface CachedImImage {
  readonly dataUrl: string;
  readonly name: string;
  readonly sizeBytes: number;
}

export const MAX_IM_IMAGE_CACHE_ENTRIES = 48;
export const MAX_IM_IMAGE_CACHE_BYTES = 48 * 1024 * 1024; // 48 MiB total dataUrl string length

const SAFE_MEDIA_ATTACHMENT_ID_RE = /^[a-zA-Z0-9._-]+$/;

/**
 * Returns true when running inside Electron's Chromium runtime where our custom
 * `spacefold-im-media://` protocol handler is registered.
 */
export function canUseImMediaProtocol(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    typeof navigator.userAgent === 'string' &&
    navigator.userAgent.includes('Electron')
  );
}

export function buildImMediaProtocolUrl(
  attachmentId: string,
  options?: { readonly thumb?: boolean },
): string | null {
  if (
    attachmentId.length === 0 ||
    attachmentId.length > 128 ||
    attachmentId === '.' ||
    attachmentId === '..' ||
    attachmentId.includes('..') ||
    !SAFE_MEDIA_ATTACHMENT_ID_RE.test(attachmentId)
  ) {
    return null;
  }
  const base = `spacefold-im-media://attachment/${encodeURIComponent(attachmentId)}`;
  return options?.thumb ? `${base}?thumb=1` : base;
}

/** True LRU read: promotes accessed key to most-recently-used position. */
export function getBoundedImageCache(
  cache: Map<string, CachedImImage>,
  key: string,
): CachedImImage | undefined {
  const existing = cache.get(key);
  if (!existing) {
    return undefined;
  }
  cache.delete(key);
  cache.set(key, existing);
  return existing;
}

/**
 * Byte-bounded true LRU write: enforces BOTH max entry count (48) AND max total
 * `dataUrl` string length (48 MiB), evicting least-recently-used entries first.
 */
export function putBoundedImageCache(
  cache: Map<string, CachedImImage>,
  key: string,
  val: CachedImImage,
  maxEntries: number = MAX_IM_IMAGE_CACHE_ENTRIES,
  maxBytes: number = MAX_IM_IMAGE_CACHE_BYTES,
): void {
  if (cache.has(key)) {
    cache.delete(key);
  }
  if (val.dataUrl.length > maxBytes) {
    return;
  }
  cache.set(key, val);

  let totalBytes = 0;
  for (const entry of cache.values()) {
    totalBytes += entry.dataUrl.length;
  }

  while (cache.size > maxEntries || totalBytes > maxBytes) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldestVal = cache.get(oldestKey);
    cache.delete(oldestKey);
    if (oldestVal) {
      totalBytes -= oldestVal.dataUrl.length;
    }
  }
}

const inFlightImageFetchesByCache = new WeakMap<
  Map<string, CachedImImage>,
  Map<string, Promise<LocalImAttachmentDataResult>>
>();
const fallbackInFlightImageFetches = new Map<string, Promise<LocalImAttachmentDataResult>>();

function getInFlightMap(
  cache: Map<string, CachedImImage> | null | undefined,
): Map<string, Promise<LocalImAttachmentDataResult>> {
  if (!cache) {
    return fallbackInFlightImageFetches;
  }
  let map = inFlightImageFetchesByCache.get(cache);
  if (!map) {
    map = new Map();
    inFlightImageFetchesByCache.set(cache, map);
  }
  return map;
}

export function fetchAttachmentImageDeduped(
  api: SpacefoldDeskApi,
  cache: Map<string, CachedImImage> | null | undefined,
  attachmentId: string,
): Promise<LocalImAttachmentDataResult> {
  const inFlightMap = getInFlightMap(cache);
  const existing = inFlightMap.get(attachmentId);
  if (existing) {
    return existing;
  }
  let rawPromise: Promise<LocalImAttachmentDataResult>;
  try {
    rawPromise = api.im.getAttachmentData(attachmentId);
  } catch (err: unknown) {
    return Promise.reject(err);
  }
  const tracked = rawPromise.finally(() => {
    if (inFlightMap.get(attachmentId) === tracked) {
      inFlightMap.delete(attachmentId);
    }
  });
  inFlightMap.set(attachmentId, tracked);
  return tracked;
}

interface AttachmentImageThumbProps {
  readonly api: SpacefoldDeskApi;
  readonly attachment: LocalImAttachment;
  readonly imageCacheRef: RefObject<Map<string, CachedImImage>>;
  readonly onOpenLightbox: (image: ImLightboxImage) => void;
}

type ThumbState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly image: CachedImImage }
  | { readonly status: 'error'; readonly message: string };

const ImAttachmentImageThumb = memo(function ImAttachmentImageThumb({
  api,
  attachment,
  imageCacheRef,
  onOpenLightbox,
}: AttachmentImageThumbProps): ReactElement {
  const [retrySeq, setRetrySeq] = useState(0);
  const [protocolError, setProtocolError] = useState(false);

  const protocolThumbUrl = useMemo(
    () => (canUseImMediaProtocol() ? buildImMediaProtocolUrl(attachment.id, { thumb: true }) : null),
    [attachment.id],
  );
  const protocolFullUrl = useMemo(
    () => (protocolThumbUrl ? buildImMediaProtocolUrl(attachment.id) : null),
    [attachment.id, protocolThumbUrl],
  );

  const [state, setState] = useState<ThumbState>(() => {
    if (protocolThumbUrl) {
      return { status: 'loading' };
    }
    const cache = imageCacheRef.current;
    const cached = cache ? getBoundedImageCache(cache, attachment.id) : undefined;
    return cached ? { status: 'ready', image: cached } : { status: 'loading' };
  });

  useEffect(() => {
    setProtocolError(false);
  }, [attachment.id, retrySeq]);

  useEffect(() => {
    if (protocolThumbUrl) {
      return undefined;
    }
    const cache = imageCacheRef.current;
    const cached = cache && retrySeq === 0 ? getBoundedImageCache(cache, attachment.id) : undefined;
    if (cached) {
      setState({ status: 'ready', image: cached });
      return undefined;
    }
    let active = true;
    setState({ status: 'loading' });
    void fetchAttachmentImageDeduped(api, cache, attachment.id)
      .then((res) => {
        if (!active) return;
        if (res.ok && res.dataUrl.startsWith('data:image/')) {
          const entry: CachedImImage = {
            dataUrl: res.dataUrl,
            name: res.name || attachment.name,
            sizeBytes: res.sizeBytes || attachment.sizeBytes,
          };
          if (imageCacheRef.current) {
            putBoundedImageCache(imageCacheRef.current, attachment.id, entry);
          }
          setState({ status: 'ready', image: entry });
        } else {
          setState({
            status: 'error',
            message: res.ok ? '无效图片格式' : res.message,
          });
        }
      })
      .catch((error: unknown) => {
        if (!active) return;
        setState({ status: 'error', message: getErrorMessage(error, '图片加载失败') });
      });
    return () => {
      active = false;
    };
  }, [api, attachment.id, attachment.name, attachment.sizeBytes, imageCacheRef, protocolThumbUrl, retrySeq]);

  if (protocolThumbUrl && protocolFullUrl) {
    if (protocolError) {
      return (
        <div
          title="图片加载失败"
          className="inline-flex max-w-[240px] items-center gap-2 rounded-xl border border-[var(--sf-border)] bg-sf-recessed px-2.5 py-1.5 text-[11px]"
        >
          <CosmicIcon glyph="warning" size={12} className="shrink-0 text-sf-amber" />
          <div className="min-w-0 flex-1">
            <p className="truncate font-medium text-sf-text">{attachment.name}</p>
            <p className="text-[10px] text-sf-muted">{formatFileSize(attachment.sizeBytes)} · 加载失败</p>
          </div>
          <button
            type="button"
            onClick={() => {
              setProtocolError(false);
              setRetrySeq((n) => n + 1);
            }}
            className="rounded-md border border-[var(--sf-border)] bg-sf-elevated px-1.5 py-0.5 text-[10px] text-sf-text hover:border-[var(--sf-border-strong)]"
          >
            重试
          </button>
        </div>
      );
    }

    return (
      <button
        type="button"
        onClick={() =>
          onOpenLightbox({
            dataUrl: protocolFullUrl,
            name: attachment.name,
            sizeBytes: attachment.sizeBytes,
          })
        }
        title={`预览图片：${attachment.name}`}
        className="group relative overflow-hidden rounded-xl border border-[var(--sf-border)] bg-sf-recessed transition hover:border-[var(--sf-border-strong)]"
      >
        <img
          key={retrySeq}
          src={protocolThumbUrl}
          alt={attachment.name}
          loading="lazy"
          decoding="async"
          onError={() => setProtocolError(true)}
          className="max-h-52 max-w-[280px] object-cover transition-transform duration-150 group-hover:scale-[1.01]"
        />
        <span className="absolute bottom-1.5 left-1.5 rounded-md bg-black/70 px-1.5 py-0.5 text-[10px] text-white/90 truncate max-w-[200px]">
          {attachment.name}
        </span>
      </button>
    );
  }

  if (state.status === 'loading') {
    return (
      <div className="flex h-24 w-36 flex-col items-center justify-center gap-1 rounded-xl border border-[var(--sf-border)] bg-sf-recessed px-2 text-center">
        <SpacefoldOrb size={16} />
        <span className="max-w-full truncate text-[10px] text-sf-muted">{attachment.name}</span>
      </div>
    );
  }

  if (state.status === 'error') {
    return (
      <div
        title={state.message}
        className="inline-flex max-w-[240px] items-center gap-2 rounded-xl border border-[var(--sf-border)] bg-sf-recessed px-2.5 py-1.5 text-[11px]"
      >
        <CosmicIcon glyph="warning" size={12} className="shrink-0 text-sf-amber" />
        <div className="min-w-0 flex-1">
          <p className="truncate font-medium text-sf-text">{attachment.name}</p>
          <p className="text-[10px] text-sf-muted">{formatFileSize(attachment.sizeBytes)} · 加载失败</p>
        </div>
        <button
          type="button"
          onClick={() => {
            imageCacheRef.current?.delete(attachment.id);
            setRetrySeq((n) => n + 1);
          }}
          className="rounded-md border border-[var(--sf-border)] bg-sf-elevated px-1.5 py-0.5 text-[10px] text-sf-text hover:border-[var(--sf-border-strong)]"
        >
          重试
        </button>
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={() => onOpenLightbox(state.image)}
      title={`预览图片：${state.image.name}`}
      className="group relative overflow-hidden rounded-xl border border-[var(--sf-border)] bg-sf-recessed transition hover:border-[var(--sf-border-strong)]"
    >
      <img
        src={state.image.dataUrl}
        alt={state.image.name}
        className="max-h-52 max-w-[280px] object-cover transition-transform duration-150 group-hover:scale-[1.01]"
      />
      <span className="absolute bottom-1.5 left-1.5 rounded-md bg-black/70 px-1.5 py-0.5 text-[10px] text-white/90 truncate max-w-[200px]">
        {state.image.name}
      </span>
    </button>
  );
});

const PROGRESS_HEADER_RE = /^(?:✨|🤖)\s*\*\*([^*]+)\*\*(.*)$/;
const PROGRESS_STATUS_LINE_RE =
  /^(?:(?:🧠|📝|🚀|🔧|⚙️|⏳|💭|✅|🔍|⚡)\s*|思考中|正在思考|正在拟定|已批准|运行中|准备中|处理中|Thinking|Working)/i;
const LEADING_STATUS_EMOJI_RE = /^(?:🧠|📝|🚀|🔧|⚙️|⏳|💭|✅|🔍|⚡|✨|🤖)\s*/u;

interface ParsedStreamingView {
  readonly isThinkingPlaceholder: boolean;
  readonly phaseLabel: string;
  readonly metaLabel: string | null;
  readonly bodyMd: string;
}

function cleanMetaSegment(raw: string): string {
  return raw
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\s*·\s*/g, ' · ')
    .replace(/^\s*·\s*|\s*·\s*$/g, '')
    .trim();
}

function parseStreamingContent(
  rawText: string,
  activeTool?: string | null,
): ParsedStreamingView {
  const trimmed = rawText.trim();
  let metaLabel: string | null = null;
  let body = trimmed;

  const lines = trimmed.split(/\r?\n/);
  const firstLine = (lines[0] ?? '').trim();
  const headerMatch = PROGRESS_HEADER_RE.exec(firstLine);
  if (headerMatch) {
    const title = (headerMatch[1] ?? '').trim();
    const rest = cleanMetaSegment(headerMatch[2] ?? '');
    metaLabel = rest ? `${title} · ${rest}` : title;
    body = lines.slice(1).join('\n').trim();
  }

  const nonEmptyBodyLines = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const isStatusOnly =
    nonEmptyBodyLines.length === 0 ||
    (nonEmptyBodyLines.length <= 6 &&
      nonEmptyBodyLines.every((line) => PROGRESS_STATUS_LINE_RE.test(line)));

  if (isStatusOnly) {
    const rawLast = nonEmptyBodyLines[nonEmptyBodyLines.length - 1] ?? '';
    const cleanedLast = rawLast.replace(LEADING_STATUS_EMOJI_RE, '').trim();
    const phaseLabel = activeTool
      ? `执行 ${activeTool}…`
      : cleanedLast || '思考中…';
    return {
      isThinkingPlaceholder: true,
      phaseLabel,
      metaLabel,
      bodyMd: '',
    };
  }

  const cleanBody = body.replace(/\s*▍\s*$/, '');
  return {
    isThinkingPlaceholder: false,
    phaseLabel: activeTool ? `执行 ${activeTool}…` : '生成中…',
    metaLabel,
    bodyMd: cleanBody,
  };
}

interface ReactionBadgeSpec {
  readonly emoji: string;
  readonly label: string;
}

function resolveReactionBadge(state: LocalImReactionState): ReactionBadgeSpec | null {
  switch (state) {
    case 'queued':
      return { emoji: '🫡', label: '已排队等待处理' };
    case 'working':
      return { emoji: '👀', label: 'Agent 正在处理' };
    case 'done':
      return { emoji: '👌', label: 'Agent 已完成' };
    case 'error':
      return { emoji: '⚠️', label: '执行异常' };
    default:
      return null;
  }
}

const VALID_IM_EFFORTS: ReadonlySet<string> = new Set<LocalImEffort>([
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
]);

function isLocalImEffort(value: string): value is LocalImEffort {
  return VALID_IM_EFFORTS.has(value);
}

interface CompactCheckTick {
  readonly kind: 'sending' | 'failed' | 'done' | 'sent';
  readonly symbol: string;
  readonly label: string;
  readonly toneClass: string;
}

function resolveCompactUserCheck(message: LocalImMessage): CompactCheckTick | null {
  if (message.senderRole !== 'user') return null;
  if (message.status === 'sending') {
    return { kind: 'sending', symbol: '', label: '发送中', toneClass: 'text-sf-muted' };
  }
  if (message.status === 'failed' || message.reactionState === 'error') {
    return { kind: 'failed', symbol: '!', label: '发送或执行失败', toneClass: 'text-sf-crimson font-semibold' };
  }
  if (message.reactionState === 'done') {
    return { kind: 'done', symbol: '✓✓', label: '已完成', toneClass: 'text-sf-emerald' };
  }
  return { kind: 'sent', symbol: '✓', label: '已送达', toneClass: 'text-sf-muted' };
}

export interface ImMessageBubbleProps {
  readonly api: SpacefoldDeskApi;
  readonly message: ImDisplayMessage;
  readonly groupedWithPrev?: boolean;
  readonly isActive?: boolean;
  readonly highlighted: boolean;
  readonly actionBusy: boolean;
  readonly imageCacheRef: RefObject<Map<string, CachedImImage>>;
  readonly onOpenContextMenu?: (
    message: LocalImMessage,
    event: ReactMouseEvent<HTMLDivElement>,
  ) => void;
  readonly onJumpToMessage: (messageId: string) => void;
  readonly onCopyText: (text: string, toastLabel?: string) => void;
  readonly onOpenUrl: (url: string) => void;
  readonly onOpenFileChip: (fileUrl: string, label: string) => void;
  readonly onOpenLightbox: (image: ImLightboxImage) => void;
  readonly onApprovalDecision: (message: LocalImMessage, approved: boolean) => void;
  readonly onPickerSelectModel: (
    message: LocalImMessage,
    backend: LocalImBackend,
    model: string,
  ) => void;
  readonly onPickerSelectEffort: (
    message: LocalImMessage,
    backend: LocalImBackend,
    effort: LocalImEffort,
  ) => void;
  readonly onRetryAction: (message: LocalImMessage, retryKey: string) => void;
  readonly onStopRun: () => void;
}

export const ImMessageBubble = memo(function ImMessageBubble({
  api,
  message,
  groupedWithPrev = false,
  isActive = true,
  highlighted,
  actionBusy,
  imageCacheRef,
  onOpenContextMenu,
  onJumpToMessage,
  onCopyText,
  onOpenUrl,
  onOpenFileChip,
  onOpenLightbox,
  onApprovalDecision,
  onPickerSelectModel,
  onPickerSelectEffort,
  onRetryAction,
  onStopRun,
}: ImMessageBubbleProps): ReactElement {
  const [traceExpanded, setTraceExpanded] = useState(false);

  const isUser = message.senderRole === 'user';
  const isSystem = message.senderRole === 'system' || message.msgKind === 'system';
  const isAlert = message.msgKind === 'alert';
  const isStreaming = message.status === 'streaming';
  const tick = resolveCompactUserCheck(message);
  const reactionBadge = isUser ? resolveReactionBadge(message.reactionState) : null;
  const traceSteps = message.card?.traceSteps ?? [];
  const approval = message.card?.approval ?? null;
  const picker = message.card?.picker ?? null;
  const retryKey = message.card?.retryKey ?? null;
  const footerText = message.card?.footerText ?? null;
  const showStop = Boolean(message.card?.showStopButton) || isStreaming;

  const isStreamLike = isStreaming || Boolean(message._isStreamPlaceholder);
  const streamingView = useMemo(
    () => (isStreamLike ? parseStreamingContent(message.textMd, message._activeTool) : null),
    [isStreamLike, message.textMd, message._activeTool],
  );
  const rawBodyMd = streamingView ? streamingView.bodyMd : message.textMd;
  const smoothBodyMd = useSmoothStreamText(
    rawBodyMd,
    isStreaming && !streamingView?.isThinkingPlaceholder,
    isActive,
  );
  const displayBodyMd =
    isStreaming && !streamingView?.isThinkingPlaceholder
      ? stabilizeStreamingMarkdown(smoothBodyMd)
      : smoothBodyMd;

  const handleCopyCode = useCallback(
    (code: string): void => {
      onCopyText(code, '已复制代码片段');
    },
    [onCopyText],
  );

  const handleBubbleContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>): void => {
      if (!onOpenContextMenu) return;
      event.preventDefault();
      onOpenContextMenu(message, event);
    },
    [message, onOpenContextMenu],
  );

  if (isSystem && !approval && !picker && !isAlert) {
    return (
      <div
        data-im-msg-id={message.id}
        className="flex justify-center py-1"
      >
        <div
          className={`max-w-[85%] rounded-full border px-3 py-1 text-[11px] text-sf-muted transition-colors ${
            highlighted
              ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text'
              : 'border-[var(--sf-border-subtle)] bg-sf-recessed'
          }`}
        >
          {message.textMd}
        </div>
      </div>
    );
  }

  const imageAttachments = message.attachments.filter((att) => att.kind === 'image');
  const fileAttachments = message.attachments.filter((att) => att.kind !== 'image');

  const showCompactThinkingCapsule = Boolean(
    isStreaming &&
      !isUser &&
      !isAlert &&
      !approval &&
      !picker &&
      imageAttachments.length === 0 &&
      fileAttachments.length === 0 &&
      (streamingView?.isThinkingPlaceholder || smoothBodyMd.trim().length === 0),
  );

  if (showCompactThinkingCapsule && streamingView) {
    return (
      <article
        data-im-msg-id={message.id}
        className="group flex w-full items-start justify-start gap-2.5"
      >
        {groupedWithPrev ? (
          <div aria-hidden="true" className="w-7 shrink-0" />
        ) : (
          <ImAvatar forceMascot size="xs" className="mt-0.5" />
        )}

        <div
          className={`relative max-w-[82%] overflow-hidden rounded-[18px] border border-[var(--sf-border-strong)] bg-[var(--sf-im-bubble-assistant)] px-3.5 py-2.5 shadow-sm ${
            groupedWithPrev ? '' : 'rounded-bl-[5px]'
          }`}
        >
          {/* Ultra-subtle liquid obsidian bottom warp-beam */}
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-x-0 bottom-0 h-[1.5px] overflow-hidden opacity-75"
          >
            <div className="sf-progress-beam h-full w-2/5" />
          </div>

          <div className="flex items-center gap-2.5">
            <SpacefoldOrb size={15} className="shrink-0" />
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <span className="sf-thinking-shimmer text-[12.5px] font-medium tracking-tight">
                {streamingView.phaseLabel}
              </span>
              {streamingView.metaLabel ? (
                <span className="font-mono text-[10.5px] text-sf-muted sf-tabular">
                  {streamingView.metaLabel}
                </span>
              ) : null}
            </div>

            {showStop ? (
              <button
                type="button"
                disabled={actionBusy}
                onClick={onStopRun}
                aria-label="停止生成"
                title="停止生成"
                className="ml-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-[var(--sf-border)] bg-[var(--sf-im-inset)] text-sf-muted transition-colors hover:border-sf-crimson/40 hover:bg-[var(--sf-crimson-soft)] hover:text-sf-crimson disabled:opacity-45"
              >
                <span
                  aria-hidden="true"
                  className="h-2 w-2 rounded-[2px] bg-current"
                />
              </button>
            ) : null}
          </div>

          {/* Inline tool trace steps while still thinking */}
          {traceSteps.length > 0 ? (
            <div className="mt-2 rounded-xl border border-[var(--sf-border)] bg-[var(--sf-im-inset)]">
              <button
                type="button"
                aria-expanded={traceExpanded}
                onClick={() => setTraceExpanded((prev) => !prev)}
                className="flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-[11px] font-medium text-sf-muted transition hover:text-sf-text"
              >
                <span className="flex items-center gap-1.5">
                  <CosmicIcon glyph="sparkle" size={11} />
                  <span>思考中 · 工具 {traceSteps.length} 步</span>
                </span>
                <span className="font-mono text-[10px]">{traceExpanded ? '收起 ▴' : '展开 ▾'}</span>
              </button>
              {traceExpanded ? (
                <ul className="space-y-1 border-t border-[var(--sf-border-subtle)] px-2.5 py-2">
                  {traceSteps.map((step) => (
                    <li key={step.id} className="flex items-center justify-between gap-2 text-[11px]">
                      <span className="flex min-w-0 items-center gap-1.5 text-sf-text/85">
                        {step.status === 'in_progress' ? (
                          <SpacefoldOrb size={12} />
                        ) : step.status === 'error' ? (
                          <CosmicIcon glyph="warning" size={12} className="shrink-0 text-sf-crimson" />
                        ) : (
                          <CosmicIcon glyph="checkMark" size={12} className="shrink-0 text-sf-emerald" />
                        )}
                        <span className="truncate font-mono text-[10.5px]">{step.title}</span>
                      </span>
                      {step.durationSeconds !== undefined ? (
                        <span className="shrink-0 font-mono text-[10px] text-sf-muted sf-tabular">
                          {step.durationSeconds.toFixed(1)}s
                        </span>
                      ) : null}
                    </li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}
        </div>
      </article>
    );
  }

  return (
    <article
      data-im-msg-id={message.id}
      className={`group flex w-full items-start gap-2.5 ${isUser ? 'justify-end' : 'justify-start'}`}
    >
      {!isUser ? (
        groupedWithPrev ? (
          <div aria-hidden="true" className="w-7 shrink-0" />
        ) : (
          <ImAvatar
            forceMascot={!isAlert}
            glyphOverride={isAlert ? 'bell' : undefined}
            size="xs"
            className="mt-0.5"
          />
        )
      ) : null}

      <div
        className={`flex max-w-[82%] flex-col ${isUser ? 'items-end' : 'items-start'} ${
          isStreaming && !isUser ? 'min-w-[180px]' : ''
        }`}
      >
      <div
        onContextMenu={handleBubbleContextMenu}
        className={`relative w-full rounded-[18px] border px-4 py-2.5 transition-colors duration-150 ${
          groupedWithPrev ? '' : isUser ? 'rounded-br-[5px]' : 'rounded-bl-[5px]'
        } ${
          isAlert
            ? 'border-sf-amber/35 bg-[var(--sf-amber-soft)]'
            : isUser
              ? 'border-[var(--sf-border-strong)] bg-[var(--sf-im-bubble-user)] shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]'
              : 'border-[var(--sf-border-strong)] bg-[var(--sf-im-bubble-assistant)] shadow-[inset_0_1px_0_rgba(255,255,255,0.04)]'
        } ${highlighted ? 'ring-2 ring-sf-accent/45 border-[var(--sf-accent)]' : ''}`}
      >
        {/* Sender header for Assistant / Alert messages (hidden on grouped continuation bubbles) */}
        {!isUser && !groupedWithPrev ? (
          <div className="mb-1 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="text-[11px] font-semibold tracking-tight text-sf-text/90">
                {message.senderName || (isAlert ? '系统告警' : 'Agent')}
              </span>
              {streamingView?.metaLabel ? (
                <span className="font-mono text-[10px] text-sf-muted sf-tabular">
                  {streamingView.metaLabel}
                </span>
              ) : null}
            </div>
          </div>
        ) : null}

        {/* Quote-reply bar (clickable jump-to-message) */}
        {message.replyTo ? (
          <button
            type="button"
            onClick={() => onJumpToMessage(message.replyTo!.id)}
            className="mb-2 flex w-full flex-col items-start rounded-lg border border-[var(--sf-border)] border-l-2 border-l-[var(--sf-border-strong)] bg-[var(--sf-im-inset)] px-2.5 py-1.5 text-left transition hover:bg-sf-accent-soft"
          >
            <span className="text-[10.5px] font-semibold text-sf-text">
              {message.replyTo.senderName || (message.replyTo.senderRole === 'user' ? '我' : 'Agent')}
            </span>
            <span className="line-clamp-1 text-[11px] text-sf-muted">{message.replyTo.preview}</span>
          </button>
        ) : null}

        {/* Collapsible Thinking & Tool Trace Accordion */}
        {traceSteps.length > 0 ? (
          <div className="mb-2.5 rounded-xl border border-[var(--sf-border)] bg-[var(--sf-im-inset)]">
            <button
              type="button"
              aria-expanded={traceExpanded}
              onClick={() => setTraceExpanded((prev) => !prev)}
              className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-[11.5px] font-medium text-sf-muted transition hover:text-sf-text"
            >
              <span className="flex items-center gap-1.5">
                {traceSteps.some((s) => s.status === 'in_progress') ? (
                  <SpacefoldOrb size={13} />
                ) : (
                  <CosmicIcon glyph="sparkle" size={12} />
                )}
                <span>
                  {isStreaming ? '思考中' : '已思考'} · 工具 {traceSteps.length} 步
                </span>
              </span>
              <span className="text-[10px] font-mono">{traceExpanded ? '收起 ▴' : '展开 ▾'}</span>
            </button>

            {traceExpanded ? (
              <ul className="space-y-1 border-t border-[var(--sf-border-subtle)] px-2.5 py-2">
                {traceSteps.map((step) => (
                  <li key={step.id} className="flex items-center justify-between gap-2 text-[11px]">
                    <span className="flex min-w-0 items-center gap-1.5 text-sf-text/85">
                      {step.status === 'in_progress' ? (
                        <SpacefoldOrb size={12} />
                      ) : step.status === 'error' ? (
                        <CosmicIcon glyph="warning" size={12} className="shrink-0 text-sf-crimson" />
                      ) : (
                        <CosmicIcon glyph="checkMark" size={12} className="shrink-0 text-sf-emerald" />
                      )}
                      <span className="truncate font-mono text-[10.5px]">{step.title}</span>
                    </span>
                    {step.durationSeconds !== undefined ? (
                      <span className="shrink-0 font-mono text-[10px] text-sf-muted sf-tabular">
                        {step.durationSeconds.toFixed(1)}s
                      </span>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        ) : null}

        {/* Main Markdown Text */}
        {displayBodyMd.trim().length > 0 ? (
          <ImMarkdownContent
            text={displayBodyMd}
            onOpenUrl={onOpenUrl}
            onOpenFileChip={onOpenFileChip}
            onCopyCode={handleCopyCode}
          />
        ) : isStreaming ? (
          <span className="sf-thinking-shimmer text-xs font-medium">正在组织回复…</span>
        ) : null}

        {/* Image Attachments */}
        {imageAttachments.length > 0 ? (
          <div className="mt-2.5 flex flex-wrap gap-2">
            {imageAttachments.map((att) => (
              <ImAttachmentImageThumb
                key={att.id}
                api={api}
                attachment={att}
                imageCacheRef={imageCacheRef}
                onOpenLightbox={onOpenLightbox}
              />
            ))}
          </div>
        ) : null}

        {/* File / Audio / Video Attachments */}
        {fileAttachments.length > 0 ? (
          <div className="mt-2 flex flex-col gap-1.5">
            {fileAttachments.map((att) => (
              <div
                key={att.id}
                className="flex items-center justify-between gap-2.5 rounded-xl border border-[var(--sf-border)] bg-[var(--sf-im-inset)] px-2.5 py-2"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <CosmicIcon glyph="stellarVault" size={14} className="shrink-0 text-sf-muted" />
                  <div className="min-w-0">
                    <p className="truncate text-xs font-medium text-sf-text">{att.name}</p>
                    <p className="text-[10px] text-sf-muted sf-tabular">
                      {formatFileSize(att.sizeBytes)} · {att.mimeType}
                    </p>
                  </div>
                </div>
                <span className="shrink-0 rounded-md border border-[var(--sf-border-subtle)] bg-sf-recessed px-1.5 py-0.5 font-mono text-[10px] uppercase text-sf-muted">
                  {att.kind}
                </span>
              </div>
            ))}
          </div>
        ) : null}

        {/* High-Contrast Write-Approval Card */}
        {approval ? (
          <div className="mt-3 rounded-xl border border-sf-amber/35 bg-[var(--sf-im-inset)] p-3 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-xs font-semibold text-sf-text">
                <CosmicIcon glyph="daemonShield" size={14} className="text-sf-amber" />
                <span>需要写入 / 执行审批</span>
              </div>
              {approval.status === 'pending' ? (
                <StatusPill tone="amber" indicator="pulse" size="sm">
                  待确认
                </StatusPill>
              ) : approval.status === 'approved' ? (
                <StatusPill tone="emerald" indicator="dot" size="sm">
                  已批准
                </StatusPill>
              ) : (
                <StatusPill tone="crimson" indicator="dot" size="sm">
                  已拒绝
                </StatusPill>
              )}
            </div>

            {approval.status === 'pending' ? (
              <div className="flex flex-wrap items-center gap-2">
                <SpacefoldButton
                  variant="primary"
                  size="xs"
                  icon="checkMark"
                  disabled={actionBusy}
                  onClick={() => onApprovalDecision(message, true)}
                >
                  批准执行
                </SpacefoldButton>
                <SpacefoldButton
                  variant="danger"
                  size="xs"
                  icon="closeX"
                  disabled={actionBusy}
                  onClick={() => onApprovalDecision(message, false)}
                >
                  拒绝
                </SpacefoldButton>
              </div>
            ) : approval.decidedAt ? (
              <p className="text-[10.5px] text-sf-muted sf-tabular">
                处理时间：{formatImClock(approval.decidedAt)}
                {approval.decidedBy ? ` · ${approval.decidedBy}` : ''}
              </p>
            ) : null}
          </div>
        ) : null}

        {/* Native Inline Keyboard Picker Card */}
        {picker ? (
          <div className="mt-3 rounded-xl border border-[var(--sf-border)] bg-[var(--sf-im-inset)] p-3 space-y-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] font-semibold text-sf-text">
                {picker.kind === 'model' ? '快速切换模型' : '快速调整思考深度'}
              </span>
              <span className="font-mono text-[10px] text-sf-muted">
                {IM_BACKEND_LABELS[picker.activeBackend]}
              </span>
            </div>

            {picker.choices && picker.choices.length > 0 ? (
              <div className="flex flex-wrap gap-1.5">
                {picker.choices.map((choice) => (
                  <button
                    key={`${choice.backend}-${choice.slug}`}
                    type="button"
                    disabled={actionBusy}
                    onClick={() => onPickerSelectModel(message, choice.backend, choice.slug)}
                    className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors disabled:opacity-50 ${
                      choice.active
                        ? 'border-[var(--sf-border-strong)] bg-sf-accent text-sf-on-accent'
                        : 'border-[var(--sf-border)] bg-sf-recessed text-sf-text hover:border-[var(--sf-border-strong)] hover:bg-sf-accent-soft'
                    }`}
                  >
                    {choice.label}
                  </button>
                ))}
              </div>
            ) : null}

            {picker.efforts.length > 0 ? (
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[10px] text-sf-muted">深度：</span>
                {picker.efforts.map((eff) => {
                  if (!isLocalImEffort(eff)) {
                    return null;
                  }
                  const active = picker.activeEffort === eff;
                  return (
                    <button
                      key={eff}
                      type="button"
                      disabled={actionBusy}
                      onClick={() => onPickerSelectEffort(message, picker.activeBackend, eff)}
                      className={`rounded-lg border px-2 py-0.5 text-[10.5px] font-medium transition-colors disabled:opacity-50 ${
                        active
                          ? 'border-[var(--sf-border-strong)] bg-sf-accent text-sf-on-accent'
                          : 'border-[var(--sf-border)] bg-sf-recessed text-sf-muted hover:text-sf-text'
                      }`}
                    >
                      {IM_EFFORT_LABELS[eff] ?? eff}
                    </button>
                  );
                })}
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Inline Retry Control (Stop is integrated cleanly into the compact streaming footer below) */}
        {retryKey ? (
          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            <SpacefoldButton
              variant="secondary"
              size="xs"
              icon="orbitalSync"
              disabled={actionBusy}
              onClick={() => onRetryAction(message, retryKey)}
            >
              重试
            </SpacefoldButton>
          </div>
        ) : null}

        {/* Footer: Compact live streaming status/stop OR model/duration/token telemetry + Timestamp + Delivery Ticks */}
        <div className="mt-1.5 flex flex-wrap items-center justify-between gap-3 pt-0.5">
          {isStreaming ? (
            <div className="flex items-center gap-2">
              <span className="inline-flex items-center gap-1.5 text-[11px] text-sf-muted">
                <SpacefoldOrb size={12} />
                <span className="sf-thinking-shimmer font-medium">
                  {streamingView?.phaseLabel ?? '生成中…'}
                </span>
              </span>
              {showStop ? (
                <button
                  type="button"
                  disabled={actionBusy}
                  onClick={onStopRun}
                  aria-label="停止生成"
                  title="停止生成"
                  className="inline-flex items-center gap-1 rounded-full border border-[var(--sf-border)] bg-[var(--sf-im-inset)] px-2 py-0.5 text-[10px] font-medium text-sf-muted transition-colors hover:border-sf-crimson/40 hover:bg-[var(--sf-crimson-soft)] hover:text-sf-crimson disabled:opacity-45"
                >
                  <span aria-hidden="true" className="h-1.5 w-1.5 rounded-[1.5px] bg-current" />
                  <span>停止</span>
                </button>
              ) : null}
            </div>
          ) : footerText ? (
            <span className="font-mono text-[10px] text-sf-muted sf-tabular">
              {footerText.replace(/^(?:✨|🤖)\s*/u, '')}
            </span>
          ) : (
            <span />
          )}
          <div className="flex items-center gap-1.5 text-[10px] text-sf-muted/90 sf-tabular">
            {message.editedAt ? <span>已编辑</span> : null}
            <span>{formatImClock(message.createdAt)}</span>
            {tick ? (
              <span
                title={tick.label}
                aria-label={tick.label}
                className={`inline-flex items-center leading-none ${tick.toneClass}`}
              >
                {tick.kind === 'sending' ? (
                  <svg
                    width="11"
                    height="11"
                    viewBox="0 0 16 16"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.6"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden="true"
                  >
                    <circle cx="8" cy="8" r="6" />
                    <path d="M8 4.8V8l2.2 1.4" />
                  </svg>
                ) : (
                  tick.symbol
                )}
              </span>
            ) : null}
          </div>
        </div>
      </div>

      {/* Telegram-Style Reaction Capsule Pill below user message ([🫡 / 👀 / 👌 + Cat Mascot]) */}
      {reactionBadge ? (
        <div
          key={message.reactionState ?? 'none'}
          role="status"
          title={reactionBadge.label}
          aria-label={reactionBadge.label}
          className={`sf-reaction-pop mt-1.5 inline-flex items-center gap-1.5 rounded-full border py-0.5 pl-2 pr-1 shadow-sm select-none ${
            message.reactionState === 'error'
              ? 'border-sf-crimson/35 bg-[var(--sf-crimson-soft)]'
              : 'border-[var(--sf-border-strong)] bg-[var(--sf-im-bubble-assistant)]'
          }`}
        >
          <span className="text-[13px] leading-none" aria-hidden="true">
            {reactionBadge.emoji}
          </span>
          <img
            src={agentMascotUrl}
            alt=""
            aria-hidden="true"
            className="h-[18px] w-[18px] rounded-full object-cover ring-1 ring-[var(--sf-border-strong)]"
          />
        </div>
      ) : null}
      </div>
    </article>
  );
});
