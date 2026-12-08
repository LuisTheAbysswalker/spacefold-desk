import { memo, useCallback, useState, type FormEvent, type ReactElement } from 'react';
import type {
  LocalImChannelFeed,
  LocalImMessage,
  LocalImTodoItem,
} from '../../../../shared/local-im-types';
import { CosmicIcon, EmptyErrorState, SpacefoldButton } from '../../../components/ui';
import { ImMarkdownContent } from '../im-markdown';
import { formatImClock, formatImListTime } from '../im-ui-utils';
import type { RunChannelActionFn } from './useChannelFeed';

export interface ImBriefingChannelProps {
  readonly data: Extract<LocalImChannelFeed, { readonly kind: 'briefing' }>;
  readonly busyAction: string | null;
  readonly disconnected: boolean;
  readonly onRunAction: RunChannelActionFn;
  readonly onCopyText: (text: string, label?: string) => void;
  readonly onOpenUrl: (url: string) => void;
  readonly onOpenFileChip: (fileUrl: string, label: string) => void;
  readonly onAskAssistant: (prompt: string) => void;
}

function formatCalendarRange(
  startAt: string,
  endAt: string | null | undefined,
  allDay: boolean,
): string {
  if (allDay) return '全天';
  const start = formatImClock(startAt) || startAt;
  const end = endAt ? formatImClock(endAt) : '';
  return end ? `${start}–${end}` : start;
}

export const ImBriefingChannel = memo(function ImBriefingChannel({
  data,
  busyAction,
  disconnected,
  onRunAction,
  onCopyText,
  onOpenUrl,
  onOpenFileChip,
  onAskAssistant,
}: ImBriefingChannelProps): ReactElement {
  const [newTodoTitle, setNewTodoTitle] = useState('');
  const [newTodoPriority, setNewTodoPriority] = useState<'normal' | 'high'>('normal');

  const handleCopyCode = useCallback(
    (code: string): void => {
      onCopyText(code, '已复制代码片段');
    },
    [onCopyText],
  );

  const handleAddTodoSubmit = useCallback(
    async (e: FormEvent<HTMLFormElement>): Promise<void> => {
      e.preventDefault();
      const trimmed = newTodoTitle.trim();
      if (!trimmed) return;
      const ok = await onRunAction('add_todo', {
        type: 'add_todo',
        title: trimmed,
        priority: newTodoPriority,
      });
      if (ok) {
        setNewTodoTitle('');
        setNewTodoPriority('normal');
      }
    },
    [newTodoPriority, newTodoTitle, onRunAction],
  );

  const askAboutBriefing = useCallback(
    (msg: LocalImMessage): void => {
      const excerpt = msg.textMd.slice(0, 1500);
      onAskAssistant(`请帮我提炼并梳理这份早报的行动重点：\n\n${excerpt}`);
    },
    [onAskAssistant],
  );

  const askAboutTodo = useCallback(
    (todo: LocalImTodoItem): void => {
      onAskAssistant(
        `请帮我推进这条待办任务：「${todo.title}」${todo.dueAt ? `（截止：${todo.dueAt}）` : ''}。请给出拆分步骤或直接协助执行。`,
      );
    },
    [onAskAssistant],
  );

  return (
    <div className="flex-1 overflow-y-auto px-5 py-4 space-y-5">
      {/* Top 2-column full-width live strip: Todos + Today's Calendar */}
      <div className="grid grid-cols-[repeat(auto-fit,minmax(300px,1fr))] gap-4">
        {/* Today's Open Todos */}
        <section
          aria-label="今日待办"
          className="flex flex-col rounded-xl border border-[var(--sf-border)] bg-[var(--sf-im-bubble-assistant)] p-4 space-y-3"
        >
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-semibold tracking-tight text-sf-text">
              待办清单 ({data.todayTodos.length})
            </h3>
            <span className="text-[10.5px] text-sf-muted">回车快速新增</span>
          </div>

          <form onSubmit={(e) => void handleAddTodoSubmit(e)} className="flex items-center gap-1.5">
            <input
              type="text"
              value={newTodoTitle}
              onChange={(e) => setNewTodoTitle(e.target.value)}
              placeholder="添加一条待办事项…"
              disabled={busyAction !== null || disconnected}
              className="sf-input h-8 flex-1 rounded-lg px-2.5 text-xs"
            />
            <button
              type="button"
              title="切换高优先级"
              onClick={() =>
                setNewTodoPriority((prev) => (prev === 'high' ? 'normal' : 'high'))
              }
              className={`h-8 rounded-lg border px-2 text-[11px] font-medium transition-colors ${
                newTodoPriority === 'high'
                  ? 'border-sf-amber/40 bg-[var(--sf-amber-soft)] text-sf-amber'
                  : 'border-[var(--sf-border-subtle)] bg-[var(--sf-im-inset)] text-sf-muted hover:text-sf-text'
              }`}
            >
              {newTodoPriority === 'high' ? '高优' : '普通'}
            </button>
            <SpacefoldButton
              type="submit"
              variant="secondary"
              size="xs"
              loading={busyAction === 'add_todo'}
              disabled={!newTodoTitle.trim() || busyAction !== null || disconnected}
            >
              添加
            </SpacefoldButton>
          </form>

          {data.todayTodos.length === 0 ? (
            <p className="py-3 text-center text-xs text-sf-muted">暂无未完成待办</p>
          ) : (
            <ul className="max-h-56 space-y-1.5 overflow-y-auto pr-0.5">
              {data.todayTodos.map((todo) => (
                <li
                  key={todo.id}
                  className="group flex items-center justify-between gap-2 rounded-lg border border-[var(--sf-border-subtle)] bg-[var(--sf-im-inset)] px-2.5 py-2"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <button
                      type="button"
                      aria-label={`完成待办：${todo.title}`}
                      disabled={busyAction !== null || disconnected}
                      onClick={() =>
                        void onRunAction(`todo:${todo.id}`, {
                          type: 'complete_todo',
                          todoId: todo.id,
                        })
                      }
                      className="flex h-4 w-4 shrink-0 items-center justify-center rounded border border-[var(--sf-border-strong)] bg-sf-recessed text-sf-muted transition hover:border-sf-emerald hover:text-sf-emerald"
                    >
                      <CosmicIcon glyph="checkMark" size={10} />
                    </button>
                    <span className="truncate text-xs text-sf-text">{todo.title}</span>
                    {todo.priority === 'high' ? (
                      <span className="shrink-0 rounded bg-[var(--sf-amber-soft)] px-1.5 py-0.5 text-[9.5px] font-semibold text-sf-amber">
                        高优
                      </span>
                    ) : null}
                    {todo.dueAt ? (
                      <span className="shrink-0 text-[10px] text-sf-muted sf-tabular">
                        {todo.dueAt.slice(0, 10)}
                      </span>
                    ) : null}
                  </div>
                  <button
                    type="button"
                    onClick={() => askAboutTodo(todo)}
                    className="shrink-0 rounded px-1.5 py-0.5 text-[10.5px] text-sf-muted opacity-0 transition group-hover:opacity-100 group-focus-within:opacity-100 focus-visible:opacity-100 hover:bg-sf-accent-soft hover:text-sf-text"
                  >
                    交给助手 →
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>

        {/* Today's Calendar Events */}
        <section
          aria-label="今日日程"
          className="flex flex-col rounded-xl border border-[var(--sf-border)] bg-[var(--sf-im-bubble-assistant)] p-4 space-y-3"
        >
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-xs font-semibold tracking-tight text-sf-text">
              今日日程 ({data.todayEvents.length})
            </h3>
            {data.profiles.length > 0 ? (
              <span className="text-[10.5px] text-sf-muted">
                定时早报：{data.profiles[0]?.cronDescription || data.profiles[0]?.cronExpr}
              </span>
            ) : null}
          </div>

          {data.todayEvents.length === 0 ? (
            <div className="flex flex-1 flex-col items-center justify-center py-6 text-center">
              <p className="text-xs text-sf-muted">今日暂无已同步的日历日程</p>
              <p className="mt-1 text-[11px] text-sf-muted/80">
                可在主助手中订阅 ICS 日历源，每日早报会自动汇总会议提醒。
              </p>
            </div>
          ) : (
            <ul className="max-h-56 space-y-1.5 overflow-y-auto pr-0.5">
              {data.todayEvents.map((ev) => (
                <li
                  key={`${ev.feedId}:${ev.uid}:${ev.startAt}`}
                  className="rounded-lg border border-[var(--sf-border-subtle)] bg-[var(--sf-im-inset)] px-3 py-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-xs font-medium text-sf-text">{ev.title}</span>
                    <span className="shrink-0 font-mono text-[10.5px] text-sf-muted sf-tabular">
                      {formatCalendarRange(ev.startAt, ev.endAt, ev.allDay)}
                    </span>
                  </div>
                  {ev.location || ev.feedName ? (
                    <p className="mt-1 truncate text-[10.5px] text-sf-muted">
                      {[ev.location, ev.feedName].filter(Boolean).join(' · ')}
                    </p>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      {/* Rendered Morning Briefings & Weekly Reviews */}
      <section aria-label="早报与复盘记录" className="space-y-3">
        <div className="flex items-center justify-between gap-2 border-b border-[var(--sf-border-subtle)] pb-2">
          <h3 className="text-xs font-semibold tracking-tight text-sf-text">
            早报与复盘流 ({data.briefings.length})
          </h3>
          <span className="text-[10.5px] text-sf-muted">
            整合天气、日程、待办、情报摘要与代码产出
          </span>
        </div>

        {data.briefings.length === 0 ? (
          <EmptyErrorState
            kind="empty"
            variant="bare"
            glyph="sunNova"
            title="还没有生成早报"
            description="点击下方按钮立即汇总今日待办、日程、情报摘要并存档在此。"
            actions={
              <SpacefoldButton
                variant="primary"
                size="sm"
                icon="sunNova"
                loading={busyAction === 'generate_briefing'}
                disabled={busyAction !== null || disconnected}
                onClick={() => void onRunAction('generate_briefing', { type: 'generate_briefing' })}
              >
                立即生成今日早报
              </SpacefoldButton>
            }
          />
        ) : (
          <div className="space-y-3">
            {data.briefings.map((msg) => (
              <article
                key={msg.id}
                className="rounded-xl border border-[var(--sf-border)] bg-[var(--sf-im-bubble-assistant)] px-5 py-4 space-y-3"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--sf-border-subtle)] pb-2.5">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-semibold text-sf-text">
                      {msg.senderName || '早报频道'}
                    </span>
                    <span className="text-[11px] text-sf-muted sf-tabular">
                      {formatImListTime(msg.createdAt)}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5">
                    <SpacefoldButton
                      variant="ghost"
                      size="xs"
                      icon="holoCopy"
                      onClick={() => onCopyText(msg.textMd, '已复制早报内容')}
                    >
                      复制
                    </SpacefoldButton>
                    <SpacefoldButton
                      variant="secondary"
                      size="xs"
                      icon="sparkle"
                      onClick={() => askAboutBriefing(msg)}
                    >
                      让主助手解读 →
                    </SpacefoldButton>
                  </div>
                </div>
                <ImMarkdownContent
                  text={msg.textMd}
                  onOpenUrl={onOpenUrl}
                  onOpenFileChip={onOpenFileChip}
                  onCopyCode={handleCopyCode}
                />
              </article>
            ))}
          </div>
        )}
      </section>
    </div>
  );
});
