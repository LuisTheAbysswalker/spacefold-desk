import { memo, type ReactElement } from 'react';
import type {
  LocalImChannelFeed,
  LocalImChat,
  LocalImManagedChannelId,
} from '../../../../shared/local-im-types';
import { CosmicIcon, SpacefoldButton } from '../../../components/ui';
import { ImAvatar } from '../ImAvatar';
import { ImChatHeaderActions } from '../ImChatHeaderActions';
import type { RunChannelActionFn } from './useChannelFeed';

export interface ImChannelHeaderProps {
  readonly chat: LocalImChat;
  readonly channelId: LocalImManagedChannelId;
  readonly feed: LocalImChannelFeed | null;
  readonly headerSummary: string;
  readonly loading: boolean;
  readonly errorText: string | null;
  readonly busyAction: string | null;
  readonly disconnected: boolean;
  readonly selectedIntelTopicId?: string | null;
  readonly showCreateCron: boolean;
  readonly onToggleShowCreateCron: () => void;
  readonly onRunAction: RunChannelActionFn;
  readonly onRefresh: () => void;
  readonly onDismissError: () => void;
  readonly onToggleMute: () => void;
  readonly onTogglePin: () => void;
}

export const ImChannelHeader = memo(function ImChannelHeader({
  chat,
  channelId,
  feed,
  headerSummary,
  loading,
  errorText,
  busyAction,
  disconnected,
  selectedIntelTopicId = null,
  showCreateCron,
  onToggleShowCreateCron,
  onRunAction,
  onRefresh,
  onDismissError,
  onToggleMute,
  onTogglePin,
}: ImChannelHeaderProps): ReactElement {
  const busy = busyAction !== null;

  return (
    <>
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--sf-border)] bg-[var(--sf-hud-sheet)] px-5 py-3">
        <div className="flex min-w-0 items-center gap-3">
          <ImAvatar chat={chat} size="sm" />
          <div className="min-w-0">
            <div className="flex items-center gap-2 min-w-0">
              <h2 className="truncate text-[14px] font-semibold tracking-tight text-sf-text">
                {chat.title}
              </h2>
              <span className="shrink-0 rounded-md border border-[var(--sf-border)] bg-sf-recessed px-1.5 py-0.5 text-[10px] font-medium text-sf-muted">
                频道视图
              </span>
            </div>
            <p className="truncate text-[11px] text-sf-muted">{headerSummary}</p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {channelId === 'channel:alerts' ? (
            <>
              {feed?.kind === 'alerts' && feed.unackedCount > 0 ? (
                <SpacefoldButton
                  variant="primary"
                  size="xs"
                  icon="checkMark"
                  loading={busyAction === 'ack_all_alerts'}
                  disabled={busy || disconnected}
                  onClick={() => void onRunAction('ack_all_alerts', { type: 'ack_all_alerts' })}
                >
                  全部确认 ({feed.unackedCount})
                </SpacefoldButton>
              ) : null}
              <SpacefoldButton
                variant="secondary"
                size="xs"
                icon="warning"
                loading={busyAction === 'test_alert'}
                disabled={busy || disconnected}
                onClick={() => void onRunAction('test_alert', { type: 'test_alert' })}
              >
                测试告警
              </SpacefoldButton>
            </>
          ) : null}

          {channelId === 'channel:briefing' ? (
            <>
              <SpacefoldButton
                variant="primary"
                size="xs"
                icon="sunNova"
                loading={busyAction === 'generate_briefing'}
                disabled={busy || disconnected}
                onClick={() => void onRunAction('generate_briefing', { type: 'generate_briefing' })}
              >
                生成今日早报
              </SpacefoldButton>
              <SpacefoldButton
                variant="secondary"
                size="xs"
                icon="sparkle"
                loading={busyAction === 'generate_weekly'}
                disabled={busy || disconnected}
                onClick={() => void onRunAction('generate_weekly', { type: 'generate_weekly' })}
              >
                生成周报
              </SpacefoldButton>
            </>
          ) : null}

          {channelId === 'channel:cron' ? (
            <SpacefoldButton
              variant="primary"
              size="xs"
              icon="plus"
              disabled={busy || disconnected}
              onClick={onToggleShowCreateCron}
            >
              {showCreateCron ? '收起表单' : '新建定时任务'}
            </SpacefoldButton>
          ) : null}

          {channelId === 'channel:intel' ? (
            <SpacefoldButton
              variant="primary"
              size="xs"
              icon="orbitalSync"
              loading={busyAction === 'refresh_all_intel'}
              disabled={busy || disconnected}
              onClick={() =>
                void onRunAction('refresh_all_intel', {
                  type: 'refresh_all_intel',
                  ...(selectedIntelTopicId ? { filterTopicId: selectedIntelTopicId } : {}),
                })
              }
            >
              抓取最新情报
            </SpacefoldButton>
          ) : null}

          <SpacefoldButton
            variant="ghost"
            size="xs"
            icon="orbitalSync"
            loading={loading && feed !== null}
            disabled={disconnected}
            aria-label="刷新频道内容"
            title="刷新频道内容"
            onClick={onRefresh}
          />
          <ImChatHeaderActions
            chat={chat}
            entityLabel="频道"
            onToggleMute={onToggleMute}
            onTogglePin={onTogglePin}
          />
        </div>
      </header>

      {/* Inline dismissible error banner when cached feed exists */}
      {errorText && feed ? (
        <div
          role="alert"
          className="flex shrink-0 items-center justify-between gap-3 border-b border-sf-crimson/25 bg-[var(--sf-crimson-soft)] px-5 py-2 text-xs text-sf-crimson"
        >
          <div className="flex min-w-0 items-center gap-2">
            <CosmicIcon glyph="warning" size={14} className="shrink-0" />
            <span className="truncate">{errorText}</span>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <SpacefoldButton
              variant="secondary"
              size="xs"
              icon="orbitalSync"
              disabled={disconnected}
              onClick={onRefresh}
            >
              重试
            </SpacefoldButton>
            <SpacefoldButton
              variant="ghost"
              size="xs"
              icon="closeX"
              aria-label="关闭频道错误提示"
              onClick={onDismissError}
            />
          </div>
        </div>
      ) : null}
    </>
  );
});
