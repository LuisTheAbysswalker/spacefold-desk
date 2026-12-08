import { memo, useCallback, useEffect, useState, type ReactElement, type RefObject } from 'react';
import type { SlackFileAttachment, SpacefoldDeskApi } from '../../../shared/types';
import { CosmicIcon } from '../../components/ui';
import { getErrorMessage } from '../../lib/bridge';
import { formatFileSize } from './slack-ui-utils';

export interface CachedFilePreview {
  readonly dataUrl: string;
  readonly mimetype: string;
  readonly name: string;
  readonly size: number;
}

export interface LightboxImageItem {
  readonly dataUrl: string;
  readonly name: string;
  readonly size: number;
}

type ImagePreviewState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly preview: CachedFilePreview }
  | { readonly status: 'error'; readonly message: string };

interface SlackImageThumbnailProps {
  readonly api: SpacefoldDeskApi;
  readonly todoId: number;
  readonly file: SlackFileAttachment;
  readonly previewCacheRef: RefObject<Map<string, CachedFilePreview>>;
  readonly onOpenLightbox: (image: LightboxImageItem) => void;
}

const MAX_RENDERER_PREVIEW_CACHE = 48;

function setBoundedPreviewCache(
  cache: Map<string, CachedFilePreview>,
  key: string,
  value: CachedFilePreview,
): void {
  if (cache.has(key)) {
    cache.delete(key);
  }
  cache.set(key, value);
  while (cache.size > MAX_RENDERER_PREVIEW_CACHE) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) {
      break;
    }
    cache.delete(oldestKey);
  }
}

const SlackImageThumbnail = memo(function SlackImageThumbnail({
  api,
  todoId,
  file,
  previewCacheRef,
  onOpenLightbox,
}: SlackImageThumbnailProps): ReactElement {
  const cacheKey = `${todoId}:${file.id}`;
  const [retrySeq, setRetrySeq] = useState<number>(0);
  const [state, setState] = useState<ImagePreviewState>(() => {
    const cached = previewCacheRef.current?.get(cacheKey);
    return cached ? { status: 'ready', preview: cached } : { status: 'loading' };
  });

  useEffect(() => {
    const cached = previewCacheRef.current?.get(cacheKey);
    if (cached && retrySeq === 0) {
      setState({ status: 'ready', preview: cached });
      return undefined;
    }

    let active = true;
    setState({ status: 'loading' });

    void api
      .fetchSlackFilePreview({ todoId, fileId: file.id })
      .then((res) => {
        if (!active) {
          return;
        }
        if (res.ok && res.dataUrl.startsWith('data:image/')) {
          const entry: CachedFilePreview = {
            dataUrl: res.dataUrl,
            mimetype: res.mimetype,
            name: res.name || file.name,
            size: res.size || file.size,
          };
          if (previewCacheRef.current) {
            setBoundedPreviewCache(previewCacheRef.current, cacheKey, entry);
          }
          setState({ status: 'ready', preview: entry });
        } else {
          setState({
            status: 'error',
            message: res.ok ? '无效的图片预览格式' : res.message,
          });
        }
      })
      .catch((error: unknown) => {
        if (!active) {
          return;
        }
        setState({
          status: 'error',
          message: getErrorMessage(error, '加载图片预览失败'),
        });
      });

    return () => {
      active = false;
    };
  }, [api, cacheKey, file.id, file.name, file.size, previewCacheRef, retrySeq, todoId]);

  const handleRetry = useCallback((): void => {
    previewCacheRef.current?.delete(cacheKey);
    setRetrySeq((prev) => prev + 1);
  }, [cacheKey, previewCacheRef]);

  if (state.status === 'loading') {
    return (
      <div
        aria-label={`正在加载图片 ${file.name}`}
        className="flex h-24 w-36 flex-col items-center justify-center gap-1 rounded-xl border border-[var(--sf-border)] bg-sf-recessed px-2 text-center transition-opacity duration-150"
      >
        <span className="text-[11px] font-medium text-sf-muted">加载预览中…</span>
        <span className="max-w-full truncate text-[10px] text-sf-muted/80">{file.name}</span>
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
          <p className="truncate font-medium text-sf-text">{file.name}</p>
          <p className="truncate text-[10px] text-sf-muted">
            {formatFileSize(file.size)} · 预览失败
          </p>
        </div>
        <button
          type="button"
          onClick={handleRetry}
          className="shrink-0 rounded-md border border-[var(--sf-border)] bg-sf-elevated px-1.5 py-0.5 text-[10px] font-medium text-sf-text transition hover:border-[var(--sf-border-strong)]"
        >
          重试
        </button>
      </div>
    );
  }

  const { preview } = state;
  return (
    <button
      type="button"
      aria-label={`查看大图 ${preview.name}`}
      title={`${preview.name} (${formatFileSize(preview.size)}) · 点击查看大图`}
      onClick={() =>
        onOpenLightbox({
          dataUrl: preview.dataUrl,
          name: preview.name,
          size: preview.size,
        })
      }
      className="group relative overflow-hidden rounded-xl border border-[var(--sf-border)] bg-sf-recessed text-left transition hover:border-[var(--sf-border-strong)]"
    >
      <img
        src={preview.dataUrl}
        alt={preview.name}
        loading="lazy"
        className="block max-h-44 max-w-[260px] object-cover transition-opacity duration-150 group-hover:opacity-90"
      />
      <div className="flex items-center justify-between gap-2 border-t border-[var(--sf-border-subtle)] bg-sf-elevated px-2 py-1 text-[10.5px]">
        <span className="truncate font-medium text-sf-text">{preview.name}</span>
        <span className="shrink-0 text-sf-muted sf-tabular">{formatFileSize(preview.size)}</span>
      </div>
    </button>
  );
});

export interface SlackAttachmentsProps {
  readonly api: SpacefoldDeskApi;
  readonly todoId: number;
  readonly files: readonly SlackFileAttachment[];
  readonly previewCacheRef: RefObject<Map<string, CachedFilePreview>>;
  readonly permalink?: string | null;
  readonly onOpenUrl?: (url: string) => void;
  readonly onOpenLightbox: (image: LightboxImageItem) => void;
}

export const SlackAttachments = memo(function SlackAttachments({
  api,
  todoId,
  files,
  previewCacheRef,
  permalink,
  onOpenUrl,
  onOpenLightbox,
}: SlackAttachmentsProps): ReactElement | null {
  if (files.length === 0) {
    return null;
  }

  const imageFiles = files.filter((file) => file.isImage);
  const nonImageFiles = files.filter((file) => !file.isImage);

  return (
    <div className="mt-2.5 space-y-2" aria-label="消息附件">
      {imageFiles.length > 0 ? (
        <div className="flex flex-wrap items-start gap-2">
          {imageFiles.map((file) => (
            <SlackImageThumbnail
              key={file.id}
              api={api}
              todoId={todoId}
              file={file}
              previewCacheRef={previewCacheRef}
              onOpenLightbox={onOpenLightbox}
            />
          ))}
        </div>
      ) : null}

      {nonImageFiles.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {nonImageFiles.map((file) => {
            const canOpenOriginal = Boolean(permalink && onOpenUrl);
            if (canOpenOriginal && permalink && onOpenUrl) {
              return (
                <button
                  key={file.id}
                  type="button"
                  aria-label={`打开附件 ${file.name}`}
                  title={`${file.name} · ${file.mimetype} · ${formatFileSize(file.size)} · 点击在 Slack 打开原链接`}
                  onClick={() => onOpenUrl(permalink)}
                  className="group inline-flex max-w-[260px] items-center gap-1.5 rounded-lg border border-[var(--sf-border)] bg-sf-recessed px-2.5 py-1 text-left text-[11px] text-sf-text transition hover:border-[var(--sf-border-strong)] hover:bg-sf-accent-soft"
                >
                  <CosmicIcon glyph="stellarVault" size={12} className="shrink-0 text-sf-muted" />
                  <span className="truncate font-medium">{file.name}</span>
                  <span className="shrink-0 text-[10px] text-sf-muted sf-tabular">
                    {formatFileSize(file.size)}
                  </span>
                  <CosmicIcon
                    glyph="externalLink"
                    size={11}
                    className="shrink-0 text-sf-muted transition group-hover:text-sf-text"
                  />
                </button>
              );
            }
            return (
              <span
                key={file.id}
                title={`${file.name} · ${file.mimetype} · ${formatFileSize(file.size)}`}
                className="inline-flex max-w-[260px] items-center gap-1.5 rounded-lg border border-[var(--sf-border)] bg-sf-recessed px-2.5 py-1 text-[11px] text-sf-text"
              >
                <CosmicIcon glyph="stellarVault" size={12} className="shrink-0 text-sf-muted" />
                <span className="truncate font-medium">{file.name}</span>
                <span className="shrink-0 text-[10px] text-sf-muted sf-tabular">
                  {formatFileSize(file.size)}
                </span>
              </span>
            );
          })}
        </div>
      ) : null}
    </div>
  );
});
