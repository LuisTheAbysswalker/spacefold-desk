import {
  memo,
  useEffect,
  useMemo,
  useState,
  type ReactElement,
  type RefObject,
} from 'react';
import type {
  LocalImAttachment,
  LocalImAttachmentDataResult,
} from '../../../shared/local-im-types';
import type { SpacefoldDeskApi } from '../../../shared/types';
import { CosmicIcon, SpacefoldOrb } from '../../components/ui';
import { getErrorMessage } from '../../lib/bridge';
import { formatFileSize } from './im-ui-utils';

export interface ImAttachmentImage {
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
  cache: Map<string, ImAttachmentImage>,
  key: string,
): ImAttachmentImage | undefined {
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
  cache: Map<string, ImAttachmentImage>,
  key: string,
  val: ImAttachmentImage,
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
  Map<string, ImAttachmentImage>,
  Map<string, Promise<LocalImAttachmentDataResult>>
>();
const fallbackInFlightImageFetches = new Map<string, Promise<LocalImAttachmentDataResult>>();

function getInFlightMap(
  cache: Map<string, ImAttachmentImage> | null | undefined,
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
  cache: Map<string, ImAttachmentImage> | null | undefined,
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
  readonly imageCacheRef: RefObject<Map<string, ImAttachmentImage>>;
  readonly onOpenLightbox: (image: ImAttachmentImage) => void;
}

type ThumbState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly image: ImAttachmentImage }
  | { readonly status: 'error'; readonly message: string };

const ImAttachmentImageThumb = memo(function ImAttachmentImageThumb({
  api,
  attachment,
  imageCacheRef,
  onOpenLightbox,
}: AttachmentImageThumbProps): ReactElement {
  const [retrySeq, setRetrySeq] = useState(0);
  const [protocolError, setProtocolError] = useState(false);
  const [protocolLoaded, setProtocolLoaded] = useState(false);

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
    setProtocolLoaded(false);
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
          const entry: ImAttachmentImage = {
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

    const effectiveThumbUrl =
      retrySeq > 0 ? `${protocolThumbUrl}&retry=${retrySeq}` : protocolThumbUrl;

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
        className={`group relative overflow-hidden rounded-xl border border-[var(--sf-border)] bg-sf-recessed transition hover:border-[var(--sf-border-strong)] ${
          protocolLoaded ? '' : 'min-h-24 min-w-36'
        }`}
      >
        {!protocolLoaded ? (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-1 bg-sf-recessed px-2 text-center"
          >
            <SpacefoldOrb size={16} />
            <span className="max-w-full truncate text-[10px] text-sf-muted">
              {attachment.name}
            </span>
          </div>
        ) : null}
        <img
          key={retrySeq}
          src={effectiveThumbUrl}
          alt={attachment.name}
          loading="lazy"
          decoding="async"
          onLoad={() => setProtocolLoaded(true)}
          onError={() => setProtocolError(true)}
          className={`max-h-52 max-w-[280px] object-cover transition-transform duration-150 group-hover:scale-[1.01] ${
            protocolLoaded ? 'opacity-100' : 'opacity-0'
          }`}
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

export interface ImAttachmentGalleryProps {
  readonly api: SpacefoldDeskApi;
  readonly imageAttachments: readonly LocalImAttachment[];
  readonly fileAttachments: readonly LocalImAttachment[];
  readonly imageCacheRef: RefObject<Map<string, ImAttachmentImage>>;
  readonly onOpenLightbox: (image: ImAttachmentImage) => void;
}

export const ImAttachmentGallery = memo(function ImAttachmentGallery({
  api,
  imageAttachments,
  fileAttachments,
  imageCacheRef,
  onOpenLightbox,
}: ImAttachmentGalleryProps): ReactElement | null {
  if (imageAttachments.length === 0 && fileAttachments.length === 0) {
    return null;
  }

  return (
    <>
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
    </>
  );
});
