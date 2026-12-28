import { memo, type ReactElement } from 'react';
import { formatSlackSyncHoursLabel, type SlackSyncHours } from '../../../shared/constants';
import type {
  SlackListenerState,
  SlackTodoCounts,
  SlackTodoStatus,
} from '../../../shared/types';
import { CosmicIcon, SpacefoldButton, SpacefoldProgressBar } from '../../components/ui';
import { SlackSyncHoursControl } from './SlackSyncHoursControl';
import { FILTER_TABS } from './slack-ui-utils';

export interface SlackInboxTopBarProps {
  readonly listenerStatus: SlackListenerState['status'];
  readonly localImDisconnected?: boolean;
  readonly startingLocalIm?: boolean;
  readonly onStartLocalIm?: () => void;
  readonly activeFilter: SlackTodoStatus;
  readonly counts: SlackTodoCounts;
  readonly activeSyncHours: SlackSyncHours;
  readonly loading: boolean;
  readonly syncing: boolean;
  readonly restartingListener: boolean;
  readonly sidebarCollapsed?: boolean;
  readonly onToggleSidebar?: () => void;
  readonly onSelectFilter: (filter: SlackTodoStatus) => void;
  readonly onChangeSyncHours: (hours: SlackSyncHours) => void | Promise<void>;
  readonly onSync: () => void;
  readonly onRestartListener: () => void;
  readonly onRunDoctor: () => void;
  readonly onOpenSettings?: () => void;
}

export const SlackInboxTopBar = memo(function SlackInboxTopBar({
  listenerStatus,
  localImDisconnected = false,
  startingLocalIm = false,
  onStartLocalIm,
  activeFilter,
  counts,
  activeSyncHours,
  loading,
  syncing,
  restartingListener,
  sidebarCollapsed = false,
  onToggleSidebar,
  onSelectFilter,
  onChangeSyncHours,
  onSync,
  onRestartListener,
  onRunDoctor,
  onOpenSettings,
}: SlackInboxTopBarProps): ReactElement {
  const activeSyncLabel = formatSlackSyncHoursLabel(activeSyncHours);

  return (
    <div className="relative flex flex-wrap items-center justify-between gap-3 border-b border-[var(--sf-border-subtle)] bg-[var(--sf-topbar)] px-5 py-2.5 backdrop-blur-md">
      <SpacefoldProgressBar
        active={syncing || loading}
        className="absolute inset-x-0 bottom-0 rounded-none"
      />
      <div className="flex flex-1 items-center gap-1.5 overflow-x-auto min-w-0">
        {onToggleSidebar ? (
          <>
            <button
              type="button"
              aria-label={sidebarCollapsed ? '展开待办列表栏' : '折叠待办列表栏'}
              aria-pressed={!sidebarCollapsed}
              title={sidebarCollapsed ? '展开左侧待办列表栏' : '折叠左侧待办列表栏以获得更宽阅读区'}
              onClick={onToggleSidebar}
              className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border transition ${
                !sidebarCollapsed
                  ? 'border-[var(--sf-border)] bg-sf-accent-soft text-sf-text'
                  : 'border-transparent text-sf-muted hover:bg-sf-recessed hover:text-sf-text'
              }`}
            >
              <CosmicIcon glyph="sidebarToggle" size={14} />
            </button>
            <span
              aria-hidden="true"
              className="mx-0.5 h-4 w-px shrink-0 bg-[var(--sf-border-subtle)]"
            />
          </>
        ) : null}
        <div
          role="tablist"
          aria-label="Slack 待办分组"
          className="flex items-center gap-1 overflow-x-auto min-w-0"
        >
        {FILTER_TABS.map((tab) => {
          const active = activeFilter === tab.id;
          const badge = counts[tab.id];
          const emphasizePending = tab.id === 'pending' && badge > 0;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => onSelectFilter(tab.id)}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-all duration-150 shrink-0 ${
                active
                  ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text'
                  : 'border-transparent text-sf-muted hover:bg-sf-recessed hover:text-sf-text'
              }`}
            >
              <span>{tab.label}</span>
              <span
                className={`rounded-full px-1.5 py-0.5 text-[10px] leading-none sf-tabular ${
                  emphasizePending
                    ? 'bg-[var(--sf-amber-soft)] text-sf-amber font-semibold'
                    : active
                      ? 'bg-sf-accent-soft text-sf-text'
                      : 'bg-sf-recessed text-sf-muted'
                }`}
              >
                {badge}
              </span>
            </button>
          );
        })}
        </div>
      </div>

      <div className="flex items-center gap-2 shrink-0">
        {localImDisconnected && onStartLocalIm ? (
          <SpacefoldButton
            variant="primary"
            size="xs"
            icon="pulsarOps"
            loading={startingLocalIm}
            onClick={onStartLocalIm}
          >
            启动 local-im-agent
          </SpacefoldButton>
        ) : listenerStatus === 'paused_external_conflict' || listenerStatus === 'error' ? (
          <SpacefoldButton
            variant="secondary"
            size="xs"
            icon="orbitalSync"
            loading={restartingListener}
            onClick={onRestartListener}
          >
            重启监听
          </SpacefoldButton>
        ) : null}
        {(listenerStatus === 'unconfigured' || listenerStatus === 'error') && onOpenSettings ? (
          <SpacefoldButton
            variant="secondary"
            size="xs"
            icon="stylusEdit"
            onClick={onOpenSettings}
          >
            Slack 设置
          </SpacefoldButton>
        ) : null}
        <SlackSyncHoursControl
          value={activeSyncHours}
          disabled={syncing}
          onChange={onChangeSyncHours}
        />
        <SpacefoldButton
          variant="secondary"
          size="sm"
          icon="orbitalSync"
          loading={syncing}
          title={`补拉最近 ${activeSyncLabel} 消息，并自动跳过你在线程或私信里已回复的消息`}
          onClick={onSync}
        >
          同步 {activeSyncLabel}
        </SpacefoldButton>
        <SpacefoldButton
          variant="secondary"
          size="sm"
          icon="daemonShield"
          onClick={onRunDoctor}
        >
          诊断 Doctor
        </SpacefoldButton>
      </div>
    </div>
  );
});
