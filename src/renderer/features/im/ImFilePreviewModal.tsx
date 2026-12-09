import { memo, useCallback, useEffect, useState, type ReactElement } from 'react';
import type { LocalImFilePreviewResult } from '../../../shared/local-im-types';
import type { SpacefoldDeskApi } from '../../../shared/types';
import {
  EmptyErrorState,
  SpacefoldButton,
  SpacefoldModal,
  type StatusTone,
} from '../../components/ui';
import { getErrorMessage } from '../../lib/bridge';
import type { ImAttachmentImage } from './ImAttachmentGallery';
import { ImMarkdownContent } from './im-markdown';
import { formatFileSize } from './im-ui-utils';

export interface ImFilePreviewTarget {
  readonly fileUrl: string;
  readonly label: string;
}

export interface ImFilePreviewModalProps {
  readonly api: SpacefoldDeskApi;
  readonly target: ImFilePreviewTarget;
  readonly onOpenUrl?: (url: string) => void;
  readonly onOpenFileChip?: (fileUrl: string, label: string) => void;
  readonly onCopyText: (text: string, toastLabel?: string) => void;
  readonly onNotify?: (message: string, tone: StatusTone) => void;
  readonly onClose: () => void;
}

type PreviewState =
  | { readonly status: 'loading' }
  | { readonly status: 'ready'; readonly data: Extract<LocalImFilePreviewResult, { readonly ok: true }> }
  | { readonly status: 'error'; readonly message: string };

function decodeFilePath(fileUrl: string): string {
  const withoutScheme = fileUrl.replace(/^file:\/\//i, '').split('#')[0]?.split('?')[0] ?? '';
  try {
    return decodeURIComponent(withoutScheme);
  } catch {
    return withoutScheme;
  }
}

export const ImFilePreviewModal = memo(function ImFilePreviewModal({
  api,
  target,
  onOpenUrl,
  onOpenFileChip,
  onCopyText,
  onNotify,
  onClose,
}: ImFilePreviewModalProps): ReactElement {
  const filePath = decodeFilePath(target.fileUrl);
  const [state, setState] = useState<PreviewState>({ status: 'loading' });
  const [rawMode, setRawMode] = useState(false);

  useEffect(() => {
    let active = true;
    setState({ status: 'loading' });
    setRawMode(false);
    void api.im
      .readLocalFilePreview(filePath)
      .then((res) => {
        if (!active) return;
        if (res.ok) {
          setState({ status: 'ready', data: res });
        } else {
          setState({ status: 'error', message: res.message });
        }
      })
      .catch((error: unknown) => {
        if (!active) return;
        setState({
          status: 'error',
          message: getErrorMessage(error, '读取本地文件预览失败'),
        });
      });
    return () => {
      active = false;
    };
  }, [api, filePath]);

  const handleReveal = useCallback((): void => {
    void api.im
      .revealLocalFile(filePath)
      .then((res) => {
        if (!res.ok) {
          onNotify?.(res.message || '无法在 Finder 中定位该文件', 'crimson');
        }
      })
      .catch((error: unknown) => {
        onNotify?.(getErrorMessage(error, '无法在 Finder 中定位该文件'), 'crimson');
      });
  }, [api, filePath, onNotify]);

  const isMarkdown =
    state.status === 'ready' &&
    (state.data.language === 'markdown' ||
      state.data.name.toLowerCase().endsWith('.md') ||
      state.data.name.toLowerCase().endsWith('.mdx'));

  const handleCopyCode = useCallback(
    (code: string): void => {
      onCopyText(code, '已复制代码片段');
    },
    [onCopyText],
  );

  return (
    <SpacefoldModal
      title={state.status === 'ready' ? state.data.name : target.label}
      subtitle={filePath}
      maxWidthClass="max-w-3xl"
      onClose={onClose}
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-sf-muted font-mono sf-tabular">
            {state.status === 'ready' ? (
              <>
                <span className="truncate">{state.data.language || 'text'}</span>
                <span>·</span>
                <span className="shrink-0">{formatFileSize(state.data.sizeBytes)}</span>
                {state.data.truncated ? (
                  <span className="shrink-0 rounded bg-[var(--sf-amber-soft)] px-1.5 py-0.5 text-[10px] text-sf-amber">
                    已截断预览
                  </span>
                ) : null}
              </>
            ) : null}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {isMarkdown ? (
              <SpacefoldButton
                variant="ghost"
                size="xs"
                onClick={() => setRawMode((prev) => !prev)}
              >
                {rawMode ? '渲染视图' : '源码视图'}
              </SpacefoldButton>
            ) : null}
            <SpacefoldButton
              variant="ghost"
              size="xs"
              icon="holoCopy"
              onClick={() => onCopyText(filePath, '已复制文件路径')}
            >
              复制路径
            </SpacefoldButton>
            {state.status === 'ready' ? (
              <SpacefoldButton
                variant="ghost"
                size="xs"
                icon="clipboard"
                onClick={() => onCopyText(state.data.content, '已复制文件内容')}
              >
                复制内容
              </SpacefoldButton>
            ) : null}
            <SpacefoldButton
              variant="secondary"
              size="xs"
              icon="externalLink"
              onClick={handleReveal}
            >
              在 Finder 显示
            </SpacefoldButton>
          </div>
        </div>
      }
    >
      {state.status === 'loading' ? (
        <EmptyErrorState
          kind="loading"
          variant="bare"
          size="sm"
          title="正在读取本地文件…"
          description={filePath}
        />
      ) : state.status === 'error' ? (
        <EmptyErrorState
          kind="error"
          variant="bare"
          size="sm"
          title="无法预览该文件"
          description={state.message}
          actions={
            <SpacefoldButton variant="secondary" size="xs" icon="externalLink" onClick={handleReveal}>
              在 Finder 中定位
            </SpacefoldButton>
          }
        />
      ) : isMarkdown && !rawMode ? (
        <div className="rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed p-4">
          <ImMarkdownContent
            text={state.data.content}
            onOpenUrl={onOpenUrl}
            onOpenFileChip={onOpenFileChip}
            onCopyCode={handleCopyCode}
          />
        </div>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed">
          <pre className="p-3.5 font-mono text-[11.5px] leading-relaxed text-sf-text/90">
            {state.data.content.split('\n').map((line, idx) => (
              <div key={idx} className="flex gap-3">
                <span className="w-9 shrink-0 select-none text-right text-sf-muted/55 sf-tabular">
                  {idx + 1}
                </span>
                <span className="min-w-0 flex-1 whitespace-pre">{line || ' '}</span>
              </div>
            ))}
          </pre>
        </div>
      )}
    </SpacefoldModal>
  );
});

export interface ImImageLightboxModalProps {
  readonly image: ImAttachmentImage;
  readonly onClose: () => void;
}

export const ImImageLightboxModal = memo(function ImImageLightboxModal({
  image,
  onClose,
}: ImImageLightboxModalProps): ReactElement {
  const [imgError, setImgError] = useState(false);
  const [retrySeq, setRetrySeq] = useState(0);

  useEffect(() => {
    setImgError(false);
    setRetrySeq(0);
  }, [image.dataUrl]);

  const effectiveSrc =
    retrySeq > 0 && image.dataUrl.startsWith('spacefold-im-media://')
      ? `${image.dataUrl}${image.dataUrl.includes('?') ? '&' : '?'}retry=${retrySeq}`
      : image.dataUrl;

  return (
    <SpacefoldModal
      title={image.name}
      subtitle={formatFileSize(image.sizeBytes)}
      maxWidthClass="max-w-4xl"
      onClose={onClose}
    >
      <div className="flex items-center justify-center rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed p-3">
        {imgError ? (
          <EmptyErrorState
            kind="error"
            variant="bare"
            size="sm"
            title="图片加载失败"
            description="请确认本地 Agent IM 服务已连接后重试"
            actions={
              <SpacefoldButton
                variant="secondary"
                size="xs"
                icon="orbitalSync"
                onClick={() => {
                  setImgError(false);
                  setRetrySeq((n) => n + 1);
                }}
              >
                重试
              </SpacefoldButton>
            }
          />
        ) : (
          <img
            key={retrySeq}
            src={effectiveSrc}
            alt={image.name}
            onError={() => setImgError(true)}
            className="max-h-[68vh] max-w-full rounded-lg object-contain"
          />
        )}
      </div>
    </SpacefoldModal>
  );
});
