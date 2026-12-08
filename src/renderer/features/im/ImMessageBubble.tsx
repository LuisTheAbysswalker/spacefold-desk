import {
  memo,
  useCallback,
  useEffect,
  useState,
  type ReactElement,
  type RefObject,
} from 'react';
import type {
  LocalImAttachment,
  LocalImBackend,
  LocalImEffort,
  LocalImMessage,
  SpacefoldDeskApi,
} from '../../../shared/types';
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
  resolveDeliveryTick,
  type ImDisplayMessage,
} from './im-ui-utils';

export interface CachedImImage {
  readonly dataUrl: string;
  readonly name: string;
  readonly sizeBytes: number;
}

const MAX_IM_IMAGE_CACHE = 48;

function putBoundedImageCache(
  cache: Map<string, CachedImImage>,
  key: string,
  val: CachedImImage,
): void {
  if (cache.has(key)) {
    cache.delete(key);
  }
  cache.set(key, val);
  while (cache.size > MAX_IM_IMAGE_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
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
  const [state, setState] = useState<ThumbState>(() => {
    const cached = imageCacheRef.current?.get(attachment.id);
    return cached ? { status: 'ready', image: cached } : { status: 'loading' };
  });

  useEffect(() => {
    const cached = imageCacheRef.current?.get(attachment.id);
    if (cached && retrySeq === 0) {
      setState({ status: 'ready', image: cached });
      return undefined;
    }
    let active = true;
    setState({ status: 'loading' });
    void api.im
      .getAttachmentData(attachment.id)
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
  }, [api, attachment.id, attachment.name, attachment.sizeBytes, imageCacheRef, retrySeq]);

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

export interface ImMessageBubbleProps {
  readonly api: SpacefoldDeskApi;
  readonly message: ImDisplayMessage;
  readonly groupedWithPrev?: boolean;
  readonly highlighted: boolean;
  readonly actionBusy: boolean;
  readonly imageCacheRef: RefObject<Map<string, CachedImImage>>;
  readonly onReply: (message: LocalImMessage) => void;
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
  highlighted,
  actionBusy,
  imageCacheRef,
  onReply,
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
  const tick = resolveDeliveryTick(message);
  const traceSteps = message.card?.traceSteps ?? [];
  const approval = message.card?.approval ?? null;
  const picker = message.card?.picker ?? null;
  const retryKey = message.card?.retryKey ?? null;
  const footerText = message.card?.footerText ?? null;
  const showStop = Boolean(message.card?.showStopButton) || isStreaming;

  const handleCopyCode = useCallback(
    (code: string): void => {
      onCopyText(code, '已复制代码片段');
    },
    [onCopyText],
  );

  const handleReplyClick = useCallback((): void => {
    onReply(message);
  }, [message, onReply]);

  const handleCopyMessageClick = useCallback((): void => {
    onCopyText(message.textMd, '已复制消息内容');
  }, [message.textMd, onCopyText]);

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
            isRunning={isStreaming}
            className="mt-0.5"
          />
        )
      ) : null}

      <div
        className={`relative max-w-[82%] rounded-[18px] border px-3.5 py-2.5 transition-all duration-200 ${
          groupedWithPrev ? '' : isUser ? 'rounded-br-[5px]' : 'rounded-bl-[5px]'
        } ${
          highlighted
            ? 'border-[var(--sf-border-strong)] ring-2 ring-sf-accent/35'
            : isAlert
              ? 'border-sf-amber/30 bg-[var(--sf-amber-soft)]'
              : isUser
                ? 'border-[var(--sf-border-strong)] bg-sf-elevated shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]'
                : 'border-[var(--sf-border)] bg-sf-recessed'
        }`}
      >
        {/* Sender header for Assistant / Alert messages (hidden on grouped continuation bubbles) */}
        {!isUser && (!groupedWithPrev || isStreaming) ? (
          <div className="mb-1 flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              {!groupedWithPrev ? (
                <span className="text-[11px] font-semibold tracking-tight text-sf-text/90">
                  {message.senderName || (isAlert ? '系统告警' : 'Agent')}
                </span>
              ) : null}
              {isStreaming ? (
                <span className="inline-flex items-center gap-1 text-[10.5px] text-sf-emerald">
                  <SpacefoldOrb size={12} tone="emerald" />
                  <span>{message._activeTool ? `执行 ${message._activeTool}…` : '生成中…'}</span>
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
            className="mb-2 flex w-full flex-col items-start rounded-lg border-l-2 border-[var(--sf-border-strong)] bg-sf-surface px-2.5 py-1.5 text-left transition hover:bg-sf-accent-soft"
          >
            <span className="text-[10.5px] font-semibold text-sf-text">
              {message.replyTo.senderName || (message.replyTo.senderRole === 'user' ? '我' : 'Agent')}
            </span>
            <span className="line-clamp-1 text-[11px] text-sf-muted">{message.replyTo.preview}</span>
          </button>
        ) : null}

        {/* Collapsible Thinking & Tool Trace Accordion */}
        {traceSteps.length > 0 ? (
          <div className="mb-2.5 rounded-xl border border-[var(--sf-border-subtle)] bg-sf-surface">
            <button
              type="button"
              aria-expanded={traceExpanded}
              onClick={() => setTraceExpanded((prev) => !prev)}
              className="flex w-full items-center justify-between gap-2 px-2.5 py-1.5 text-[11px] font-medium text-sf-muted transition hover:text-sf-text"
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
        {message.textMd.trim().length > 0 ? (
          <ImMarkdownContent
            text={message.textMd}
            onOpenUrl={onOpenUrl}
            onOpenFileChip={onOpenFileChip}
            onCopyCode={handleCopyCode}
          />
        ) : isStreaming ? (
          <p className="text-xs italic text-sf-muted">正在思考并组织回复…</p>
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
                className="flex items-center justify-between gap-2.5 rounded-xl border border-[var(--sf-border)] bg-sf-surface px-2.5 py-2"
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
          <div className="mt-3 rounded-xl border border-sf-amber/35 bg-sf-surface p-3 space-y-2.5">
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
          <div className="mt-3 rounded-xl border border-[var(--sf-border)] bg-sf-surface p-3 space-y-2.5">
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
                  const effortKey = eff as LocalImEffort;
                  const active = picker.activeEffort === eff;
                  return (
                    <button
                      key={eff}
                      type="button"
                      disabled={actionBusy}
                      onClick={() => onPickerSelectEffort(message, picker.activeBackend, effortKey)}
                      className={`rounded-lg border px-2 py-0.5 text-[10.5px] font-medium transition-colors disabled:opacity-50 ${
                        active
                          ? 'border-[var(--sf-border-strong)] bg-sf-accent text-sf-on-accent'
                          : 'border-[var(--sf-border)] bg-sf-recessed text-sf-muted hover:text-sf-text'
                      }`}
                    >
                      {IM_EFFORT_LABELS[effortKey] ?? eff}
                    </button>
                  );
                })}
              </div>
            ) : null}
          </div>
        ) : null}

        {/* Inline Stop / Retry Controls */}
        {showStop || retryKey ? (
          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            {showStop ? (
              <SpacefoldButton
                variant="danger"
                size="xs"
                disabled={actionBusy}
                onClick={onStopRun}
              >
                ⏹ 停止生成
              </SpacefoldButton>
            ) : null}
            {retryKey ? (
              <SpacefoldButton
                variant="secondary"
                size="xs"
                icon="orbitalSync"
                disabled={actionBusy}
                onClick={() => onRetryAction(message, retryKey)}
              >
                🔄 重试
              </SpacefoldButton>
            ) : null}
          </div>
        ) : null}

        {/* Footer: Compact model/duration/token telemetry + Timestamp + Five-State Delivery Ticks */}
        <div className="mt-1 flex flex-wrap items-center justify-between gap-3 pt-0.5">
          {footerText ? (
            <span className="font-mono text-[10px] text-sf-muted sf-tabular">{footerText}</span>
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
                className={`leading-none ${tick.toneClass}`}
              >
                {tick.symbol}
              </span>
            ) : null}
          </div>
        </div>

        {/* Smooth Floating Hover Actions: Quote-Reply & Copy */}
        <div
          className={`pointer-events-none absolute -top-3 flex items-center gap-0.5 rounded-full border border-[var(--sf-border)] bg-sf-elevated px-1 py-0.5 opacity-0 shadow-sm transition-opacity duration-150 group-hover:pointer-events-auto group-hover:opacity-100 ${
            isUser ? 'left-2' : 'right-2'
          }`}
        >
          <button
            type="button"
            onClick={handleReplyClick}
            title="引用回复"
            className="rounded-full px-2 py-0.5 text-[10px] font-medium text-sf-muted transition-colors hover:bg-sf-accent-soft hover:text-sf-text"
          >
            引用
          </button>
          <button
            type="button"
            onClick={handleCopyMessageClick}
            title="复制全文"
            className="rounded-full px-2 py-0.5 text-[10px] font-medium text-sf-muted transition-colors hover:bg-sf-accent-soft hover:text-sf-text"
          >
            复制
          </button>
        </div>
      </div>
    </article>
  );
});
