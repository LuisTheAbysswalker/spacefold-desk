import { memo, type ReactElement } from 'react';
import type {
  SlackListenerState,
  SlackTodoCounts,
  SlackTodoStatus,
} from '../../../shared/types';
import {
  CosmicIcon,
  EmptyErrorState,
  SpacefoldButton,
  StatusPill,
} from '../../components/ui';
import { FILTER_TABS, type ListSliceState } from './slack-ui-utils';

const EMPTY_TITLE_BY_TAB: Record<SlackTodoStatus, string> = {
  pending: '所有提醒均已清零',
  snoozed: '暂无延后中的待办',
  replied: '暂无已回复记录',
  done: '暂无已完成待办',
  ignored: '暂无已忽略记录',
};

const MINIMAL_REQUIRED_USER_SCOPES: readonly string[] = [
  'channels:history',
  'groups:history',
  'im:history',
  'chat:write',
];

const RECOMMENDED_EXTRA_SCOPES: readonly string[] = [
  'users:read',
  'usergroups:read',
  'reactions:write',
  'emoji:read',
];

export interface SlackEmptyPaneProps {
  readonly listState: ListSliceState;
  readonly rawItemsCount: number;
  readonly hasActiveSearchFilter?: boolean;
  readonly activeFilter: SlackTodoStatus;
  readonly listenerState: SlackListenerState;
  readonly localImDisconnected?: boolean;
  readonly startingLocalIm?: boolean;
  readonly onStartLocalIm?: () => void;
  readonly counts: SlackTodoCounts;
  readonly syncing: boolean;
  readonly restartingListener: boolean;
  readonly activeSyncLabel: string;
  readonly onSync: () => void;
  readonly onRestartListener: () => void;
  readonly onSelectFilter: (filter: SlackTodoStatus) => void;
  readonly onResetSearchFilter?: () => void;
  readonly onRunDoctor: () => void;
  readonly onOpenSettings?: () => void;
}

export const SlackEmptyPane = memo(function SlackEmptyPane({
  listState,
  rawItemsCount,
  hasActiveSearchFilter = false,
  activeFilter,
  listenerState,
  localImDisconnected = false,
  startingLocalIm = false,
  onStartLocalIm,
  counts,
  syncing,
  restartingListener,
  activeSyncLabel,
  onSync,
  onRestartListener,
  onSelectFilter,
  onResetSearchFilter,
  onRunDoctor,
  onOpenSettings,
}: SlackEmptyPaneProps): ReactElement {
  const isLocalImOffline =
    localImDisconnected ||
    (listenerState.status === 'error' && listenerState.message.includes('local-im-agent'));
  const isInboxZero = activeFilter === 'pending';
  const emptyDescByTab: Record<SlackTodoStatus, string> = {
    pending:
      listenerState.status === 'connected'
        ? '当前没有未处理的 Slack @提醒或私信，实时监听保持在线。'
        : '当前没有未处理的 Slack @提醒或私信。',
    snoozed: '延后处理的提醒会在到期时自动回到「待处理」。',
    replied: '通过本工作区回复的 Slack 消息会自动归档在这里。',
    done: '手动标完成或表情回应完成的消息会归档在这里。',
    ignored: '已忽略的低优先级提醒会保留在这里，随时可恢复。',
  };
  const quickJumpTabs = FILTER_TABS.filter(
    (tab) => tab.id !== activeFilter && counts[tab.id] > 0,
  ).slice(0, 3);

  const renderListenerGuidePane = (): ReactElement | null => {
    if (isLocalImOffline) {
      return (
        <div className="flex flex-1 min-h-0 items-center justify-center overflow-y-auto px-8 py-8">
          <EmptyErrorState
            kind="action"
            variant="bare"
            glyph="slackInbox"
            title="local-im-agent 未连接"
            description="Slack 收件箱与 Socket Mode 实时监听已统一由 local-im-agent 托管。启动 local-im-agent 后将自动恢复待办同步、实时提醒与 AI 写作助手。"
            actions={
              <div className="flex flex-wrap items-center justify-center gap-2">
                {onStartLocalIm ? (
                  <SpacefoldButton
                    variant="primary"
                    size="sm"
                    icon="pulsarOps"
                    loading={startingLocalIm}
                    onClick={onStartLocalIm}
                  >
                    启动 local-im-agent
                  </SpacefoldButton>
                ) : null}
                {onOpenSettings ? (
                  <SpacefoldButton
                    variant="secondary"
                    size="sm"
                    icon="stylusEdit"
                    onClick={onOpenSettings}
                  >
                    打开 Slack 设置
                  </SpacefoldButton>
                ) : null}
              </div>
            }
          />
        </div>
      );
    }

    if (listenerState.status === 'unconfigured') {
      return (
        <div className="flex flex-1 min-h-0 flex-col overflow-hidden">
          <header className="flex shrink-0 flex-wrap items-center justify-between gap-4 border-b border-[var(--sf-border-subtle)] px-6 py-4">
            <div className="flex min-w-0 items-center gap-3">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-sf-amber/25 bg-[var(--sf-amber-soft)] text-sf-amber">
                <CosmicIcon glyph="slackInbox" size={17} />
              </div>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-[15px] font-semibold tracking-tight text-sf-text">
                    尚未配置 Slack 收件箱
                  </h3>
                  <StatusPill tone="amber" indicator="dot">
                    待配置
                  </StatusPill>
                </div>
                <p className="mt-0.5 text-xs leading-relaxed text-sf-muted whitespace-pre-wrap break-words">
                  {listenerState.message ||
                    '请在 local-im-agent (.env) 中配置 Slack 凭据，即可实时接收 @提及与私信待办，并在工作区直接回复。'}
                </p>
              </div>
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-2">
              {onOpenSettings ? (
                <SpacefoldButton
                  variant="primary"
                  size="sm"
                  icon="stylusEdit"
                  onClick={onOpenSettings}
                >
                  打开 Slack 设置
                </SpacefoldButton>
              ) : null}
              <SpacefoldButton
                variant="secondary"
                size="sm"
                icon="daemonShield"
                onClick={onRunDoctor}
              >
                诊断 Doctor
              </SpacefoldButton>
            </div>
          </header>

          <div className="flex-1 overflow-y-auto px-6 py-6 space-y-4 text-left">
            <div className="rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed px-4 py-3">
              <p className="text-[11px] font-medium text-sf-muted">托管凭据配置位置</p>
              <code className="mt-1 block break-all font-mono text-xs text-sf-text">
                local-im-agent (.env)
              </code>
            </div>

            <div className="rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed px-4 py-3">
              <p className="text-[11px] font-medium text-sf-muted">最小 .env 变量模板</p>
              <pre className="mt-1.5 overflow-x-auto font-mono text-[11.5px] leading-relaxed text-sf-text">
                {`SLACK_USER_TOKEN=xoxp-...\nSLACK_APP_TOKEN=xapp-...`}
              </pre>
            </div>

            <div className="rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed px-4 py-3 space-y-2">
              <p className="text-[11px] font-medium text-sf-muted">
                最小 OAuth Scopes（App-Level 需启用 Socket Mode ·{' '}
                <code className="font-mono text-sf-text">connections:write</code>）
              </p>
              <div className="flex flex-wrap gap-1.5">
                {MINIMAL_REQUIRED_USER_SCOPES.map((scope) => (
                  <span
                    key={scope}
                    className="rounded-md border border-[var(--sf-border)] bg-sf-elevated px-2 py-0.5 font-mono text-[11px] text-sf-text"
                  >
                    {scope}
                  </span>
                ))}
              </div>
              <p className="text-[11px] text-sf-muted">
                推荐补充：{RECOMMENDED_EXTRA_SCOPES.join('、')}
              </p>
            </div>
          </div>
        </div>
      );
    }

    if (
      listenerState.status === 'paused_external_conflict' ||
      listenerState.status === 'error'
    ) {
      const isConflict = listenerState.status === 'paused_external_conflict';
      return (
        <div className="flex flex-1 min-h-0 flex-col overflow-hidden">
          <header className="flex shrink-0 flex-wrap items-center justify-between gap-4 border-b border-[var(--sf-border-subtle)] px-6 py-4">
            <div className="flex min-w-0 flex-1 items-center gap-3">
              <div
                className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border ${
                  isConflict
                    ? 'border-sf-amber/25 bg-[var(--sf-amber-soft)] text-sf-amber'
                    : 'border-sf-crimson/25 bg-[var(--sf-crimson-soft)] text-sf-crimson'
                }`}
              >
                <CosmicIcon glyph="warning" size={17} />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h3 className="text-[15px] font-semibold tracking-tight text-sf-text">
                    {isConflict ? '检测到外部 Slack 监听进程冲突' : 'Slack 实时监听连接异常'}
                  </h3>
                  <StatusPill tone={isConflict ? 'amber' : 'crimson'} indicator="dot">
                    {isConflict ? '已暂停监听' : '连接异常'}
                  </StatusPill>
                </div>
                <p className="mt-0.5 text-xs leading-relaxed text-sf-muted">
                  {isConflict
                    ? '同一 Socket Mode 通道被外部监听进程占用，当前不会自动拉取新提醒。请先停止外部进程，再点击右侧按钮重连。'
                    : 'local-im-agent 未能连接到 Slack，请检查网络与 local-im-agent (.env) 凭据，或运行 Doctor 自检定位原因。'}
                </p>
              </div>
            </div>

            <div className="flex shrink-0 flex-wrap items-center gap-2">
              <SpacefoldButton
                variant="primary"
                size="sm"
                icon="orbitalSync"
                loading={restartingListener}
                onClick={onRestartListener}
              >
                重连监听
              </SpacefoldButton>
              <SpacefoldButton
                variant="secondary"
                size="sm"
                icon="daemonShield"
                onClick={onRunDoctor}
              >
                诊断 Doctor
              </SpacefoldButton>
              {!isConflict && onOpenSettings ? (
                <SpacefoldButton
                  variant="ghost"
                  size="sm"
                  icon="stylusEdit"
                  onClick={onOpenSettings}
                >
                  打开 Slack 设置
                </SpacefoldButton>
              ) : null}
            </div>
          </header>

          <div className="flex-1 overflow-y-auto px-6 py-6 text-left">
            <div
              role="alert"
              className={`rounded-xl border px-4 py-3 text-xs leading-relaxed whitespace-pre-wrap break-words ${
                isConflict
                  ? 'border-sf-amber/25 bg-[var(--sf-amber-soft)] text-sf-text'
                  : 'border-sf-crimson/25 bg-[var(--sf-crimson-soft)] text-sf-crimson'
              }`}
            >
              {listenerState.message}
            </div>
          </div>
        </div>
      );
    }

    return null;
  };

  const listenerGuidePane = rawItemsCount === 0 ? renderListenerGuidePane() : null;

  if (rawItemsCount === 0 && isLocalImOffline && listenerGuidePane) {
    return listenerGuidePane;
  }

  if (listState.status !== 'loading' && listState.status !== 'error' && listenerGuidePane) {
    return listenerGuidePane;
  }

  return (
    <div className="flex flex-1 items-center justify-center overflow-y-auto px-8 py-8">
      {listState.status === 'loading' ? (
        <EmptyErrorState
          kind="loading"
          variant="bare"
          title="正在同步收件箱…"
          description="读取本地 Slack 待办记录与实时状态。"
        />
      ) : listState.status === 'error' ? (
        <EmptyErrorState
          kind="error"
          variant="bare"
          title="收件箱暂时无法连接"
          description="请检查左侧报错提示或运行 Doctor 自检定位配置问题。"
          actions={
            <SpacefoldButton
              variant="secondary"
              size="sm"
              icon="daemonShield"
              onClick={onRunDoctor}
            >
              运行诊断 Doctor
            </SpacefoldButton>
          }
        />
      ) : rawItemsCount === 0 ? (
        <EmptyErrorState
          kind={isInboxZero ? 'clear' : 'empty'}
          variant="bare"
          glyph={isInboxZero ? 'checkMark' : 'slackInbox'}
          title={EMPTY_TITLE_BY_TAB[activeFilter]}
          description={emptyDescByTab[activeFilter]}
          actions={
            <div className="flex flex-col items-center gap-3">
              {isInboxZero ? (
                <SpacefoldButton
                  variant="secondary"
                  size="sm"
                  icon="orbitalSync"
                  loading={syncing}
                  onClick={onSync}
                >
                  拉取近 {activeSyncLabel} 消息
                </SpacefoldButton>
              ) : null}
              {quickJumpTabs.length > 0 ? (
                <div className="flex flex-wrap items-center justify-center gap-1.5">
                  {quickJumpTabs.map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => onSelectFilter(tab.id)}
                      className="inline-flex items-center gap-1.5 rounded-full border border-[var(--sf-border)] bg-sf-recessed px-3 py-1 text-[11px] font-medium text-sf-muted transition hover:border-[var(--sf-border-strong)] hover:text-sf-text"
                    >
                      <span>查看{tab.label}</span>
                      <span className="sf-tabular text-[10.5px] opacity-80">
                        {counts[tab.id]}
                      </span>
                    </button>
                  ))}
                </div>
              ) : null}
            </div>
          }
        />
      ) : hasActiveSearchFilter && rawItemsCount > 0 ? (
        <EmptyErrorState
          kind="empty"
          variant="bare"
          glyph="search"
          title="没有匹配的 Slack 待办"
          description="当前搜索关键词或来源筛选下暂无命中记录。"
          actions={
            onResetSearchFilter ? (
              <SpacefoldButton
                variant="secondary"
                size="sm"
                icon="closeX"
                onClick={onResetSearchFilter}
              >
                清空筛选
              </SpacefoldButton>
            ) : null
          }
        />
      ) : (
        <EmptyErrorState
          kind="empty"
          variant="bare"
          glyph="slackInbox"
          title="选择左侧待办开始处理"
          description="右侧将展示原始消息、上下文时间线与回复输入框。"
        />
      )}
    </div>
  );
});
