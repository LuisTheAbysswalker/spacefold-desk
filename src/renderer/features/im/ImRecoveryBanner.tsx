import { memo, type ReactElement } from 'react';
import type { LocalImStatus } from '../../../shared/local-im-types';
import { CosmicIcon, SpacefoldButton } from '../../components/ui';

export interface ImRecoveryBannerProps {
  readonly isDisconnected: boolean;
  readonly status: LocalImStatus | null;
  readonly errorBanner: string | null;
  readonly reconnecting: boolean;
  readonly onReconnect: () => void | Promise<void>;
  readonly onOpenSettings?: () => void;
  readonly onRetryHydrate: () => void;
  readonly onDismissError: () => void;
}

export const ImRecoveryBanner = memo(function ImRecoveryBanner({
  isDisconnected,
  status,
  errorBanner,
  reconnecting,
  onReconnect,
  onOpenSettings,
  onRetryHydrate,
  onDismissError,
}: ImRecoveryBannerProps): ReactElement {
  return (
    <div
      role="alert"
      className="flex shrink-0 items-center justify-between gap-3 border-b border-sf-amber/25 bg-[var(--sf-amber-soft)] px-4 py-2 text-xs text-sf-amber"
    >
      <div className="flex min-w-0 items-center gap-2">
        <CosmicIcon glyph="warning" size={14} className="shrink-0" />
        <span className="truncate">
          {isDisconnected
            ? `与本地 Agent IM 引擎断开连接（${status?.error || status?.url || '127.0.0.1'}）`
            : errorBanner}
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {isDisconnected ? (
          <SpacefoldButton
            variant="secondary"
            size="xs"
            icon="orbitalSync"
            loading={reconnecting}
            onClick={() => void onReconnect()}
          >
            立即重连
          </SpacefoldButton>
        ) : null}
        {onOpenSettings && isDisconnected ? (
          <SpacefoldButton variant="ghost" size="xs" onClick={onOpenSettings}>
            前往设置配置
          </SpacefoldButton>
        ) : null}
        {errorBanner && !isDisconnected ? (
          <>
            <SpacefoldButton
              variant="secondary"
              size="xs"
              icon="orbitalSync"
              onClick={onRetryHydrate}
            >
              重新加载
            </SpacefoldButton>
            <SpacefoldButton
              variant="ghost"
              size="xs"
              icon="closeX"
              aria-label="关闭错误提示"
              onClick={onDismissError}
            />
          </>
        ) : null}
      </div>
    </div>
  );
});
