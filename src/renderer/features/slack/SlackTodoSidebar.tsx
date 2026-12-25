import { memo, useEffect, useRef, type ReactElement, type RefObject } from 'react';
import type {
  LocalImManagedSlackChannel,
  SlackListenerState,
  SlackTodoItem,
  SlackTodoStatus,
} from '../../../shared/types';
import {
  CosmicIcon,
  EmptyErrorState,
  SpacefoldButton,
  SpacefoldOrb,
  StatusPill,
} from '../../components/ui';
import { formatRelativeTime, formatSnoozeUntil } from '../../lib/bridge';
import { assertNever } from '../../lib/exhaustive';
import { SlackAvatar } from './SlackAvatar';
import { formatSlackPlainPreview } from './slack-mrkdwn';
import {
  SOURCE_FILTER_OPTIONS,
  formatChannelDisplayName,
  isDirectMessage,
  type ListSliceState,
  type SlackSourceFilter,
  type TodoChannelGroup,
} from './slack-ui-utils';

export interface SlackTodoSidebarProps {
  readonly listenerState: SlackListenerState;
  readonly activeFilter: SlackTodoStatus;
  readonly activeEnvDisplayPath: string;
  readonly listState: ListSliceState;
  readonly rawItems: readonly SlackTodoItem[];
  readonly filteredItems: readonly SlackTodoItem[];
  readonly channelGroups: readonly TodoChannelGroup[];
  readonly flatSortedItems: readonly SlackTodoItem[];
  readonly groupByChannel: boolean;
  readonly collapsedGroupKeys: ReadonlySet<string>;
  readonly effectiveSelectedId: number | null;
  readonly searchQuery: string;
  readonly sourceFilter: SlackSourceFilter;
  readonly hasActiveSearchFilter: boolean;
  readonly searchInputRef?: RefObject<HTMLInputElement | null>;
  readonly batchUpdating?: boolean;
  readonly embedded?: boolean;
  readonly managedChannelMap?: ReadonlyMap<string, LocalImManagedSlackChannel>;
  readonly onChangeSearchQuery: (query: string) => void;
  readonly onChangeSourceFilter: (filter: SlackSourceFilter) => void;
  readonly onResetSearchFilter: () => void;
  readonly onSetGroupByChannel: (enabled: boolean) => void;
  readonly onToggleChannelGroup: (groupKey: string) => void;
  readonly onRequestBatchGroupAction?: (
    group: TodoChannelGroup,
    targetStatus: 'done' | 'ignored',
  ) => void;
  readonly onSelectTodo: (todoId: number) => void;
  readonly onRetryLoad: () => void;
  readonly onRunDoctor: () => void;
}

function renderSidebarProfile(state: SlackListenerState): ReactElement {
  switch (state.status) {
    case 'connected': {
      const displayName = state.userLabel.trim() || 'Slack 用户';
      const orgName = state.team.trim() || 'Slack Workspace';
      return (
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="relative shrink-0">
            <SlackAvatar
              name={displayName}
              avatarUrl={state.avatarUrl}
              sizeClass="h-9 w-9 text-xs"
              radiusClass="rounded-xl"
            />
            <span
              aria-hidden="true"
              className="absolute -bottom-0.5 -right-0.5 flex h-3 w-3 items-center justify-center rounded-full bg-sf-bg"
            >
              <span className="absolute inline-flex h-2 w-2 animate-ping motion-reduce:animate-none rounded-full bg-sf-emerald opacity-60" />
              <span className="relative inline-flex h-2 w-2 rounded-full bg-sf-emerald" />
            </span>
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="truncate text-xs font-semibold text-sf-text">{displayName}</span>
              <span className="shrink-0 rounded-full bg-[var(--sf-emerald-soft)] px-1.5 py-0.5 text-[10px] font-medium leading-none text-sf-emerald">
                在线
              </span>
            </div>
            <p className="mt-0.5 truncate text-[11px] text-sf-muted" title={orgName}>
              {orgName}
            </p>
          </div>
        </div>
      );
    }

    case 'connecting':
      return (
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-sf-amber/20 bg-[var(--sf-amber-soft)]">
            <SpacefoldOrb size={18} tone="amber" />
          </div>
          <div className="min-w-0 flex-1">
            <p className="truncate text-xs font-semibold text-sf-text">正在连接 Slack</p>
            <p className="mt-0.5 truncate text-[11px] text-sf-amber">
              Socket Mode 握手中{state.attempt > 0 ? ` · 第 ${state.attempt} 次重试` : '…'}
            </p>
          </div>
        </div>
      );

    case 'paused_external_conflict':
      return (
        <div className="flex items-center gap-2.5 min-w-0" title={state.message}>
          <div className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-sf-amber/25 bg-[var(--sf-amber-soft)] text-sf-amber">
            <CosmicIcon glyph="warning" size={16} />
          </div>
          <div className="min-w-0 flex-1">
            <p className="truncate text-xs font-semibold text-sf-amber">外部监听冲突</p>
            <p className="mt-0.5 truncate text-[11px] text-sf-muted">{state.message}</p>
          </div>
        </div>
      );

    case 'unconfigured':
      return (
        <div className="flex items-center gap-2.5 min-w-0" title={state.message}>
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[var(--sf-border)] bg-sf-recessed text-sf-muted">
            <CosmicIcon glyph="slackInbox" size={16} />
          </div>
          <div className="min-w-0 flex-1">
            <p className="truncate text-xs font-semibold text-sf-text">未配置 Slack</p>
            <p className="mt-0.5 truncate text-[11px] text-sf-muted">{state.message}</p>
          </div>
        </div>
      );

    case 'error':
      return (
        <div className="flex items-center gap-2.5 min-w-0" title={state.message}>
          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-sf-crimson/25 bg-[var(--sf-crimson-soft)] text-sf-crimson">
            <CosmicIcon glyph="warning" size={16} />
          </div>
          <div className="min-w-0 flex-1">
            <p className="truncate text-xs font-semibold text-sf-crimson">连接异常</p>
            <p className="mt-0.5 truncate text-[11px] text-sf-muted">{state.message}</p>
          </div>
        </div>
      );

    default:
      return assertNever(state, 'Unhandled SlackListenerState');
  }
}

export const SlackTodoSidebar = memo(function SlackTodoSidebar({
  listenerState,
  activeFilter,
  activeEnvDisplayPath,
  listState,
  rawItems,
  filteredItems,
  channelGroups,
  flatSortedItems,
  groupByChannel,
  collapsedGroupKeys,
  effectiveSelectedId,
  searchQuery,
  sourceFilter,
  hasActiveSearchFilter,
  searchInputRef,
  batchUpdating = false,
  embedded = false,
  managedChannelMap,
  onChangeSearchQuery,
  onChangeSourceFilter,
  onResetSearchFilter,
  onSetGroupByChannel,
  onToggleChannelGroup,
  onRequestBatchGroupAction,
  onSelectTodo,
  onRetryLoad,
  onRunDoctor,
}: SlackTodoSidebarProps): ReactElement {
  const listContainerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (effectiveSelectedId === null) {
      return;
    }
    const el = listContainerRef.current?.querySelector<HTMLElement>(
      `[data-slack-todo-id="${effectiveSelectedId}"]`,
    );
    if (el && typeof el.scrollIntoView === 'function') {
      el.scrollIntoView({ block: 'nearest' });
    }
  }, [effectiveSelectedId]);

  const renderTodoRow = (item: SlackTodoItem, showChannelSubline: boolean): ReactElement => {
    const selected = effectiveSelectedId === item.id;
    const dm = isDirectMessage(item);
    const managed = managedChannelMap?.get(item.channelId);
    return (
      <button
        key={item.id}
        type="button"
        role="option"
        aria-selected={selected}
        data-slack-todo-id={item.id}
        onClick={() => onSelectTodo(item.id)}
        className={`w-full rounded-xl border p-3 text-left transition-all duration-150 ${
          selected
            ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]'
            : 'border-transparent bg-sf-recessed hover:border-[var(--sf-border)] hover:bg-sf-accent-soft'
        }`}
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2 min-w-0">
            <SlackAvatar
              name={item.senderName}
              avatarUrl={item.senderAvatarUrl}
              sizeClass="h-6 w-6 text-[10px]"
              radiusClass="rounded-md"
            />
            <span className="truncate text-xs font-semibold text-sf-text">{item.senderName}</span>
            <StatusPill tone={dm ? 'emerald' : 'amber'} indicator="none">
              {dm ? '私信' : '@你'}
            </StatusPill>
            {managed ? (
              <span
                title={`自动化托管 · ${managed.sourceName || managed.reason}`}
                className="shrink-0 rounded-full border border-[var(--sf-border)] bg-sf-elevated px-1.5 py-0.5 text-[9.5px] font-medium leading-none text-sf-muted"
              >
                托管
              </span>
            ) : null}
          </div>
          <span className="shrink-0 text-[11px] text-sf-muted sf-tabular">
            {formatRelativeTime(item.messageCreatedAt)}
          </span>
        </div>

        {showChannelSubline || item.hasFiles || item.isDeleted ? (
          <div className="mt-1 flex items-center gap-1.5 text-[11px] text-sf-muted">
            {showChannelSubline ? (
              <span className="truncate">
                {dm ? 'Direct Message' : formatChannelDisplayName(item.channelName)}
              </span>
            ) : null}
            {item.hasFiles ? (
              <span className="shrink-0 rounded bg-sf-recessed px-1.5 py-0.5 text-[10px]">
                含附件
              </span>
            ) : null}
            {item.isDeleted ? (
              <span className="shrink-0 rounded bg-[var(--sf-amber-soft)] px-1.5 py-0.5 text-[10px] text-sf-amber">
                已撤回
              </span>
            ) : null}
          </div>
        ) : null}

        <p className="mt-1.5 line-clamp-2 text-xs leading-relaxed text-sf-text/90">
          {formatSlackPlainPreview(item.displayText)}
        </p>

        {item.status === 'snoozed' ? (
          <p className="mt-1.5 text-[11px] text-sf-amber sf-tabular">
            {formatSnoozeUntil(item.snoozedUntil)}
          </p>
        ) : null}
      </button>
    );
  };

  const renderLeftList = (): ReactElement => {
    switch (listState.status) {
      case 'loading':
        return (
          <div className="flex h-full min-h-[240px] items-center justify-center">
            <EmptyErrorState
              kind="loading"
              variant="bare"
              size="sm"
              title="正在加载待办列表…"
              description="读取本地 SQLite 收件箱"
            />
          </div>
        );

      case 'error':
        return (
          <div className="flex h-full min-h-[240px] items-center justify-center">
            <EmptyErrorState
              kind="error"
              variant="bare"
              size="sm"
              title="无法加载 Slack 待办"
              description={
                listState.missingSidecar
                  ? `${listState.message}\n请检查 ${activeEnvDisplayPath} 或前往系统设置修改路径。`
                  : listState.message
              }
              actions={
                <>
                  <SpacefoldButton
                    variant="primary"
                    size="xs"
                    icon="orbitalSync"
                    onClick={onRetryLoad}
                  >
                    重试
                  </SpacefoldButton>
                  <SpacefoldButton
                    variant="secondary"
                    size="xs"
                    icon="daemonShield"
                    onClick={onRunDoctor}
                  >
                    诊断 Doctor
                  </SpacefoldButton>
                </>
              }
            />
          </div>
        );

      case 'ready': {
        if (rawItems.length === 0) {
          const isListenerBlocked =
            listenerState.status === 'unconfigured' ||
            listenerState.status === 'paused_external_conflict' ||
            listenerState.status === 'error';
          return (
            <div className="flex h-full min-h-[220px] flex-col items-center justify-center px-5 pb-20 text-center select-none">
              <div className="mb-2.5 flex h-8 w-8 items-center justify-center rounded-full border border-dashed border-[var(--sf-border)] text-sf-muted">
                {isListenerBlocked ? (
                  <CosmicIcon
                    glyph={listenerState.status === 'unconfigured' ? 'slackInbox' : 'warning'}
                    size={13}
                  />
                ) : activeFilter === 'pending' ? (
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                    <polyline
                      points="5.5,12.5 10.2,17.2 18.8,7.6"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                ) : (
                  <CosmicIcon glyph="slackInbox" size={13} />
                )}
              </div>
              <p className="text-xs font-medium text-sf-muted">
                {isListenerBlocked
                  ? listenerState.status === 'unconfigured'
                    ? '尚未完成 Slack 配置'
                    : '实时监听暂未连接'
                  : activeFilter === 'pending'
                    ? '当前分组暂无待办'
                    : '该分组暂无记录'}
              </p>
              <p className="mt-1 text-[11px] text-sf-muted">
                {isListenerBlocked
                  ? '请按右侧指引完成配置或重连'
                  : activeFilter === 'pending'
                    ? '新提醒到达时会自动浮现'
                    : '可切换上方标签查看其他会话'}
              </p>
            </div>
          );
        }

        if (filteredItems.length === 0 && hasActiveSearchFilter) {
          return (
            <div className="flex h-full min-h-[200px] flex-col items-center justify-center px-5 pb-16 text-center select-none">
              <div className="mb-2.5 flex h-8 w-8 items-center justify-center rounded-full border border-dashed border-[var(--sf-border)] text-sf-muted">
                <CosmicIcon glyph="search" size={13} />
              </div>
              <p className="text-xs font-medium text-sf-muted">没有匹配的待办</p>
              <p className="mt-1 text-[11px] text-sf-muted">
                尝试调整关键词或切换来源筛选
              </p>
              <button
                type="button"
                onClick={onResetSearchFilter}
                className="mt-3 rounded-lg border border-[var(--sf-border)] bg-sf-recessed px-2.5 py-1 text-[11px] font-medium text-sf-text transition hover:border-[var(--sf-border-strong)] hover:bg-sf-accent-soft"
              >
                清空筛选
              </button>
            </div>
          );
        }

        if (!groupByChannel) {
          return (
            <div role="listbox" aria-label="Slack 待办列表" className="space-y-1.5 p-2.5">
              {flatSortedItems.map((item) => renderTodoRow(item, true))}
            </div>
          );
        }

        return (
          <div className="space-y-3 p-2.5">
            {channelGroups.map((group) => {
              const isCollapsed = collapsedGroupKeys.has(group.key);
              const canBatchDone =
                Boolean(onRequestBatchGroupAction) &&
                group.items.some((item) => item.status !== 'done');
              const canBatchIgnore =
                Boolean(onRequestBatchGroupAction) &&
                group.items.some((item) => item.status !== 'ignored');
              return (
                <section
                  key={group.key}
                  aria-label={`频道分组 ${group.label}`}
                  className="space-y-1.5"
                >
                  <div className="group flex items-center justify-between gap-1 rounded-lg px-1.5 py-1 transition hover:bg-sf-recessed">
                    <button
                      type="button"
                      aria-expanded={!isCollapsed}
                      onClick={() => onToggleChannelGroup(group.key)}
                      className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                    >
                      <span
                        aria-hidden="true"
                        className="w-3 shrink-0 text-center text-[12px] leading-none text-sf-muted select-none"
                      >
                        {isCollapsed ? '▸' : '▾'}
                      </span>
                      <span
                        className={`truncate text-[11px] font-semibold tracking-tight ${
                          group.isDmGroup ? 'text-sf-emerald' : 'text-sf-text/85'
                        }`}
                      >
                        {group.label}
                      </span>
                      <span className="shrink-0 rounded-full bg-sf-recessed px-1.5 py-0.5 text-[10px] font-medium leading-none text-sf-muted sf-tabular">
                        {group.items.length}
                      </span>
                    </button>

                    <div className="flex shrink-0 items-center gap-1">
                      {canBatchDone ? (
                        <button
                          type="button"
                          disabled={batchUpdating}
                          title={`将 ${group.label} 中的 ${group.items.length} 条待办整组标为完成`}
                          onClick={() => onRequestBatchGroupAction?.(group, 'done')}
                          className="rounded-md px-1.5 py-0.5 text-[10px] font-medium text-sf-muted opacity-75 transition hover:bg-sf-elevated hover:text-sf-emerald group-hover:opacity-100 focus-visible:opacity-100 disabled:opacity-40"
                        >
                          整组完成
                        </button>
                      ) : null}
                      {canBatchIgnore ? (
                        <button
                          type="button"
                          disabled={batchUpdating}
                          title={`将 ${group.label} 中的 ${group.items.length} 条待办整组忽略`}
                          onClick={() => onRequestBatchGroupAction?.(group, 'ignored')}
                          className="rounded-md px-1.5 py-0.5 text-[10px] font-medium text-sf-muted opacity-75 transition hover:bg-sf-elevated hover:text-sf-text group-hover:opacity-100 focus-visible:opacity-100 disabled:opacity-40"
                        >
                          整组忽略
                        </button>
                      ) : null}
                      <span className="text-[10px] text-sf-muted sf-tabular">
                        {formatRelativeTime(group.latestCreatedAt)}
                      </span>
                    </div>
                  </div>
                  {!isCollapsed ? (
                    <div
                      role="listbox"
                      aria-label={`${group.label} 待办列表`}
                      className="space-y-1.5"
                    >
                      {group.items.map((item) => renderTodoRow(item, false))}
                    </div>
                  ) : null}
                </section>
              );
            })}
          </div>
        );
      }

      default:
        return assertNever(listState, 'Unhandled ListSliceState');
    }
  };

  return (
    <aside
      aria-label="Slack 待办列表栏"
      className={
        embedded
          ? 'flex flex-1 min-h-0 w-full flex-col overflow-hidden'
          : 'flex w-[260px] lg:w-[296px] xl:w-[324px] shrink-0 flex-col border-r border-[var(--sf-border-subtle)] bg-[var(--sf-sidebar)] backdrop-blur-md'
      }
    >
      <div className="border-b border-[var(--sf-border-subtle)] px-3 py-2.5">
        {renderSidebarProfile(listenerState)}

        {rawItems.length > 0 || listState.status === 'loading' || hasActiveSearchFilter ? (
          <div className="mt-2.5 space-y-2 border-t border-[var(--sf-border-subtle)] pt-2">
            {/* Compact Instant Search Box */}
            <div className="relative flex items-center">
              <CosmicIcon
                glyph="search"
                size={12}
                className="pointer-events-none absolute left-2.5 text-sf-muted"
              />
              <input
                ref={searchInputRef}
                type="text"
                value={searchQuery}
                aria-label="搜索待办"
                placeholder="搜索发送人、频道或正文… (⌘F)"
                onChange={(e) => onChangeSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) {
                    return;
                  }
                  if (e.key === 'Escape') {
                    if (searchQuery.length > 0) {
                      e.preventDefault();
                      onChangeSearchQuery('');
                    } else {
                      e.currentTarget.blur();
                    }
                  }
                }}
                className="h-7 w-full rounded-lg border border-[var(--sf-border)] bg-sf-recessed pl-7 pr-7 text-[11.5px] text-sf-text placeholder:text-sf-muted/75 transition focus:border-[var(--sf-border-strong)] focus:outline-none"
              />
              {searchQuery.length > 0 ? (
                <button
                  type="button"
                  aria-label="清空搜索"
                  onClick={() => onChangeSearchQuery('')}
                  className="absolute right-1.5 inline-flex h-4 w-4 items-center justify-center rounded text-sf-muted transition hover:text-sf-text"
                >
                  <CosmicIcon glyph="closeX" size={11} />
                </button>
              ) : (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute right-2 font-mono text-[10px] text-sf-muted/65"
                >
                  /
                </span>
              )}
            </div>

            {/* Source Filter Pills + View Mode Toggle */}
            <div className="flex items-center justify-between gap-2">
              <div
                role="group"
                aria-label="来源筛选"
                className="inline-flex items-center rounded-lg border border-[var(--sf-border)] bg-sf-recessed p-0.5"
              >
                {SOURCE_FILTER_OPTIONS.map((opt) => {
                  const active = sourceFilter === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      aria-pressed={active}
                      onClick={() => onChangeSourceFilter(opt.id)}
                      className={`rounded-md px-2 py-0.5 text-[10.5px] leading-none transition ${
                        active
                          ? 'bg-sf-elevated font-medium text-sf-text shadow-sm'
                          : 'text-sf-muted hover:text-sf-text'
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>

              <div
                role="group"
                aria-label="列表视图模式"
                className="inline-flex items-center rounded-lg border border-[var(--sf-border)] bg-sf-recessed p-0.5 shrink-0"
              >
                <button
                  type="button"
                  aria-pressed={groupByChannel}
                  onClick={() => onSetGroupByChannel(true)}
                  className={`rounded-md px-2 py-0.5 text-[10.5px] leading-none transition ${
                    groupByChannel
                      ? 'bg-sf-elevated text-sf-text font-medium shadow-sm'
                      : 'text-sf-muted hover:text-sf-text'
                  }`}
                >
                  按频道
                </button>
                <button
                  type="button"
                  aria-pressed={!groupByChannel}
                  onClick={() => onSetGroupByChannel(false)}
                  className={`rounded-md px-2 py-0.5 text-[10.5px] leading-none transition ${
                    !groupByChannel
                      ? 'bg-sf-elevated text-sf-text font-medium shadow-sm'
                      : 'text-sf-muted hover:text-sf-text'
                  }`}
                >
                  按时间
                </button>
              </div>
            </div>

            <div className="flex items-center justify-between gap-2">
              <span className="text-[11px] text-sf-muted sf-tabular truncate">
                {listState.status === 'loading'
                  ? '加载列表中…'
                  : hasActiveSearchFilter
                    ? `命中 ${filteredItems.length} / ${rawItems.length} 条`
                    : groupByChannel
                      ? `${channelGroups.length} 个会话 · ${filteredItems.length} 条`
                      : `按时间倒序 · ${filteredItems.length} 条`}
              </span>
              {hasActiveSearchFilter ? (
                <button
                  type="button"
                  onClick={onResetSearchFilter}
                  className="shrink-0 text-[10.5px] text-sf-muted transition hover:text-sf-text"
                >
                  重置
                </button>
              ) : null}
            </div>
          </div>
        ) : null}
      </div>

      <div ref={listContainerRef} className="flex-1 overflow-y-auto">
        {renderLeftList()}
      </div>
    </aside>
  );
});
