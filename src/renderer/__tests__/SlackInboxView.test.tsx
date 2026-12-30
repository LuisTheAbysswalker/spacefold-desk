// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SlackActionResult, SlackListenerState, SlackTodoItem } from '../../shared/types';
import { SlackInboxView } from '../features/slack/SlackInboxView';
import { createMockDeskApi, SAMPLE_SLACK_COUNTS, SAMPLE_SLACK_TODOS } from './mockApi';

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

const CONNECTED_LISTENER: SlackListenerState = {
  status: 'connected',
  connectedSince: Date.now() - 5_000,
  userLabel: 'lu',
  team: 'Spacefold HQ',
  lastEventAt: Date.now(),
};

describe('SlackInboxView', () => {
  it('never auto-sends replies or reactions, shows destination clearly, and locks reply button against double-submit', async () => {
    let resolveReply: ((value: SlackActionResult) => void) | null = null;
    const replySlackTodo = vi.fn(
      () =>
        new Promise<SlackActionResult>((resolve) => {
          resolveReply = resolve;
        }),
    );
    const harness = createMockDeskApi({ replySlackTodo });

    render(
      <SlackInboxView
        api={harness.api}
        listenerState={CONNECTED_LISTENER}
        focusTodoId={null}
        onClearFocusTodo={vi.fn()}
        onCountsUpdated={vi.fn()}
        onListenerStateUpdated={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole('option', { name: /Alice/ })).toBeInTheDocument();
    });

    // Zero automatic outbound Slack mutations on mount/select
    expect(replySlackTodo).not.toHaveBeenCalled();
    expect(harness.api.reactSlackTodo).not.toHaveBeenCalled();

    // Newest item (Bob DM) is auto-selected first; destination conveyed via compact send button & placeholder (no noisy bottom pill)
    expect(screen.getByRole('button', { name: '确认发送（私信主窗口）' })).toBeInTheDocument();
    expect(screen.queryByText(/投递目标：/)).not.toBeInTheDocument();

    // Switch to Alice channel todo and verify thread destination
    fireEvent.click(screen.getByRole('option', { name: /Alice/ }));
    expect(screen.getByRole('button', { name: '确认发送（线程回复）' })).toBeInTheDocument();

    // Switch back to Bob DM and back to Alice for explicit reply with double-click protection
    fireEvent.click(screen.getByRole('option', { name: /Bob/ }));
    expect(screen.getByRole('button', { name: '确认发送（私信主窗口）' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('option', { name: /Alice/ }));
    const textarea = screen.getByLabelText('Slack 回复内容');
    fireEvent.change(textarea, { target: { value: '收到，今晚 22:00 可以执行迁移。' } });

    const submitBtn = screen.getByRole('button', { name: /确认发送（线程回复）/ });
    fireEvent.click(submitBtn);
    // Attempt immediate second click while in-flight
    fireEvent.click(submitBtn);

    expect(replySlackTodo).toHaveBeenCalledTimes(1);
    expect(replySlackTodo).toHaveBeenCalledWith({
      todoId: 101,
      text: '收到，今晚 22:00 可以执行迁移。',
      sendToMainChannel: false,
      confirmed: true,
    });
    expect(submitBtn).toBeDisabled();
    expect(submitBtn).toHaveAttribute('aria-busy', 'true');

    // Finish reply promise
    resolveReply!({ ok: true, counts: { ...SAMPLE_SLACK_COUNTS, pending: 1, replied: 1 } });
    await waitFor(() => {
      expect(textarea).toHaveValue('');
    });
  });

  it('requires explicit click with confirmed:true for quick reactions and supports focusTodoId jump', async () => {
    const harness = createMockDeskApi();
    const onClearFocusTodo = vi.fn();

    render(
      <SlackInboxView
        api={harness.api}
        listenerState={CONNECTED_LISTENER}
        focusTodoId={102}
        onClearFocusTodo={onClearFocusTodo}
        onCountsUpdated={vi.fn()}
        onListenerStateUpdated={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(onClearFocusTodo).toHaveBeenCalled();
      expect(screen.getByRole('button', { name: '确认发送（私信主窗口）' })).toBeInTheDocument();
    });

    // Click 👀 explicit confirmation reaction
    fireEvent.click(screen.getByRole('button', { name: '已看到 (👀)' }));
    await waitFor(() => {
      expect(harness.api.reactSlackTodo).toHaveBeenCalledWith({
        todoId: 102,
        emoji: 'eyes',
        markDone: true,
        remove: false,
        confirmed: true,
      });
    });
  });

  it('covers empty, error, conflict listener status, and Doctor modal cleanly', async () => {
    const harness = createMockDeskApi({
      listSlackTodos: vi.fn(async () => ({
        ok: false as const,
        message: 'SQLite WAL 打开失败',
        missingSidecar: true,
      })),
    });

    const { rerender } = render(
      <SlackInboxView
        api={harness.api}
        listenerState={{
          status: 'paused_external_conflict',
          message: '检测到外部 slack-inbox 进程',
        }}
        focusTodoId={null}
        onClearFocusTodo={vi.fn()}
        onCountsUpdated={vi.fn()}
        onListenerStateUpdated={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    expect(screen.getByText('外部监听冲突')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByText('无法加载 Slack 待办')).toBeInTheDocument();
    });

    // Trigger Doctor modal
    const doctorButtons = screen.getAllByRole('button', { name: '诊断 Doctor' });
    fireEvent.click(doctorButtons[0]!);
    await waitFor(() => {
      expect(screen.getByText('全部核心检查通过')).toBeInTheDocument();
    });

    // Verify empty list state (Inbox Zero hero without contradictory "选择一条待办" copy)
    const emptyHarness = createMockDeskApi({
      listSlackTodos: vi.fn(async (filter) => ({
        ok: true as const,
        counts: { pending: 0, snoozed: 0, replied: 8, done: 11, ignored: 0, total: 19 },
        status: filter,
        items: [],
      })),
    });
    rerender(
      <SlackInboxView
        api={emptyHarness.api}
        listenerState={CONNECTED_LISTENER}
        focusTodoId={null}
        onClearFocusTodo={vi.fn()}
        onCountsUpdated={vi.fn()}
        onListenerStateUpdated={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('当前分组暂无待办')).toBeInTheDocument();
    });
    expect(screen.getByText('所有提醒均已清零')).toBeInTheDocument();
    expect(screen.queryByText('选择一条待办开始审阅')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /查看已回复/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /查看已完成/ })).toBeInTheDocument();
    expect(SAMPLE_SLACK_TODOS.length).toBe(2);
  });

  it('supports AGY draft generation, English translation, undo rewrite, and never auto-sends to Slack', async () => {
    const harness = createMockDeskApi();
    const onNotify = vi.fn();

    render(
      <SlackInboxView
        api={harness.api}
        listenerState={CONNECTED_LISTENER}
        focusTodoId={null}
        onClearFocusTodo={vi.fn()}
        onCountsUpdated={vi.fn()}
        onListenerStateUpdated={vi.fn()}
        onNotify={onNotify}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole('option', { name: /Alice/ })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('option', { name: /Alice/ }));

    const textarea = screen.getByLabelText('Slack 回复内容') as HTMLTextAreaElement;
    const translateEnBtn = screen.getByRole('button', { name: '转英语' });
    const draftBtn = screen.getByRole('button', { name: 'AGY 拟草稿' });

    // Translate requires non-empty draft, while AGY draft works directly on empty textarea
    expect(translateEnBtn).toBeDisabled();
    expect(draftBtn).not.toBeDisabled();

    // 1. Click AGY 拟草稿 -> fills local textarea without sending to Slack
    fireEvent.click(draftBtn);
    await waitFor(() => {
      expect(textarea.value).toBe('收到，今晚 22:00 的数据库迁移窗口没问题。');
    });
    expect(harness.api.assistSlackReply).toHaveBeenCalledWith(
      expect.objectContaining({ todoId: 101, action: 'draft', draftText: '' }),
    );
    expect(harness.api.replySlackTodo).not.toHaveBeenCalled();

    // 2. Click 转英语 -> translates current draft to English
    expect(translateEnBtn).not.toBeDisabled();
    fireEvent.click(translateEnBtn);
    await waitFor(() => {
      expect(textarea.value).toBe('Got it, I will confirm the migration window tonight.');
    });
    expect(harness.api.assistSlackReply).toHaveBeenCalledWith(
      expect.objectContaining({
        todoId: 101,
        action: 'translate_en',
        draftText: '收到，今晚 22:00 的数据库迁移窗口没问题。',
      }),
    );

    // 3. Click 撤销改写 -> restores previous Chinese draft
    fireEvent.click(screen.getByRole('button', { name: '撤销改写' }));
    expect(textarea.value).toBe('收到，今晚 22:00 的数据库迁移窗口没问题。');
    expect(harness.api.replySlackTodo).not.toHaveBeenCalled();
  });

  it('allows switching sync lookback window (6h / 24h / 3天 / 7天) and reports skipped/auto-resolved counts', async () => {
    const syncSlackTodos = vi.fn(async () => ({
      ok: true as const,
      counts: { ...SAMPLE_SLACK_COUNTS, pending: 2, replied: 2 },
      insertedCount: 1,
      skippedRepliedCount: 3,
      autoResolvedCount: 1,
    }));
    const onChangeSlackSyncHours = vi.fn(async () => undefined);
    const onNotify = vi.fn();
    const harness = createMockDeskApi({ syncSlackTodos });

    const { rerender } = render(
      <SlackInboxView
        api={harness.api}
        listenerState={CONNECTED_LISTENER}
        slackSyncHours={24}
        focusTodoId={null}
        onClearFocusTodo={vi.fn()}
        onCountsUpdated={vi.fn()}
        onListenerStateUpdated={vi.fn()}
        onChangeSlackSyncHours={onChangeSlackSyncHours}
        onNotify={onNotify}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '同步 24h' })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '7天' }));
    expect(onChangeSlackSyncHours).toHaveBeenCalledWith(168);

    rerender(
      <SlackInboxView
        api={harness.api}
        listenerState={CONNECTED_LISTENER}
        slackSyncHours={168}
        focusTodoId={null}
        onClearFocusTodo={vi.fn()}
        onCountsUpdated={vi.fn()}
        onListenerStateUpdated={vi.fn()}
        onChangeSlackSyncHours={onChangeSlackSyncHours}
        onNotify={onNotify}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '同步 7天' }));
    await waitFor(() => {
      expect(syncSlackTodos).toHaveBeenCalledWith(168);
      expect(onNotify).toHaveBeenCalledWith(
        '已同步近 7天，新增 1 条待办（跳过 3 条已回复，自动完成 1 条）',
        'emerald',
      );
    });

    // Verify channel names with leading `#` never double-prefix to `##`
    const hashedHarness = createMockDeskApi({
      listSlackTodos: vi.fn(async () => ({
        ok: true as const,
        status: 'pending' as const,
        counts: SAMPLE_SLACK_COUNTS,
        items: [{ ...SAMPLE_SLACK_TODOS[0]!, channelName: '#team-backend' }],
      })),
    });
    rerender(
      <SlackInboxView
        api={hashedHarness.api}
        listenerState={CONNECTED_LISTENER}
        slackSyncHours={24}
        focusTodoId={null}
        onClearFocusTodo={vi.fn()}
        onCountsUpdated={vi.fn()}
        onListenerStateUpdated={vi.fn()}
        onNotify={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(screen.getAllByText('#team-backend').length).toBeGreaterThanOrEqual(1);
    });
    expect(screen.queryByText('##team-backend')).not.toBeInTheDocument();
  });

  it('displays Slack user profile in left pane, groups todos by channel sorted newest-first, and supports folding groups & flat time mode', async () => {
    const now = Date.now();
    const multiItems = [
      {
        ...SAMPLE_SLACK_TODOS[0]!,
        id: 201,
        channelId: 'C_OLD',
        channelName: '#alpha',
        senderName: 'OldChannelOldMsg',
        messageCreatedAt: now - 3600_000,
      },
      {
        ...SAMPLE_SLACK_TODOS[0]!,
        id: 202,
        channelId: 'C_NEW',
        channelName: '#team-backend',
        senderName: 'BackendOlder',
        messageTs: '1733300202.000100',
        threadTs: null,
        messageCreatedAt: now - 1200_000,
      },
      {
        ...SAMPLE_SLACK_TODOS[0]!,
        id: 203,
        channelId: 'C_NEW',
        channelName: '#team-backend',
        senderName: 'BackendNewest',
        messageTs: '1733300203.000100',
        threadTs: null,
        messageCreatedAt: now - 60_000,
      },
      {
        ...SAMPLE_SLACK_TODOS[1]!,
        id: 204,
        channelId: 'D_BOB',
        channelName: 'DM · Bob',
        senderName: 'BobDM',
        messageCreatedAt: now - 300_000,
      },
    ];
    const harness = createMockDeskApi({
      listSlackTodos: vi.fn(async () => ({
        ok: true as const,
        status: 'pending' as const,
        counts: { ...SAMPLE_SLACK_COUNTS, pending: 4 },
        items: multiItems,
      })),
    });

    render(
      <SlackInboxView
        api={harness.api}
        listenerState={CONNECTED_LISTENER}
        focusTodoId={null}
        onClearFocusTodo={vi.fn()}
        onCountsUpdated={vi.fn()}
        onListenerStateUpdated={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getAllByText('BackendNewest').length).toBeGreaterThanOrEqual(1);
    });

    // Left profile card displays user & org
    expect(screen.getByText('lu')).toBeInTheDocument();
    expect(screen.getByText('Spacefold HQ')).toBeInTheDocument();

    // Channels ordered by latest activity desc: #team-backend (60s) -> 私信 DM (300s) -> #alpha (3600s)
    // Inside #team-backend: BackendNewest (60s) before BackendOlder (1200s)
    const options = screen.getAllByRole('option');
    expect(options.map((el) => el.textContent)).toEqual([
      expect.stringContaining('BackendNewest'),
      expect.stringContaining('BackendOlder'),
      expect.stringContaining('BobDM'),
      expect.stringContaining('OldChannelOldMsg'),
    ]);

    // Collapse #team-backend group hides its 2 rows
    fireEvent.click(screen.getByRole('button', { name: /#team-backend/ }));
    expect(screen.queryByText('BackendOlder')).not.toBeInTheDocument();

    // Switch to flat chronological view ("按时间") -> BobDM sits between BackendNewest and BackendOlder!
    fireEvent.click(screen.getByRole('button', { name: '按时间' }));
    const flatOptions = screen.getAllByRole('option');
    expect(flatOptions.map((el) => el.textContent)).toEqual([
      expect.stringContaining('BackendNewest'),
      expect.stringContaining('BobDM'),
      expect.stringContaining('BackendOlder'),
      expect.stringContaining('OldChannelOldMsg'),
    ]);
  });

  it('loads user frequent reactions with custom emoji images, supports expandable picker, markDone toggle, custom shortcode submit, and refresh', async () => {
    const getSlackFrequentReactions = vi.fn(async () => ({
      ok: true as const,
      reactions: [
        {
          emoji: 'whatsgood_ok',
          count: 94,
          imageUrl: 'https://emoji.slack-edge.com/T1/whatsgood_ok/abc.png',
          source: 'frequent' as const,
        },
        { emoji: 'eyes', count: 70, source: 'frequent' as const },
        {
          emoji: 'fix',
          count: 35,
          imageUrl: 'https://emoji.slack-edge.com/T1/fix/def.png',
          source: 'frequent' as const,
        },
        { emoji: '+1', count: 0, source: 'preset' as const },
        { emoji: 'rocket', count: 0, source: 'preset' as const },
      ],
      customEmojis: {
        whatsgood_ok: 'https://emoji.slack-edge.com/T1/whatsgood_ok/abc.png',
        fix: 'https://emoji.slack-edge.com/T1/fix/def.png',
        shipit: 'https://emoji.slack-edge.com/T1/shipit/ghi.png',
      },
      fromCache: true,
      hasCustomEmojiImages: true,
      scannedItems: 200,
    }));
    const harness = createMockDeskApi({ getSlackFrequentReactions });

    render(
      <SlackInboxView
        api={harness.api}
        listenerState={CONNECTED_LISTENER}
        focusTodoId={null}
        onClearFocusTodo={vi.fn()}
        onCountsUpdated={vi.fn()}
        onListenerStateUpdated={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    // Wait for custom frequent reaction image button to appear in the Slack quick-reaction capsule
    await waitFor(() => {
      expect(screen.getByRole('button', { name: ':whatsgood_ok:' })).toBeInTheDocument();
    });
    expect(screen.getByAltText(':whatsgood_ok:')).toHaveAttribute(
      'src',
      'https://emoji.slack-edge.com/T1/whatsgood_ok/abc.png',
    );
    expect(screen.queryByText(/表态销项/)).not.toBeInTheDocument();

    // Open floating Slack Emoji Picker via ☺+ button
    fireEvent.click(screen.getByRole('button', { name: '添加表情回应' }));
    expect(screen.getByRole('dialog', { name: 'Slack 表情选择器' })).toBeInTheDocument();
    expect(screen.getByText('你的常用')).toBeInTheDocument();
    expect(screen.getByText('工作区自定义')).toBeInTheDocument();
    const shipitBtn = screen.getByRole('button', { name: ':shipit:' });
    expect(shipitBtn).toBeInTheDocument();

    // Hovering an emoji updates Slack-style bottom preview bar
    fireEvent.mouseEnter(shipitBtn);
    expect(screen.getByText('工作区自定义表情')).toBeInTheDocument();

    // Category tabs filter cleanly
    fireEvent.click(screen.getByRole('tab', { name: /工作区/ }));
    expect(screen.queryByText('你的常用')).not.toBeInTheDocument();
    expect(screen.getByText('工作区自定义')).toBeInTheDocument();

    // Refresh frequent reactions triggers forceRefresh: true
    fireEvent.click(screen.getByRole('button', { name: '刷新常用表情' }));
    await waitFor(() => {
      expect(getSlackFrequentReactions).toHaveBeenCalledWith({ forceRefresh: true });
    });

    // Uncheck "回应后完成" and submit custom shortcode via search box -> markDone: false, confirmed: true + shows reacted pill
    fireEvent.click(screen.getByLabelText('回应后完成'));
    expect(window.localStorage.getItem('spacefold-desk:slack-react-mark-done')).toBe('false');
    const searchInput = screen.getByLabelText('搜索表情或输入 shortcode');
    fireEvent.change(searchInput, { target: { value: 'lgtm' } });
    fireEvent.click(screen.getByRole('button', { name: '添加 :lgtm:' }));

    await waitFor(() => {
      expect(harness.api.reactSlackTodo).toHaveBeenCalledWith({
        todoId: 102,
        emoji: 'lgtm',
        markDone: false,
        remove: false,
        confirmed: true,
      });
    });

    // Reacted pill renders right below the message body just like Slack
    await waitFor(() => {
      expect(screen.getByLabelText('已添加的表情回应')).toBeInTheDocument();
    });

    // Pressing Escape closes the floating picker cleanly
    fireEvent.click(screen.getByRole('button', { name: '添加表情回应' }));
    expect(screen.getByRole('dialog', { name: 'Slack 表情选择器' })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Slack 表情选择器' })).not.toBeInTheDocument();
  });

  it('loads conversation context lazily on demand inside the message card, caches per session, and auto-enriches AGY drafts', async () => {
    const getSlackTodoContext = vi.fn(async (todoId: number) => ({
      ok: true as const,
      mode: 'thread' as const,
      messages: [
        {
          ts: '1733299900.000100',
          time: '15:58',
          senderName: 'Alice',
          text: `前情提要 #${todoId}`,
          isTarget: false,
        },
        {
          ts: '1733300000.000100',
          time: '16:00',
          senderName: 'Alice',
          text: '@dev 请确认一下今晚发布的数据库迁移窗口',
          isTarget: true,
        },
      ],
    }));
    const harness = createMockDeskApi({ getSlackTodoContext });

    render(
      <SlackInboxView
        api={harness.api}
        listenerState={CONNECTED_LISTENER}
        focusTodoId={null}
        onClearFocusTodo={vi.fn()}
        onCountsUpdated={vi.fn()}
        onListenerStateUpdated={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole('option', { name: /Alice/ })).toBeInTheDocument();
    });

    // Switching todos does NOT eagerly call Slack context API
    fireEvent.click(screen.getByRole('option', { name: /Alice/ }));
    expect(getSlackTodoContext).not.toHaveBeenCalled();

    // Expanding context on demand fetches once and displays earlier message + target inline (no duplicate target)
    fireEvent.click(screen.getByRole('button', { name: /查看线程上下文/ }));
    await waitFor(() => {
      expect(screen.getByText('前情提要 #101')).toBeInTheDocument();
    });
    expect(getSlackTodoContext).toHaveBeenCalledTimes(1);
    expect(getSlackTodoContext).toHaveBeenCalledWith(101);
    expect(screen.getByText('目标消息')).toBeInTheDocument();

    // Collapsing and re-expanding uses session cache (0 extra Slack API calls)
    fireEvent.click(screen.getByRole('button', { name: '收起' }));
    expect(screen.queryByText('前情提要 #101')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /展开线程上下文 · 2 条/ }));
    expect(screen.getByText('前情提要 #101')).toBeInTheDocument();
    expect(getSlackTodoContext).toHaveBeenCalledTimes(1);

    // Explicit refresh forces a fresh fetch
    fireEvent.click(screen.getByRole('button', { name: '刷新上下文' }));
    await waitFor(() => {
      expect(getSlackTodoContext).toHaveBeenCalledTimes(2);
    });

    // Switch to Bob (todo 102, never expanded) -> still no eager fetch, but clicking AGY 拟草稿 silently pulls context!
    fireEvent.click(screen.getByRole('option', { name: /Bob/ }));
    expect(getSlackTodoContext).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByRole('button', { name: 'AGY 拟草稿' }));
    await waitFor(() => {
      expect(harness.api.assistSlackReply).toHaveBeenCalledWith(
        expect.objectContaining({
          todoId: 102,
          action: 'draft',
          contextMessages: expect.arrayContaining([
            expect.objectContaining({ text: '前情提要 #102', isTarget: false }),
          ]),
        }),
      );
    });
    expect(getSlackTodoContext).toHaveBeenCalledWith(102);
  });

  it('allows configuring AGY model and thinking depth directly from the Slack reply toolbar', async () => {
    const onChangeSlackAgyConfig = vi.fn(async () => undefined);
    const onClearFocusTodo = vi.fn();
    const onCountsUpdated = vi.fn();
    const onListenerStateUpdated = vi.fn();
    const onNotify = vi.fn();
    const harness = createMockDeskApi();

    const { rerender } = render(
      <SlackInboxView
        api={harness.api}
        listenerState={CONNECTED_LISTENER}
        slackAgyModel="gemini-4-hydrogen"
        slackAgyEffort="low"
        focusTodoId={null}
        onClearFocusTodo={onClearFocusTodo}
        onCountsUpdated={onCountsUpdated}
        onListenerStateUpdated={onListenerStateUpdated}
        onChangeSlackAgyConfig={onChangeSlackAgyConfig}
        onNotify={onNotify}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole('option', { name: /Alice/ })).toBeInTheDocument();
    });

    const toggleBtn = screen.getByRole('button', { name: '配置 AGY 模型与思考深度' });
    expect(toggleBtn).toHaveTextContent('Hydrogen · 低');

    fireEvent.click(toggleBtn);
    expect(screen.getByText('--model gemini-4-hydrogen --effort low')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Sonnet 5.5' }));
    await waitFor(() => {
      expect(onChangeSlackAgyConfig).toHaveBeenCalledWith({
        model: 'claude-sonnet-5-5',
        effort: 'low',
      });
    });

    rerender(
      <SlackInboxView
        api={harness.api}
        listenerState={CONNECTED_LISTENER}
        slackAgyModel="claude-sonnet-5-5"
        slackAgyEffort="low"
        focusTodoId={null}
        onClearFocusTodo={onClearFocusTodo}
        onCountsUpdated={onCountsUpdated}
        onListenerStateUpdated={onListenerStateUpdated}
        onChangeSlackAgyConfig={onChangeSlackAgyConfig}
        onNotify={onNotify}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '配置 AGY 模型与思考深度' })).toHaveTextContent(
        'Sonnet 5.5 · 低',
      );
    });
    expect(screen.getByRole('button', { name: '极高' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: '高' }));
    await waitFor(() => {
      expect(onChangeSlackAgyConfig).toHaveBeenCalledWith({
        model: 'claude-sonnet-5-5',
        effort: 'high',
      });
    });
  });

  it('autocompletes workspace users, usergroups, and channel broadcasts on @ and encodes picked mentions cleanly on send', async () => {
    const harness = createMockDeskApi();

    render(
      <SlackInboxView
        api={harness.api}
        listenerState={CONNECTED_LISTENER}
        focusTodoId={null}
        onClearFocusTodo={vi.fn()}
        onCountsUpdated={vi.fn()}
        onListenerStateUpdated={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    // Wait for list & mention directory to load; switch to channel todo (#infra-alerts, id 101)
    await waitFor(() => {
      expect(screen.getByRole('option', { name: /Alice/ })).toBeInTheDocument();
    });
    expect(harness.api.listSlackMentionTargets).toHaveBeenCalledWith({ forceRefresh: false });
    fireEvent.click(screen.getByRole('option', { name: /Alice/ }));

    const textarea = screen.getByLabelText('Slack 回复内容') as HTMLTextAreaElement;

    // 1. Typing `@qa` opens upward popover with matching usergroup `@qa`
    fireEvent.change(textarea, {
      target: { value: '@qa', selectionStart: 3 },
    });
    expect(screen.getByRole('dialog', { name: '提及成员或群组选择器' })).toBeInTheDocument();
    expect(screen.getByText('QA Verification Team')).toBeInTheDocument();

    // Pressing Enter inserts `@qa ` and closes the popover
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(textarea.value).toBe('@qa ');
    expect(screen.queryByRole('dialog', { name: '提及成员或群组选择器' })).not.toBeInTheDocument();

    // 2. Clicking the `@` toolbar button inserts `@` and opens the picker with users, groups, and @here
    fireEvent.click(screen.getByRole('button', { name: '提及成员或群组' }));
    expect(screen.getByRole('dialog', { name: '提及成员或群组选择器' })).toBeInTheDocument();
    expect(screen.getByText('@here')).toBeInTheDocument();

    // Clicking refresh inside the mention picker triggers forceRefresh: true
    fireEvent.click(screen.getByRole('button', { name: '刷新工作区成员与群组' }));
    await waitFor(() => {
      expect(harness.api.listSlackMentionTargets).toHaveBeenCalledWith({ forceRefresh: true });
    });

    // Click user `Noah(devon) Wu` from the open picker
    fireEvent.click(screen.getByRole('option', { name: /Noah\(devon\) Wu/ }));
    expect(textarea.value).toBe('@qa @Noah(devon) Wu ');

    // Append plain text, an email address, and an unpicked `@literal` -> submit encodes ONLY picked mentions
    fireEvent.change(textarea, {
      target: {
        value: '@qa @Noah(devon) Wu 请确认发版，邮箱 ops@example.com，保留 @literal',
        selectionStart: 56,
      },
    });
    fireEvent.click(screen.getByRole('button', { name: /确认发送/ }));

    await waitFor(() => {
      expect(harness.api.replySlackTodo).toHaveBeenCalledWith({
        todoId: 101,
        text: '<!subteam^S_QA_GROUP> <@U_NOAH> 请确认发版，邮箱 ops@example.com，保留 @literal',
        sendToMainChannel: false,
        confirmed: true,
      });
    });

    // 3. In a 1v1 DM todo (Bob, id 102), typing `@` omits @here / @channel broadcasts
    fireEvent.click(screen.getByRole('option', { name: /Bob/ }));
    const dmTextarea = screen.getByLabelText('Slack 回复内容') as HTMLTextAreaElement;
    fireEvent.change(dmTextarea, {
      target: { value: '@', selectionStart: 1 },
    });
    expect(screen.getByRole('dialog', { name: '提及成员或群组选择器' })).toBeInTheDocument();
    expect(screen.queryByText('@here')).not.toBeInTheDocument();
    expect(screen.queryByText('@channel')).not.toBeInTheDocument();
  });

  it('supports Slack rich-text formatting toolbar, link insertion, live preview, Aa toggle, and Markdown-to-mrkdwn submit', async () => {
    const harness = createMockDeskApi();

    render(
      <SlackInboxView
        api={harness.api}
        listenerState={CONNECTED_LISTENER}
        focusTodoId={null}
        onClearFocusTodo={vi.fn()}
        onCountsUpdated={vi.fn()}
        onListenerStateUpdated={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole('option', { name: /Alice/ })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('option', { name: /Alice/ }));

    // Formatting toolbar visible by default and toggled cleanly by Aa
    expect(screen.getByRole('toolbar', { name: 'Slack 富文本格式工具栏' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '切换富文本格式工具栏' }));
    expect(
      screen.queryByRole('toolbar', { name: 'Slack 富文本格式工具栏' }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '切换富文本格式工具栏' }));
    expect(screen.getByRole('toolbar', { name: 'Slack 富文本格式工具栏' })).toBeInTheDocument();

    const textarea = screen.getByLabelText('Slack 回复内容') as HTMLTextAreaElement;

    // Select word and click Bold toolbar button -> wraps in `*...*`
    fireEvent.change(textarea, { target: { value: '请看 重点 变更', selectionStart: 8 } });
    textarea.setSelectionRange(3, 5);
    fireEvent.click(screen.getByRole('button', { name: '加粗' }));
    expect(textarea.value).toBe('请看 *重点* 变更');

    // Open Link popover, insert `<https://github.com/org/repo/pull/747|PR #747>`
    textarea.setSelectionRange(textarea.value.length, textarea.value.length);
    fireEvent.click(screen.getByRole('button', { name: '插入链接' }));
    expect(screen.getByRole('dialog', { name: '插入 Slack 链接' })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('链接显示文本'), { target: { value: 'PR #747' } });
    fireEvent.change(screen.getByLabelText('链接地址'), {
      target: { value: 'https://github.com/org/repo/pull/747' },
    });
    const submitLinkBtn = screen
      .getAllByRole('button', { name: '插入链接' })
      .find((btn) => btn.getAttribute('type') === 'submit');
    expect(submitLinkBtn).toBeDefined();
    if (submitLinkBtn) {
      fireEvent.click(submitLinkBtn);
    }
    expect(textarea.value).toBe('请看 *重点* 变更<https://github.com/org/repo/pull/747|PR #747>');

    // Append bullet list + Markdown bold and toggle live preview
    fireEvent.change(textarea, {
      target: {
        value:
          '**发布确认** <https://github.com/org/repo/pull/747|PR #747>\n- 灰度通过\n> 22:00 执行',
        selectionStart: 70,
      },
    });
    fireEvent.click(screen.getByRole('button', { name: '预览 Slack 富文本效果' }));
    const previewPane = screen.getByLabelText('Slack 富文本预览');
    expect(previewPane.querySelector('strong')?.textContent).toBe('发布确认');
    expect(previewPane.querySelector('ul')).not.toBeNull();
    expect(previewPane.querySelector('blockquote')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'PR #747' })).toBeInTheDocument();

    // Submit sends normalized Slack mrkdwn
    fireEvent.click(screen.getByRole('button', { name: /确认发送/ }));
    await waitFor(() => {
      expect(harness.api.replySlackTodo).toHaveBeenCalledWith({
        todoId: 101,
        text: '*发布确认* <https://github.com/org/repo/pull/747|PR #747>\n- 灰度通过\n> 22:00 执行',
        sendToMainChannel: false,
        confirmed: true,
      });
    });

    // Snooze menu opens cleanly from unified triage bar and triggers snoozed status
    fireEvent.click(screen.getByRole('button', { name: '延后待办' }));
    expect(screen.getByRole('menu', { name: '选择延后时长' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('menuitem', { name: /30 分钟后/ }));
    await waitFor(() => {
      expect(harness.api.updateSlackTodoStatus).toHaveBeenCalledWith({
        todoId: 101,
        status: 'snoozed',
        until: '30m',
      });
    });
  });

  it('supports marking done, ignoring, and restoring a todo back to pending with clear notifications', async () => {
    const onNotify = vi.fn();
    const listSlackTodos = vi.fn(async (filter) => {
      if (filter === 'done') {
        return {
          ok: true as const,
          status: 'done' as const,
          counts: SAMPLE_SLACK_COUNTS,
          items: [{ ...SAMPLE_SLACK_TODOS[0]!, status: 'done' as const }],
        };
      }
      return {
        ok: true as const,
        status: filter,
        counts: SAMPLE_SLACK_COUNTS,
        items: [...SAMPLE_SLACK_TODOS],
      };
    });
    const harness = createMockDeskApi({ listSlackTodos });

    render(
      <SlackInboxView
        api={harness.api}
        listenerState={CONNECTED_LISTENER}
        focusTodoId={null}
        onClearFocusTodo={vi.fn()}
        onCountsUpdated={vi.fn()}
        onListenerStateUpdated={vi.fn()}
        onNotify={onNotify}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole('option', { name: /Bob/ })).toBeInTheDocument();
    });

    // 1. Mark pending todo (Bob, id 102) as done -> notifies with 撤销 action
    fireEvent.click(screen.getByRole('button', { name: '标完成' }));
    await waitFor(() => {
      expect(harness.api.updateSlackTodoStatus).toHaveBeenCalledWith({
        todoId: 102,
        status: 'done',
        until: undefined,
      });
    });
    expect(onNotify).toHaveBeenCalledWith('已标为完成', 'emerald', {
      action: {
        label: '撤销',
        onClick: expect.any(Function),
      },
    });

    // Clicking 撤销 in toast restores Bob (id 102) back to pending
    const doneNotifyOptions = onNotify.mock.calls.at(-1)?.[2] as
      | { action?: { label: string; onClick: () => void | Promise<void> } }
      | undefined;
    await act(async () => {
      await doneNotifyOptions?.action?.onClick();
    });
    await waitFor(() => {
      expect(harness.api.updateSlackTodoStatus).toHaveBeenCalledWith({
        todoId: 102,
        status: 'pending',
        until: undefined,
      });
    });
    expect(onNotify).toHaveBeenCalledWith('已恢复至待处理', 'emerald');

    // 2. Ignore Alice todo (id 101) -> notifies with 撤销 action
    fireEvent.click(screen.getByRole('option', { name: /Alice/ }));
    fireEvent.click(screen.getByRole('button', { name: '忽略' }));
    await waitFor(() => {
      expect(harness.api.updateSlackTodoStatus).toHaveBeenCalledWith({
        todoId: 101,
        status: 'ignored',
        until: undefined,
      });
    });
    expect(onNotify).toHaveBeenCalledWith('已忽略该待办', 'emerald', {
      action: {
        label: '撤销',
        onClick: expect.any(Function),
      },
    });

    const ignoreNotifyOptions = onNotify.mock.calls.at(-1)?.[2] as
      | { action?: { label: string; onClick: () => void | Promise<void> } }
      | undefined;
    await act(async () => {
      await ignoreNotifyOptions?.action?.onClick();
    });
    await waitFor(() => {
      expect(harness.api.updateSlackTodoStatus).toHaveBeenCalledWith({
        todoId: 101,
        status: 'pending',
        until: undefined,
      });
    });

    // 3. Switch to "已完成" tab and restore todo back to pending
    fireEvent.click(screen.getByRole('tab', { name: /已完成/ }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '恢复待办' })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: '恢复待办' }));
    await waitFor(() => {
      expect(harness.api.updateSlackTodoStatus).toHaveBeenCalledWith({
        todoId: 101,
        status: 'pending',
        until: undefined,
      });
    });
    expect(onNotify).toHaveBeenCalledWith('已恢复至待处理', 'emerald');
  });

  it('preserves reply draft and surfaces crimson error when reply fails or rejects', async () => {
    const onNotify = vi.fn();
    const replySlackTodo = vi
      .fn()
      .mockResolvedValueOnce({
        ok: false as const,
        message: 'Slack API 限流（429），请稍后重试',
      })
      .mockRejectedValueOnce(new Error('IPC 通道中断'));
    const harness = createMockDeskApi({ replySlackTodo });

    render(
      <SlackInboxView
        api={harness.api}
        listenerState={CONNECTED_LISTENER}
        focusTodoId={null}
        onClearFocusTodo={vi.fn()}
        onCountsUpdated={vi.fn()}
        onListenerStateUpdated={vi.fn()}
        onNotify={onNotify}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole('option', { name: /Bob/ })).toBeInTheDocument();
    });

    const textarea = screen.getByLabelText('Slack 回复内容') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '请稍等 10 分钟，我马上复核 PR #42。' } });

    const submitBtn = screen.getByRole('button', { name: /确认发送/ });
    fireEvent.click(submitBtn);

    await waitFor(() => {
      expect(onNotify).toHaveBeenCalledWith('Slack API 限流（429），请稍后重试', 'crimson');
    });
    expect(textarea.value).toBe('请稍等 10 分钟，我马上复核 PR #42。');
    expect(submitBtn).not.toBeDisabled();

    // Retry and simulate rejected promise -> draft still preserved
    fireEvent.click(submitBtn);
    await waitFor(() => {
      expect(onNotify).toHaveBeenCalledWith('IPC 通道中断', 'crimson');
    });
    expect(textarea.value).toBe('请稍等 10 分钟，我马上复核 PR #42。');
  });

  it('gracefully falls back when custom avatar or custom emoji images fail to load', async () => {
    const listSlackTodos = vi.fn(async (filter) => ({
      ok: true as const,
      status: filter,
      counts: SAMPLE_SLACK_COUNTS,
      items: [
        {
          ...SAMPLE_SLACK_TODOS[0]!,
          senderAvatarUrl: 'https://avatars.slack-edge.com/broken-alice.png',
        },
      ],
    }));
    const getSlackFrequentReactions = vi.fn(async () => ({
      ok: true as const,
      reactions: [
        {
          emoji: 'custom_ship',
          count: 42,
          imageUrl: 'https://emoji.slack-edge.com/T1/custom_ship/broken.png',
          source: 'frequent' as const,
        },
        { emoji: 'eyes', count: 12, source: 'frequent' as const },
      ],
      customEmojis: {
        custom_ship: 'https://emoji.slack-edge.com/T1/custom_ship/broken.png',
      },
      fromCache: true,
      hasCustomEmojiImages: true,
      scannedItems: 50,
    }));
    const harness = createMockDeskApi({ listSlackTodos, getSlackFrequentReactions });

    render(
      <SlackInboxView
        api={harness.api}
        listenerState={{
          ...CONNECTED_LISTENER,
          avatarUrl: 'https://avatars.slack-edge.com/broken-self.png',
        }}
        focusTodoId={null}
        onClearFocusTodo={vi.fn()}
        onCountsUpdated={vi.fn()}
        onListenerStateUpdated={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByAltText(':custom_ship:')).toBeInTheDocument();
      expect(screen.getAllByAltText('Alice').length).toBeGreaterThanOrEqual(1);
    });

    // Trigger image load failure on Alice avatar -> falls back to initial badge ("A"), img removed
    const aliceAvatars = screen.getAllByAltText('Alice');
    for (const img of aliceAvatars) {
      fireEvent.error(img);
    }
    expect(screen.queryByAltText('Alice')).not.toBeInTheDocument();

    // Trigger image load failure on custom emoji -> falls back to `:custom_ship:` text
    const brokenEmojiImg = screen.getByAltText(':custom_ship:');
    fireEvent.error(brokenEmojiImg);
    expect(screen.queryByAltText(':custom_ship:')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: ':custom_ship:' })).toHaveTextContent(':custom_ship:');
  });

  it('coalesces todos_updated push emitted during local mutation so listSlackTodos is not fetched twice', async () => {
    const nextCounts = { ...SAMPLE_SLACK_COUNTS, pending: 1, done: 4 };
    let emitPush: (() => void) | null = null;
    const updateSlackTodoStatus = vi.fn(async () => {
      emitPush?.();
      return { ok: true as const, counts: nextCounts };
    });
    const harness = createMockDeskApi({ updateSlackTodoStatus });
    emitPush = () => {
      harness.emitSlackEvent({ type: 'todos_updated', counts: nextCounts });
    };

    render(
      <SlackInboxView
        api={harness.api}
        listenerState={CONNECTED_LISTENER}
        focusTodoId={null}
        onClearFocusTodo={vi.fn()}
        onCountsUpdated={vi.fn()}
        onListenerStateUpdated={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole('option', { name: /Bob/ })).toBeInTheDocument();
    });

    const initialCalls = vi.mocked(harness.api.listSlackTodos).mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: '标完成' }));

    await waitFor(() => {
      expect(updateSlackTodoStatus).toHaveBeenCalledTimes(1);
      expect(vi.mocked(harness.api.listSlackTodos).mock.calls.length).toBe(initialCalls + 1);
    });
  });

  it('preserves reply submit lock and clears draft when switching to an empty filter tab and back while reply is in flight', async () => {
    let resolveReply: ((value: SlackActionResult) => void) | null = null;
    const replySlackTodo = vi.fn(
      () =>
        new Promise<SlackActionResult>((resolve) => {
          resolveReply = resolve;
        }),
    );
    const listSlackTodos = vi.fn(async (filter) => ({
      ok: true as const,
      status: filter,
      counts: SAMPLE_SLACK_COUNTS,
      items: filter === 'ignored' ? [] : [...SAMPLE_SLACK_TODOS],
    }));
    const harness = createMockDeskApi({ replySlackTodo, listSlackTodos });

    render(
      <SlackInboxView
        api={harness.api}
        listenerState={CONNECTED_LISTENER}
        focusTodoId={null}
        onClearFocusTodo={vi.fn()}
        onCountsUpdated={vi.fn()}
        onListenerStateUpdated={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole('option', { name: /Bob/ })).toBeInTheDocument();
    });

    const textarea = screen.getByLabelText('Slack 回复内容') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: '好的，我马上处理 PR #42。' } });
    fireEvent.click(screen.getByRole('button', { name: /确认发送/ }));
    expect(replySlackTodo).toHaveBeenCalledTimes(1);

    // Switch to empty tab (unmounts SlackReplyComposer) and switch back while reply is still in flight
    fireEvent.click(screen.getByRole('tab', { name: /已忽略/ }));
    await waitFor(() => {
      expect(screen.getByText('暂无已忽略记录')).toBeInTheDocument();
    });
    expect(screen.queryByLabelText('Slack 回复内容')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: /待处理/ }));
    await waitFor(() => {
      expect(screen.getByLabelText('Slack 回复内容')).toBeInTheDocument();
    });

    const remountedSubmitBtn = screen.getByRole('button', { name: /确认发送/ });
    expect(remountedSubmitBtn).toBeDisabled();
    fireEvent.click(remountedSubmitBtn);
    expect(replySlackTodo).toHaveBeenCalledTimes(1);

    // Resolve original promise -> remounted composer clears draft and unlocks
    resolveReply!({ ok: true, counts: { ...SAMPLE_SLACK_COUNTS, pending: 1, replied: 1 } });
    await waitFor(() => {
      expect(screen.getByLabelText('Slack 回复内容')).toHaveValue('');
    });
  });

  it('preserves AGY assist lock and writes generated draft back after switching to an empty filter tab and back', async () => {
    let resolveAssist:
      | ((value: { ok: true; text: string; model: string; durationMs: number }) => void)
      | null = null;
    const assistSlackReply = vi.fn(
      () =>
        new Promise<{ ok: true; text: string; model: string; durationMs: number }>((resolve) => {
          resolveAssist = resolve;
        }),
    );
    const listSlackTodos = vi.fn(async (filter) => ({
      ok: true as const,
      status: filter,
      counts: SAMPLE_SLACK_COUNTS,
      items: filter === 'ignored' ? [] : [...SAMPLE_SLACK_TODOS],
    }));
    const harness = createMockDeskApi({ assistSlackReply, listSlackTodos });

    render(
      <SlackInboxView
        api={harness.api}
        listenerState={CONNECTED_LISTENER}
        focusTodoId={null}
        onClearFocusTodo={vi.fn()}
        onCountsUpdated={vi.fn()}
        onListenerStateUpdated={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole('option', { name: /Bob/ })).toBeInTheDocument();
    });

    // Trigger AGY draft (pending promise)
    fireEvent.click(screen.getByRole('button', { name: 'AGY 拟草稿' }));
    await waitFor(() => {
      expect(assistSlackReply).toHaveBeenCalledTimes(1);
    });

    // Switch to empty tab (unmounts SlackReplyComposer) and switch back while AGY is still pending
    fireEvent.click(screen.getByRole('tab', { name: /已忽略/ }));
    await waitFor(() => {
      expect(screen.getByText('暂无已忽略记录')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('tab', { name: /待处理/ }));
    await waitFor(() => {
      expect(screen.getByLabelText('Slack 回复内容')).toBeInTheDocument();
    });

    // AGY button remains locked across remount and cannot trigger a duplicate request
    const remountedDraftBtn = screen.getByRole('button', { name: 'AGY 拟草稿' });
    expect(remountedDraftBtn).toBeDisabled();
    fireEvent.click(remountedDraftBtn);
    expect(assistSlackReply).toHaveBeenCalledTimes(1);

    // Resolve AGY promise -> generated draft lands in the remounted textarea
    resolveAssist!({
      ok: true,
      text: '收到，我现在就看 PR #42，十分钟内给你反馈。',
      model: 'gemini-4-hydrogen-low',
      durationMs: 900,
    });
    await waitFor(() => {
      expect(screen.getByLabelText('Slack 回复内容')).toHaveValue(
        '收到，我现在就看 PR #42，十分钟内给你反馈。',
      );
    });
  });

  it('renders dedicated setup/recovery guide cards instead of false Inbox Zero when listener is unconfigured, conflicted, or errored', async () => {
    const emptyListApi = vi.fn(async (filter) => ({
      ok: true as const,
      status: filter,
      counts: { pending: 0, snoozed: 0, replied: 0, done: 0, ignored: 0, total: 0 },
      items: [],
    }));
    const onOpenSettings = vi.fn();
    const onClearFocusTodo = vi.fn();
    const onCountsUpdated = vi.fn();
    const onListenerStateUpdated = vi.fn();
    const onNotify = vi.fn();
    const harness = createMockDeskApi({ listSlackTodos: emptyListApi });

    const { rerender } = render(
      <SlackInboxView
        api={harness.api}
        listenerState={{
          status: 'unconfigured',
          message: '未检测到本地 Slack 凭据文件',
        }}
        focusTodoId={null}
        onClearFocusTodo={onClearFocusTodo}
        onCountsUpdated={onCountsUpdated}
        onListenerStateUpdated={onListenerStateUpdated}
        onOpenSettings={onOpenSettings}
        onNotify={onNotify}
      />,
    );

    // 1. unconfigured -> setup guide card pointing to local-im-agent (.env), NEVER green Inbox Zero
    await waitFor(() => {
      expect(screen.getByText('尚未配置 Slack 收件箱')).toBeInTheDocument();
    });
    expect(screen.queryByText('所有提醒均已清零')).not.toBeInTheDocument();
    expect(screen.getByText('local-im-agent (.env)')).toBeInTheDocument();
    expect(screen.getByText(/SLACK_USER_TOKEN=xoxp-\.\.\./)).toBeInTheDocument();
    expect(screen.getByText(/SLACK_APP_TOKEN=xapp-\.\.\./)).toBeInTheDocument();
    expect(screen.getByText('channels:history')).toBeInTheDocument();
    expect(screen.getByText('chat:write')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '打开 Slack 设置' }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    // 2. paused_external_conflict -> full untruncated conflict message + reconnect & doctor buttons
    const longConflictMsg =
      '检测到外部 slack-inbox CLI 进程（PID 48291）正在占用同一 App Token，请关闭外部进程后重连。';
    rerender(
      <SlackInboxView
        api={harness.api}
        listenerState={{
          status: 'paused_external_conflict',
          message: longConflictMsg,
        }}
        focusTodoId={null}
        onClearFocusTodo={onClearFocusTodo}
        onCountsUpdated={onCountsUpdated}
        onListenerStateUpdated={onListenerStateUpdated}
        onOpenSettings={onOpenSettings}
        onNotify={onNotify}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('检测到外部 Slack 监听进程冲突')).toBeInTheDocument();
    });
    expect(screen.queryByText('所有提醒均已清零')).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(longConflictMsg);
    fireEvent.click(screen.getByRole('button', { name: '重连监听' }));
    await waitFor(() => {
      expect(harness.api.restartSlackListener).toHaveBeenCalledTimes(1);
    });

    // 3. error -> full error reason + reconnect & doctor buttons
    const longErrorMsg =
      'Slack Socket Mode 握手失败：invalid_auth（请确认 xapp 与 xoxp 凭据有效且未吊销）';
    rerender(
      <SlackInboxView
        api={harness.api}
        listenerState={{
          status: 'error',
          message: longErrorMsg,
          nextRetryAt: null,
        }}
        focusTodoId={null}
        onClearFocusTodo={onClearFocusTodo}
        onCountsUpdated={onCountsUpdated}
        onListenerStateUpdated={onListenerStateUpdated}
        onOpenSettings={onOpenSettings}
        onNotify={onNotify}
      />,
    );

    // 4. local-im-agent offline -> dedicated offline pane with one-click start button
    const onStartLocalIm = vi.fn();
    rerender(
      <SlackInboxView
        api={harness.api}
        localImDisconnected
        onStartLocalIm={onStartLocalIm}
        listenerState={{
          status: 'error',
          message: 'local-im-agent 未连接，请先启动 local-im-agent 服务后恢复 Slack 收件箱',
          nextRetryAt: null,
        }}
        focusTodoId={null}
        onClearFocusTodo={onClearFocusTodo}
        onCountsUpdated={onCountsUpdated}
        onListenerStateUpdated={onListenerStateUpdated}
        onOpenSettings={onOpenSettings}
        onNotify={onNotify}
      />,
    );
    await waitFor(() => {
      expect(screen.getAllByText('local-im-agent 未连接').length).toBeGreaterThanOrEqual(1);
    });
    const startBtns = screen.getAllByRole('button', { name: '启动 local-im-agent' });
    fireEvent.click(startBtns[0]!);
    expect(onStartLocalIm).toHaveBeenCalledTimes(1);

    // Restore generic Slack error state for subsequent assertions below
    rerender(
      <SlackInboxView
        api={harness.api}
        listenerState={{
          status: 'error',
          message: longErrorMsg,
          nextRetryAt: null,
        }}
        focusTodoId={null}
        onClearFocusTodo={onClearFocusTodo}
        onCountsUpdated={onCountsUpdated}
        onListenerStateUpdated={onListenerStateUpdated}
        onOpenSettings={onOpenSettings}
        onNotify={onNotify}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('Slack 实时监听连接异常')).toBeInTheDocument();
    });
    expect(screen.queryByText('所有提醒均已清零')).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent(longErrorMsg);
    expect(screen.getByRole('button', { name: '重连监听' })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: '诊断 Doctor' }).length).toBeGreaterThanOrEqual(1);
  });

  it('supports j/k and ArrowDown/ArrowUp todo navigation when active and safely ignores inputs, IME, modals, and inactive tab', async () => {
    const onClearFocusTodo = vi.fn();
    const onCountsUpdated = vi.fn();
    const onListenerStateUpdated = vi.fn();
    const onNotify = vi.fn();
    const harness = createMockDeskApi();

    const { rerender } = render(
      <SlackInboxView
        api={harness.api}
        isActive
        listenerState={CONNECTED_LISTENER}
        focusTodoId={null}
        onClearFocusTodo={onClearFocusTodo}
        onCountsUpdated={onCountsUpdated}
        onListenerStateUpdated={onListenerStateUpdated}
        onNotify={onNotify}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole('option', { name: /Bob/ })).toHaveAttribute('aria-selected', 'true');
    });

    // Press j -> moves selection down to Alice
    fireEvent.keyDown(window, { key: 'j' });
    expect(screen.getByRole('option', { name: /Alice/ })).toHaveAttribute('aria-selected', 'true');

    // Press k -> moves selection back up to Bob
    fireEvent.keyDown(window, { key: 'k' });
    expect(screen.getByRole('option', { name: /Bob/ })).toHaveAttribute('aria-selected', 'true');

    // Press ArrowDown -> Alice; ArrowUp -> Bob
    fireEvent.keyDown(window, { key: 'ArrowDown' });
    expect(screen.getByRole('option', { name: /Alice/ })).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(window, { key: 'ArrowUp' });
    expect(screen.getByRole('option', { name: /Bob/ })).toHaveAttribute('aria-selected', 'true');

    // IME composing -> ignored
    fireEvent.keyDown(window, { key: 'j', isComposing: true });
    expect(screen.getByRole('option', { name: /Bob/ })).toHaveAttribute('aria-selected', 'true');

    // Focus inside textarea -> j/ArrowDown ignored
    const textarea = screen.getByLabelText('Slack 回复内容');
    textarea.focus();
    fireEvent.keyDown(textarea, { key: 'j' });
    expect(screen.getByRole('option', { name: /Bob/ })).toHaveAttribute('aria-selected', 'true');
    textarea.blur();

    // Doctor modal open -> navigation paused
    fireEvent.click(screen.getByRole('button', { name: '诊断 Doctor' }));
    await waitFor(() => {
      expect(screen.getByText('全部核心检查通过')).toBeInTheDocument();
    });
    fireEvent.keyDown(window, { key: 'j' });
    expect(screen.getByRole('option', { name: /Bob/ })).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));

    // Inactive view (`isActive={false}`) -> navigation paused
    rerender(
      <SlackInboxView
        api={harness.api}
        isActive={false}
        listenerState={CONNECTED_LISTENER}
        focusTodoId={null}
        onClearFocusTodo={onClearFocusTodo}
        onCountsUpdated={onCountsUpdated}
        onListenerStateUpdated={onListenerStateUpdated}
        onNotify={onNotify}
      />,
    );
    fireEvent.keyDown(window, { key: 'j' });
    expect(screen.getByRole('option', { name: /Bob/ })).toHaveAttribute('aria-selected', 'true');
  });

  it('supports Cmd+Enter / Ctrl+Enter explicit reply submit with IME guard and refocuses textarea after send and AGY draft', async () => {
    const harness = createMockDeskApi();

    render(
      <SlackInboxView
        api={harness.api}
        listenerState={CONNECTED_LISTENER}
        focusTodoId={null}
        onClearFocusTodo={vi.fn()}
        onCountsUpdated={vi.fn()}
        onListenerStateUpdated={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole('option', { name: /Bob/ })).toBeInTheDocument();
    });

    const textarea = screen.getByLabelText('Slack 回复内容') as HTMLTextAreaElement;

    // Empty draft -> Cmd+Enter does nothing
    fireEvent.keyDown(textarea, { key: 'Enter', metaKey: true });
    expect(harness.api.replySlackTodo).not.toHaveBeenCalled();

    // Non-empty draft during IME composing -> ignored
    fireEvent.change(textarea, { target: { value: '收到，稍后回复。' } });
    fireEvent.keyDown(textarea, { key: 'Enter', metaKey: true, isComposing: true });
    expect(harness.api.replySlackTodo).not.toHaveBeenCalled();

    // Cmd+Enter submits explicitly with confirmed: true and refocuses textarea after completion
    textarea.blur();
    fireEvent.keyDown(textarea, { key: 'Enter', metaKey: true });
    await waitFor(() => {
      expect(harness.api.replySlackTodo).toHaveBeenCalledWith({
        todoId: 102,
        text: '收到，稍后回复。',
        sendToMainChannel: false,
        confirmed: true,
      });
    });
    await waitFor(() => {
      expect(document.activeElement).toBe(screen.getByLabelText('Slack 回复内容'));
    });

    // Ctrl+Enter also submits explicitly
    fireEvent.change(textarea, { target: { value: 'Ctrl+Enter 确认发送' } });
    fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true });
    await waitFor(() => {
      expect(harness.api.replySlackTodo).toHaveBeenCalledWith({
        todoId: 102,
        text: 'Ctrl+Enter 确认发送',
        sendToMainChannel: false,
        confirmed: true,
      });
    });

    // AGY draft completion also returns focus safely to reply textarea
    const draftBtn = screen.getByRole('button', { name: 'AGY 拟草稿' });
    draftBtn.focus();
    fireEvent.click(draftBtn);
    await waitFor(() => {
      expect(textarea.value).toBe('收到，今晚 22:00 的数据库迁移窗口没问题。');
    });
    await waitFor(() => {
      expect(document.activeElement).toBe(textarea);
    });
  });

  it('emits amber warning when AGY context fetch fails and guards picked @mentions against AGY rewrite drift or loss', async () => {
    const onNotify = vi.fn();
    const getSlackTodoContext = vi.fn(async () => ({
      ok: false as const,
      message: 'missing_scope: groups:history',
    }));
    const assistSlackReply = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true as const,
        text: '基于当前消息生成的草稿',
        model: 'gemini-4-hydrogen-low',
        durationMs: 250,
      })
      .mockResolvedValueOnce({
        ok: true as const,
        text: '@noah (devon) wu please verify release window',
        model: 'gemini-4-hydrogen-low',
        durationMs: 300,
      })
      .mockResolvedValueOnce({
        ok: true as const,
        text: 'Hi Noah, please verify release window',
        model: 'gemini-4-hydrogen-low',
        durationMs: 300,
      });
    const harness = createMockDeskApi({ getSlackTodoContext, assistSlackReply });

    render(
      <SlackInboxView
        api={harness.api}
        listenerState={CONNECTED_LISTENER}
        focusTodoId={null}
        onClearFocusTodo={vi.fn()}
        onCountsUpdated={vi.fn()}
        onListenerStateUpdated={vi.fn()}
        onNotify={onNotify}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole('option', { name: /Alice/ })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('option', { name: /Alice/ }));

    // 1. Context fetch fails -> amber warning shown before/alongside draft generation
    fireEvent.click(screen.getByRole('button', { name: 'AGY 拟草稿' }));
    await waitFor(() => {
      expect(onNotify).toHaveBeenCalledWith(
        '线程上下文拉取失败，仅基于当前消息生成草稿',
        'amber',
      );
    });
    const textarea = screen.getByLabelText('Slack 回复内容') as HTMLTextAreaElement;
    await waitFor(() => {
      expect(textarea.value).toBe('基于当前消息生成的草稿');
    });

    // 2. Pick @Noah(devon) Wu -> AGY translation tweaks casing/spacing -> safely auto-repaired!
    fireEvent.change(textarea, { target: { value: '@no', selectionStart: 3 } });
    fireEvent.click(screen.getByRole('option', { name: /Noah\(devon\) Wu/ }));
    expect(textarea.value).toBe('@Noah(devon) Wu ');

    fireEvent.click(screen.getByRole('button', { name: '转英语' }));
    await waitFor(() => {
      expect(textarea.value).toBe('@Noah(devon) Wu please verify release window');
    });
    expect(onNotify).toHaveBeenLastCalledWith(
      expect.stringContaining('AI 助手已转为英语'),
      'emerald',
    );

    // 3. AGY polish drops `@Noah(devon) Wu` -> explicit amber warning telling user to re-pick with @
    fireEvent.click(screen.getByRole('button', { name: '润色精简' }));
    await waitFor(() => {
      expect(textarea.value).toBe('Hi Noah, please verify release window');
    });
    expect(onNotify).toHaveBeenLastCalledWith(
      expect.stringContaining('@Noah(devon) Wu'),
      'amber',
    );
  });

  it('preserves distinct IDs for same-name users picked via @ autocomplete and skips inline code on send', async () => {
    const listSlackMentionTargets = vi.fn(async () => ({
      ok: true as const,
      candidates: [
        {
          id: 'U_ALEX_1',
          kind: 'user' as const,
          displayName: 'Alex',
          handle: 'alex.chen',
          subtitle: 'Alex Chen',
          isBot: false,
        },
        {
          id: 'U_ALEX_2',
          kind: 'user' as const,
          displayName: 'Alex',
          handle: 'alex.wu',
          subtitle: 'Alex Wu',
          isBot: false,
        },
      ],
      userCount: 2,
      groupCount: 0,
      refreshed: false,
    }));
    const harness = createMockDeskApi({ listSlackMentionTargets });

    render(
      <SlackInboxView
        api={harness.api}
        listenerState={CONNECTED_LISTENER}
        focusTodoId={null}
        onClearFocusTodo={vi.fn()}
        onCountsUpdated={vi.fn()}
        onListenerStateUpdated={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole('option', { name: /Alice/ })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('option', { name: /Alice/ }));

    const textarea = screen.getByLabelText('Slack 回复内容') as HTMLTextAreaElement;

    // Pick first Alex (`alex.chen`)
    fireEvent.change(textarea, { target: { value: '@alex', selectionStart: 5 } });
    fireEvent.click(screen.getByRole('option', { name: /alex\.chen/ }));
    expect(textarea.value).toBe('@Alex (alex.chen) ');

    // Pick second Alex (`alex.wu`)
    fireEvent.change(textarea, {
      target: { value: '@Alex (alex.chen) @alex', selectionStart: 23 },
    });
    fireEvent.click(screen.getByRole('option', { name: /alex\.wu/ }));
    expect(textarea.value).toBe('@Alex (alex.chen) @Alex (alex.wu) ');

    // Add inline code containing `@Alex (alex.chen)` and send
    fireEvent.change(textarea, {
      target: {
        value: '@Alex (alex.chen) @Alex (alex.wu) 请检查 `@Alex (alex.chen)` 注解',
        selectionStart: 58,
      },
    });
    fireEvent.click(screen.getByRole('button', { name: /确认发送/ }));

    await waitFor(() => {
      expect(harness.api.replySlackTodo).toHaveBeenCalledWith({
        todoId: 101,
        text: '<@U_ALEX_1> <@U_ALEX_2> 请检查 `@Alex (alex.chen)` 注解',
        sendToMainChannel: false,
        confirmed: true,
      });
    });
  });

  it('supports instant sidebar search (Cmd+F / /), source filter pills, and channel group batch clear with modal + undo toast', async () => {
    const onNotify = vi.fn();
    const multiItems = [
      {
        ...SAMPLE_SLACK_TODOS[0]!,
        id: 301,
        channelId: 'C_INFRA',
        channelName: 'infra-alerts',
        senderName: 'Alice',
        messageTs: '1733300301.000100',
        threadTs: null,
        displayText: '数据库迁移窗口确认',
        status: 'pending' as const,
      },
      {
        ...SAMPLE_SLACK_TODOS[0]!,
        id: 302,
        channelId: 'C_INFRA',
        channelName: 'infra-alerts',
        senderName: 'Charlie',
        messageTs: '1733300302.000100',
        threadTs: null,
        displayText: '发布脚本检查',
        status: 'pending' as const,
      },
      {
        ...SAMPLE_SLACK_TODOS[1]!,
        id: 303,
        channelId: 'D_BOB',
        channelName: 'Bob',
        senderName: 'Bob',
        displayText: 'PR #42 麻烦看下',
        status: 'pending' as const,
      },
    ];
    const harness = createMockDeskApi({
      listSlackTodos: vi.fn(async (filter) => ({
        ok: true as const,
        status: filter,
        counts: { ...SAMPLE_SLACK_COUNTS, pending: 3 },
        items: multiItems,
      })),
    });

    render(
      <SlackInboxView
        api={harness.api}
        isActive
        listenerState={CONNECTED_LISTENER}
        focusTodoId={null}
        onClearFocusTodo={vi.fn()}
        onCountsUpdated={vi.fn()}
        onListenerStateUpdated={vi.fn()}
        onNotify={onNotify}
      />,
    );

    await waitFor(() => {
      expect(screen.getAllByRole('option').length).toBe(3);
    });

    // Cmd+F focuses search input
    const searchInput = screen.getByLabelText('搜索待办') as HTMLInputElement;
    fireEvent.keyDown(window, { key: 'f', metaKey: true });
    expect(document.activeElement).toBe(searchInput);
    searchInput.blur();

    // '/' focuses search input when outside editable fields
    fireEvent.keyDown(window, { key: '/' });
    expect(document.activeElement).toBe(searchInput);

    // Search filters by body / sender
    fireEvent.change(searchInput, { target: { value: '迁移' } });
    expect(screen.getAllByRole('option').length).toBe(1);
    expect(screen.getByRole('option', { name: /Alice/ })).toBeInTheDocument();

    // Clear search restores all 3
    fireEvent.click(screen.getByRole('button', { name: '清空搜索' }));
    expect(screen.getAllByRole('option').length).toBe(3);

    // Source filter: 私信 -> only Bob; @我 -> Alice + Charlie
    fireEvent.click(screen.getByRole('button', { name: '私信' }));
    expect(screen.getAllByRole('option').length).toBe(1);
    expect(screen.getByRole('option', { name: /Bob/ })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '@我' }));
    expect(screen.getAllByRole('option').length).toBe(2);

    // Channel group batch done opens SpacefoldModal confirmation and triggers Undo toast
    fireEvent.click(screen.getByRole('button', { name: '整组完成' }));
    expect(screen.getByRole('dialog', { name: '确认整组标为已完成？' })).toBeInTheDocument();
    expect(harness.api.batchUpdateSlackTodoStatus).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '确认整组完成' }));
    await waitFor(() => {
      expect(harness.api.batchUpdateSlackTodoStatus).toHaveBeenCalledWith({
        todoIds: [302, 301],
        status: 'done',
      });
    });

    const batchNotifyCall = onNotify.mock.calls.find(
      (call) => typeof call[0] === 'string' && call[0].includes('整组完成'),
    );
    expect(batchNotifyCall).toBeDefined();
    const undoAction = (
      batchNotifyCall?.[2] as { action?: { label: string; onClick: () => Promise<void> | void } }
    )?.action;
    expect(undoAction?.label).toBe('撤销');

    await act(async () => {
      await undoAction?.onClick();
    });
    await waitFor(() => {
      expect(harness.api.batchUpdateSlackTodoStatus).toHaveBeenCalledWith({
        todoIds: [302, 301],
        status: 'pending',
      });
    });
  });

  it('renders inline image previews with lightbox, non-image chips, reaction toggles, deleted/edited states, and quick channel/bot mute', async () => {
    const onUpdateSlackSettings = vi.fn(async () => undefined);
    const onNotify = vi.fn();
    const richTodos = [
      {
        ...SAMPLE_SLACK_TODOS[0]!,
        id: 401,
        botId: 'B_DEPLOY',
        editedAt: Date.now() - 30_000,
        hasFiles: true,
        files: [
          {
            id: 'F_IMG_1',
            name: 'error-screenshot.png',
            mimetype: 'image/png',
            size: 20480,
            isImage: true,
          },
          {
            id: 'F_DOC_1',
            name: 'migration.sql',
            mimetype: 'text/plain',
            size: 4096,
            isImage: false,
          },
        ],
        reactions: [
          { emoji: 'eyes', count: 2, reactedByMe: true },
          { emoji: '+1', count: 1, reactedByMe: false },
        ],
      },
      {
        ...SAMPLE_SLACK_TODOS[1]!,
        id: 402,
        isDeleted: true,
        displayText: '这条消息已经被撤回',
      },
    ];
    const harness = createMockDeskApi({
      listSlackTodos: vi.fn(async (filter) => ({
        ok: true as const,
        status: filter,
        counts: SAMPLE_SLACK_COUNTS,
        items: richTodos,
      })),
    });

    render(
      <SlackInboxView
        api={harness.api}
        listenerState={CONNECTED_LISTENER}
        focusTodoId={401}
        onClearFocusTodo={vi.fn()}
        onCountsUpdated={vi.fn()}
        onListenerStateUpdated={vi.fn()}
        onUpdateSlackSettings={onUpdateSlackSettings}
        onNotify={onNotify}
      />,
    );

    // Wait for image preview fetch (dataUrl only) & non-image file chip & edited badge
    await waitFor(() => {
      expect(harness.api.fetchSlackFilePreview).toHaveBeenCalledWith({
        todoId: 401,
        fileId: 'F_IMG_1',
      });
      expect(screen.getByAltText('preview-F_IMG_1.png')).toBeInTheDocument();
    });
    expect(screen.getByAltText('preview-F_IMG_1.png').getAttribute('src')).toMatch(
      /^data:image\/png;base64,/,
    );
    expect(screen.getByText('migration.sql')).toBeInTheDocument();
    expect(screen.getByText('4.0 KB')).toBeInTheDocument();
    expect(screen.getByText('已编辑')).toBeInTheDocument();

    // Clicking image thumbnail opens fullscreen SpacefoldModal lightbox
    fireEvent.click(screen.getByRole('button', { name: '查看大图 preview-F_IMG_1.png' }));
    expect(screen.getByRole('dialog', { name: 'preview-F_IMG_1.png' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    expect(screen.queryByRole('dialog', { name: 'preview-F_IMG_1.png' })).not.toBeInTheDocument();

    // Clicking reacted reaction pill toggles remove: true, markDone: false, confirmed: true
    fireEvent.click(screen.getByRole('button', { name: '取消回应 :eyes: (2)' }));
    await waitFor(() => {
      expect(harness.api.reactSlackTodo).toHaveBeenCalledWith({
        todoId: 401,
        emoji: 'eyes',
        markDone: false,
        remove: true,
        confirmed: true,
      });
    });

    // Clicking unreacted reaction pill adds reaction with remove: false, markDone: false
    fireEvent.click(screen.getByRole('button', { name: '添加回应 :+1: (1)' }));
    await waitFor(() => {
      expect(harness.api.reactSlackTodo).toHaveBeenCalledWith({
        todoId: 401,
        emoji: '+1',
        markDone: false,
        remove: false,
        confirmed: true,
      });
    });

    // Quick mute channel & mute bot buttons call onUpdateSlackSettings
    fireEvent.click(screen.getByRole('button', { name: '静音此频道' }));
    await waitFor(() => {
      expect(onUpdateSlackSettings).toHaveBeenCalledWith({
        slackMutedChannelIds: ['C12345'],
        slackMutedChannelNames: { C12345: 'infra-alerts' },
      });
    });

    fireEvent.click(screen.getByRole('button', { name: '屏蔽此 Bot' }));
    await waitFor(() => {
      expect(onUpdateSlackSettings).toHaveBeenCalledWith({
        slackMutedBotIds: ['B_DEPLOY'],
      });
    });

    // Switch to deleted message (id 402): shows deleted alert banner & disables reply composer while keeping done/ignore enabled
    fireEvent.click(screen.getByRole('option', { name: /Bob/ }));
    expect(screen.getByRole('alert')).toHaveTextContent('原消息已在 Slack 中撤回，无法继续回复');
    expect(screen.getByLabelText('Slack 回复内容')).toBeDisabled();
    expect(screen.getByRole('button', { name: '标完成' })).not.toBeDisabled();
    expect(screen.getByRole('button', { name: '忽略' })).not.toBeDisabled();
  });

  it('supports extended snooze presets (today_18, tomorrow_0930) and custom future datetime', async () => {
    const harness = createMockDeskApi();

    render(
      <SlackInboxView
        api={harness.api}
        listenerState={CONNECTED_LISTENER}
        focusTodoId={null}
        onClearFocusTodo={vi.fn()}
        onCountsUpdated={vi.fn()}
        onListenerStateUpdated={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole('option', { name: /Bob/ })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '延后待办' }));
    expect(screen.getByRole('menuitem', { name: /今天 18:00/ })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /明早 09:30/ })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('menuitem', { name: /今天 18:00/ }));
    await waitFor(() => {
      expect(harness.api.updateSlackTodoStatus).toHaveBeenCalledWith({
        todoId: 102,
        status: 'snoozed',
        until: 'today_18',
      });
    });

    // Open snooze menu and pick custom future time
    fireEvent.click(screen.getByRole('button', { name: '延后待办' }));
    fireEvent.click(screen.getByRole('menuitem', { name: /自定义时间/ }));
    const dtInput = screen.getByLabelText('自定义延后时间') as HTMLInputElement;
    const futureStr = '2099-05-01T10:30';
    fireEvent.change(dtInput, { target: { value: futureStr } });
    fireEvent.click(screen.getByRole('button', { name: '确认延后' }));

    await waitFor(() => {
      expect(harness.api.updateSlackTodoStatus).toHaveBeenCalledWith({
        todoId: 102,
        status: 'snoozed',
        until: String(new Date(futureStr).getTime()),
      });
    });
  });

  it('hydrates & syncs SQLite drafts across devices, streams AGY draft/summary separately, and passes tone presets', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let resolveDraftAssist:
        | ((value: { ok: true; text: string; model: string; durationMs: number }) => void)
        | null = null;
      let resolveSummaryAssist:
        | ((value: { ok: true; text: string; model: string; durationMs: number }) => void)
        | null = null;

      const assistSlackReply = vi.fn((input) => {
        if (input.action === 'summarize') {
          return new Promise<{ ok: true; text: string; model: string; durationMs: number }>(
            (resolve) => {
              resolveSummaryAssist = resolve;
            },
          );
        }
        return new Promise<{ ok: true; text: string; model: string; durationMs: number }>(
          (resolve) => {
            resolveDraftAssist = resolve;
          },
        );
      });

      const listSlackDrafts = vi.fn(async () => ({
        ok: true as const,
        drafts: [
          {
            todoId: 102,
            draftText: '从手机端同步过来的草稿',
            pickedMentions: [],
            updatedAt: Date.now() - 1000,
          },
        ],
      }));

      const harness = createMockDeskApi({ listSlackDrafts, assistSlackReply });

      render(
        <SlackInboxView
          api={harness.api}
          listenerState={CONNECTED_LISTENER}
          focusTodoId={null}
          onClearFocusTodo={vi.fn()}
          onCountsUpdated={vi.fn()}
          onListenerStateUpdated={vi.fn()}
          onNotify={vi.fn()}
        />,
      );

      // 1. Hydrates persisted SQLite draft on mount
      await waitFor(() => {
        expect(screen.getByLabelText('Slack 回复内容')).toHaveValue('从手机端同步过来的草稿');
      });

      // 2. Local edit triggers 400ms debounced saveSlackDraft
      const textarea = screen.getByLabelText('Slack 回复内容') as HTMLTextAreaElement;
      fireEvent.change(textarea, { target: { value: '桌面端补充了一句' } });
      expect(harness.api.saveSlackDraft).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(450);
      });
      expect(harness.api.saveSlackDraft).toHaveBeenCalledWith({
        todoId: 102,
        draftText: '桌面端补充了一句',
        pickedMentions: [],
      });

      // 3. Remote draft_updated updates textarea when not actively typing (blurred)
      textarea.blur();
      act(() => {
        harness.emitSlackEvent({
          type: 'draft_updated',
          todoId: 102,
          draft: {
            todoId: 102,
            draftText: '手机端刚刚修改的新草稿',
            pickedMentions: [],
            updatedAt: Date.now() + 5000,
          },
        });
      });
      expect(textarea.value).toBe('手机端刚刚修改的新草稿');

      // 4. AI 摘要 streams into local read-only summary card without overwriting composer
      fireEvent.click(screen.getByRole('button', { name: 'AI 摘要' }));
      await waitFor(() => {
        expect(assistSlackReply).toHaveBeenCalledWith(
          expect.objectContaining({ todoId: 102, action: 'summarize', draftText: '' }),
        );
      });
      const sumReqId = assistSlackReply.mock.calls.at(-1)?.[0]?.requestId;
      act(() => {
        harness.emitSlackEvent({
          type: 'assist_stream',
          todoId: 102,
          action: 'summarize',
          requestId: sumReqId,
          delta: '• 争论点：PR #42 边界处理',
          fullText: '• 争论点：PR #42 边界处理',
          done: false,
        });
      });
      expect(screen.getByLabelText('AI 线程摘要')).toHaveTextContent('• 争论点：PR #42 边界处理');
      expect(textarea.value).toBe('手机端刚刚修改的新草稿');

      resolveSummaryAssist!({
        ok: true,
        text: '• 争论点：PR #42 边界处理\n• 现状：待复核\n• 需拍板项：是否合并',
        model: 'gemini-4-hydrogen-low',
        durationMs: 420,
      });
      await waitFor(() => {
        expect(screen.getByLabelText('AI 线程摘要')).toHaveTextContent('• 需拍板项：是否合并');
      });
      expect(textarea.value).toBe('手机端刚刚修改的新草稿');

      // 5. Select tone preset ("简短确认") + trigger AGY 拟草稿 + stream tokens live into composer
      fireEvent.click(screen.getByRole('button', { name: '选择 AGY 回复语气' }));
      fireEvent.click(screen.getByRole('menuitemradio', { name: '简短确认' }));
      fireEvent.click(screen.getByRole('button', { name: 'AGY 拟草稿' }));

      await waitFor(() => {
        expect(assistSlackReply).toHaveBeenCalledWith(
          expect.objectContaining({
            todoId: 102,
            action: 'draft',
            tone: 'concise',
          }),
        );
      });
      const draftReqId = assistSlackReply.mock.calls.at(-1)?.[0]?.requestId;
      act(() => {
        harness.emitSlackEvent({
          type: 'assist_stream',
          todoId: 102,
          action: 'draft',
          requestId: draftReqId,
          delta: '收到，马上看',
          fullText: '收到，马上看',
          done: false,
        });
      });
      expect(screen.getByText('AI 生成中…')).toBeInTheDocument();
      expect(textarea.value).toBe('收到，马上看');

      resolveDraftAssist!({
        ok: true,
        text: '收到，马上看 PR #42。',
        model: 'gemini-4-hydrogen-low',
        durationMs: 600,
      });
      await waitFor(() => {
        expect(textarea.value).toBe('收到，马上看 PR #42。');
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('enforces mutual exclusion between AGY summary and composer assist, and aborts pre-flight summary if cancelled during context fetch', async () => {
    let resolveContext:
      | ((value: {
          ok: true;
          mode: 'thread';
          messages: { ts: string; time: string; senderName: string; text: string; isTarget: boolean }[];
        }) => void)
      | null = null;
    let resolveAssist:
      | ((value: { ok: true; text: string; model: string; durationMs: number }) => void)
      | null = null;

    const getSlackTodoContext = vi.fn(
      () =>
        new Promise<{
          ok: true;
          mode: 'thread';
          messages: { ts: string; time: string; senderName: string; text: string; isTarget: boolean }[];
        }>((resolve) => {
          resolveContext = resolve;
        }),
    );
    const assistSlackReply = vi.fn(
      () =>
        new Promise<{ ok: true; text: string; model: string; durationMs: number }>((resolve) => {
          resolveAssist = resolve;
        }),
    );
    const harness = createMockDeskApi({ getSlackTodoContext, assistSlackReply });

    render(
      <SlackInboxView
        api={harness.api}
        listenerState={CONNECTED_LISTENER}
        focusTodoId={null}
        onClearFocusTodo={vi.fn()}
        onCountsUpdated={vi.fn()}
        onListenerStateUpdated={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole('option', { name: /Bob/ })).toBeInTheDocument();
    });

    // 1. Trigger AI 摘要 while context fetch is pending -> composer actions are disabled
    const summaryBtn = screen.getByRole('button', { name: 'AI 摘要' });
    const draftBtn = screen.getByRole('button', { name: 'AGY 拟草稿' });
    fireEvent.click(summaryBtn);

    expect(screen.getByLabelText('AI 线程摘要')).toBeInTheDocument();
    expect(draftBtn).toBeDisabled();
    expect(screen.getByRole('button', { name: '选择 AGY 回复语气' })).toBeDisabled();

    // 2. Click 停止 during pre-flight context fetch -> exits streaming immediately and never calls assistSlackReply
    fireEvent.click(screen.getByRole('button', { name: '停止' }));
    expect(screen.queryByLabelText('AI 线程摘要')).not.toBeInTheDocument();
    expect(harness.api.cancelSlackReplyAssist).toHaveBeenCalledTimes(1);
    expect(draftBtn).not.toBeDisabled();

    await act(async () => {
      resolveContext!({
        ok: true,
        mode: 'thread',
        messages: [
          { ts: '1733300500.000200', time: '16:05', senderName: 'Bob', text: '方便看下 PR #42 吗？', isTarget: true },
        ],
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(assistSlackReply).not.toHaveBeenCalled();

    // 3. Reverse mutual exclusion: while AGY 拟草稿 is running, AI 摘要 is disabled
    fireEvent.click(draftBtn);
    await waitFor(() => {
      expect(assistSlackReply).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByRole('button', { name: 'AI 摘要' })).toBeDisabled();

    fireEvent.click(screen.getByRole('button', { name: 'AI 摘要' }));
    expect(assistSlackReply).toHaveBeenCalledTimes(1);

    resolveAssist!({
      ok: true,
      text: '好的，马上看。',
      model: 'gemini-4-hydrogen-low',
      durationMs: 300,
    });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'AI 摘要' })).not.toBeDisabled();
    });
  });

  it('aborts composer AGY draft pre-flight when cancelled during context fetch, opens non-image attachments, and toggles collapsible sidebar', async () => {
    let resolveContext: ((value: {
      ok: true;
      mode: 'thread';
      messages: { ts: string; time: string; senderName: string; text: string; isTarget: boolean }[];
    }) => void) | null = null;
    const getSlackTodoContext = vi.fn(
      () =>
        new Promise<{
          ok: true;
          mode: 'thread';
          messages: { ts: string; time: string; senderName: string; text: string; isTarget: boolean }[];
        }>((resolve) => {
          resolveContext = resolve;
        }),
    );
    const assistSlackReply = vi.fn(async () => ({
      ok: true as const,
      text: '不应被写入的草稿',
      model: 'gemini-4-hydrogen-low',
      durationMs: 200,
    }));
    const harness = createMockDeskApi({
      getSlackTodoContext,
      assistSlackReply,
      listSlackTodos: vi.fn(async (filter) => ({
        ok: true as const,
        counts: SAMPLE_SLACK_COUNTS,
        status: filter,
        items: [
          {
            ...SAMPLE_SLACK_TODOS[1]!,
            files: [
              {
                id: 'F_DOC_1',
                name: 'migration-plan.pdf',
                mimetype: 'application/pdf',
                size: 12_288,
                isImage: false,
              },
            ],
          },
        ],
      })),
    });

    render(
      <SlackInboxView
        api={harness.api}
        listenerState={CONNECTED_LISTENER}
        focusTodoId={null}
        onClearFocusTodo={vi.fn()}
        onCountsUpdated={vi.fn()}
        onListenerStateUpdated={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole('option', { name: /Bob/ })).toBeInTheDocument();
    });

    // 1. Clicking non-image attachment opens original Slack permalink
    const docBtn = screen.getByRole('button', { name: '打开附件 migration-plan.pdf' });
    fireEvent.click(docBtn);
    await waitFor(() => {
      expect(harness.api.openExternalUrl).toHaveBeenCalledWith(SAMPLE_SLACK_TODOS[1]!.permalink);
    });

    // 2. Collapsible sidebar toggle works for 960px layouts
    expect(screen.getByRole('complementary', { name: 'Slack 待办列表栏' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '折叠待办列表栏' }));
    expect(
      screen.queryByRole('complementary', { name: 'Slack 待办列表栏' }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '展开待办列表栏' }));
    expect(screen.getByRole('complementary', { name: 'Slack 待办列表栏' })).toBeInTheDocument();

    // 3. Cancel composer AGY draft while context is still fetching -> invalidates requestId & never calls assistSlackReply
    fireEvent.click(screen.getByRole('button', { name: 'AGY 拟草稿' }));
    const cancelBtn = await screen.findByRole('button', { name: /停止/ });
    fireEvent.click(cancelBtn);
    expect(harness.api.cancelSlackReplyAssist).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveContext?.({
        ok: true,
        mode: 'thread',
        messages: [
          { ts: '1733300500.000200', time: '16:05', senderName: 'Bob', text: '方便看下 PR #42 吗？', isTarget: true },
        ],
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(assistSlackReply).not.toHaveBeenCalled();
    const replyBox = screen.getByRole('region', { name: 'Slack 回复输入框' }).querySelector('textarea');
    expect(replyBox).toHaveValue('');
  });

  it('aggregates completed views by DM person / channel thread, auto-expands full conversation with highlighted archived records, and keeps pending un-collapsed', async () => {
    const now = Date.now();
    const pendingItems = [
      {
        ...SAMPLE_SLACK_TODOS[1]!,
        id: 201,
        channelId: 'D_BOB',
        senderName: 'Bob',
        messageTs: '1733300100.000100',
        displayText: '待处理私信 #1',
        status: 'pending' as const,
        messageCreatedAt: now - 120_000,
        updatedAt: now - 120_000,
      },
      {
        ...SAMPLE_SLACK_TODOS[1]!,
        id: 202,
        channelId: 'D_BOB',
        senderName: 'Bob',
        messageTs: '1733300200.000200',
        displayText: '待处理私信 #2',
        status: 'pending' as const,
        messageCreatedAt: now - 60_000,
        updatedAt: now - 60_000,
      },
    ];

    const doneItems = [
      // 3 DMs with Bob (one older than Slack context window, two inside context window)
      {
        ...SAMPLE_SLACK_TODOS[1]!,
        id: 301,
        channelId: 'D_BOB',
        channelName: 'Bob',
        senderId: 'U_BOB',
        senderName: 'Bob',
        messageTs: '1733300010.000100',
        threadTs: null,
        displayText: '最早的历史私信（超出 30 条窗口）',
        hasFiles: false,
        status: 'done' as const,
        messageCreatedAt: now - 300_000,
        updatedAt: now - 300_000,
      },
      {
        ...SAMPLE_SLACK_TODOS[1]!,
        id: 302,
        channelId: 'D_BOB',
        channelName: 'Bob',
        senderId: 'U_BOB',
        senderName: 'Bob',
        messageTs: '1733300020.000200',
        threadTs: null,
        displayText: '中间的私信记录',
        hasFiles: false,
        status: 'done' as const,
        messageCreatedAt: now - 200_000,
        updatedAt: now - 200_000,
      },
      {
        ...SAMPLE_SLACK_TODOS[1]!,
        id: 303,
        channelId: 'D_BOB',
        channelName: 'Bob',
        senderId: 'U_BOB',
        senderName: 'Bob',
        messageTs: '1733300030.000300',
        threadTs: null,
        displayText: '',
        hasFiles: true,
        status: 'done' as const,
        messageCreatedAt: now - 10_000,
        updatedAt: now - 10_000,
      },
      // 2 channel mentions in the same thread from Alice & Carol
      {
        ...SAMPLE_SLACK_TODOS[0]!,
        id: 401,
        channelId: 'C_ENG',
        channelName: 'engineering',
        senderId: 'U_ALICE',
        senderName: 'Alice',
        messageTs: '1733300100.000100',
        threadTs: '1733300100.000100',
        displayText: '线程问题首条消息',
        status: 'done' as const,
        messageCreatedAt: now - 90_000,
        updatedAt: now - 90_000,
      },
      {
        ...SAMPLE_SLACK_TODOS[0]!,
        id: 402,
        channelId: 'C_ENG',
        channelName: 'engineering',
        senderId: 'U_CAROL',
        senderName: 'Carol',
        messageTs: '1733300150.000200',
        threadTs: '1733300100.000100',
        displayText: '线程问题补充回复',
        status: 'done' as const,
        messageCreatedAt: now - 30_000,
        updatedAt: now - 30_000,
      },
    ];

    const listSlackTodos = vi.fn(async (filter) => ({
      ok: true as const,
      status: filter,
      counts: { pending: 2, snoozed: 0, replied: 0, done: 5, ignored: 0, total: 7 },
      items: filter === 'done' ? doneItems : pendingItems,
    }));

    const getSlackTodoContext = vi.fn(async (todoId: number) => {
      if (todoId === 303 || todoId === 301) {
        return {
          ok: true as const,
          mode: 'channel' as const,
          messages: [
            {
              ts: '1733300015.000150',
              time: '15:58',
              senderName: 'Me',
              text: '普通中间插话（未归档）',
              isTarget: false,
            },
            {
              ts: '1733300020.000200',
              time: '15:59',
              senderName: 'Bob',
              text: '中间的私信记录',
              isTarget: false,
            },
            {
              ts: '1733300030.000300',
              time: '16:00',
              senderName: 'Bob',
              text: '最新私信上下文正文',
              isTarget: todoId === 303,
            },
          ],
        };
      }
      return {
        ok: true as const,
        mode: 'thread' as const,
        messages: [
          {
            ts: '1733300100.000100',
            time: '16:01',
            senderName: 'Alice',
            text: '线程问题首条消息',
            isTarget: false,
          },
          {
            ts: '1733300150.000200',
            time: '16:02',
            senderName: 'Carol',
            text: '线程问题补充回复',
            isTarget: true,
          },
        ],
      };
    });

    const harness = createMockDeskApi({ listSlackTodos, getSlackTodoContext });

    render(
      <SlackInboxView
        api={harness.api}
        listenerState={CONNECTED_LISTENER}
        focusTodoId={null}
        onClearFocusTodo={vi.fn()}
        onCountsUpdated={vi.fn()}
        onListenerStateUpdated={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    // 1. Pending ALSO aggregates same-DM / same-thread items into 1 card, stays collapsed by default,
    // and clicking 标完成 resolves the entire thread atomically via batchUpdateSlackTodoStatus!
    await waitFor(() => {
      expect(screen.getAllByRole('option')).toHaveLength(1);
    });
    expect(screen.getByTestId('slack-cluster-count-badge')).toHaveTextContent('2 条');
    expect(getSlackTodoContext).not.toHaveBeenCalled();
    expect(screen.getByTestId('slack-aggregated-cluster-banner')).toHaveTextContent(
      '已按联系人聚合 2 条待处理消息 · 默认仅展示最新一条',
    );
    fireEvent.click(screen.getByRole('button', { name: /标完成/ }));
    await waitFor(() => {
      expect(harness.api.batchUpdateSlackTodoStatus).toHaveBeenCalledWith({
        todoIds: [201, 202],
        status: 'done',
      });
    });

    // 2. Switch to 已完成 -> 3 Bob DMs collapse into 1 card (`3 条`), 2 thread mentions collapse into 1 card (`2 条线程`)
    fireEvent.click(screen.getByRole('tab', { name: /已完成/ }));

    await waitFor(() => {
      expect(screen.getAllByRole('option')).toHaveLength(2);
    });

    const badges = screen.getAllByTestId('slack-cluster-count-badge');
    expect(badges.map((el) => el.textContent)).toEqual(['3 条', '2 条线程']);

    // DM card shows `(含附件)` preview fallback when text is empty & hasFiles is true
    const bobCard = screen.getByRole('option', { name: /Bob/ });
    expect(within(bobCard).getByText('(含附件)')).toBeInTheDocument();

    // Thread card shows multi-participant title `Carol 等 2 人`
    const threadCard = screen.getByRole('option', { name: /Carol 等 2 人/ });
    expect(threadCard).toBeInTheDocument();

    // Group headers show `1 个会话` with tooltip detailing session + message count
    const sidebar = screen.getByRole('complementary', { name: 'Slack 待办列表栏' });
    const sessionBadges = within(sidebar).getAllByText('1 个会话');
    expect(sessionBadges).toHaveLength(2);
    expect(sessionBadges[0]).toHaveAttribute('title', '1 个会话 · 3 条消息');
    expect(sessionBadges[1]).toHaveAttribute('title', '1 个会话 · 2 条消息');

    // 3. Context stays collapsed by default; clicking 查看私信上下文 expands on demand for newest representative (id 303)
    expect(getSlackTodoContext).not.toHaveBeenCalled();
    expect(screen.getByTestId('slack-aggregated-cluster-banner')).toHaveTextContent(
      '已按联系人聚合 3 条已完成消息 · 默认仅展示最新一条',
    );
    fireEvent.click(screen.getByRole('button', { name: /查看私信上下文/ }));
    await waitFor(() => {
      expect(getSlackTodoContext).toHaveBeenCalledWith(303);
      expect(screen.getByTestId('slack-aggregated-cluster-banner')).toHaveTextContent(
        '已按联系人聚合 3 条已完成消息',
      );
    });

    // Both archived messages present in Slack context are highlighted with data-slack-archived-message="true"
    const main = screen.getByRole('main');
    const highlightedRows = main.querySelectorAll('[data-slack-archived-message="true"]');
    expect(highlightedRows).toHaveLength(2);
    expect(screen.getByText('普通中间插话（未归档）')).toBeInTheDocument();

    // Older archived record outside Slack context window renders in 本地已归档历史记录 (1 条), collapsed by default
    const localHistory = screen.getByTestId('slack-local-archived-history');
    expect(within(localHistory).getByText('本地已归档历史记录 (1 条)')).toBeInTheDocument();
    expect(within(localHistory).queryByText('最早的历史私信（超出 30 条窗口）')).not.toBeInTheDocument();
    fireEvent.click(within(localHistory).getByRole('button', { name: /本地已归档历史记录/ }));
    expect(within(localHistory).getByText('最早的历史私信（超出 30 条窗口）')).toBeInTheDocument();

    // Clicking that older archived record selects id 301 while keeping Bob's cluster selected in sidebar
    fireEvent.click(within(localHistory).getByRole('button', { name: 'Bob' }));
    await waitFor(() => {
      expect(bobCard).toHaveAttribute('aria-selected', 'true');
    });

    // 4. Clicking the channel thread cluster stays collapsed until expanded, then highlights both archived items
    fireEvent.click(threadCard);
    expect(getSlackTodoContext).not.toHaveBeenCalledWith(402);
    fireEvent.click(screen.getByRole('button', { name: /查看线程上下文/ }));
    await waitFor(() => {
      expect(getSlackTodoContext).toHaveBeenCalledWith(402);
      expect(screen.getByTestId('slack-aggregated-cluster-banner')).toHaveTextContent(
        '已按线程聚合 2 条已完成消息',
      );
    });
    expect(main.querySelectorAll('[data-slack-archived-message="true"]')).toHaveLength(2);
    expect(screen.queryByTestId('slack-local-archived-history')).not.toBeInTheDocument();
  });

  it('falls back to full local archived history when on-demand context fetch fails in aggregated view', async () => {
    const now = Date.now();
    const doneItems = [
      {
        ...SAMPLE_SLACK_TODOS[1]!,
        id: 501,
        channelId: 'D_OFFLINE',
        senderName: 'Grace',
        messageTs: '1733300501.000100',
        displayText: '离线记录一',
        status: 'done' as const,
        messageCreatedAt: now - 60_000,
        updatedAt: now - 60_000,
      },
      {
        ...SAMPLE_SLACK_TODOS[1]!,
        id: 502,
        channelId: 'D_OFFLINE',
        senderName: 'Grace',
        messageTs: '1733300502.000200',
        displayText: '离线记录二',
        status: 'done' as const,
        messageCreatedAt: now - 10_000,
        updatedAt: now - 10_000,
      },
    ];
    const harness = createMockDeskApi({
      listSlackTodos: vi.fn(async (filter) => ({
        ok: true as const,
        status: filter,
        counts: { pending: 0, snoozed: 0, replied: 0, done: 2, ignored: 0, total: 2 },
        items: filter === 'done' ? doneItems : [],
      })),
      getSlackTodoContext: vi.fn(async () => ({
        ok: false as const,
        message: '网络连接不可用',
      })),
    });

    render(
      <SlackInboxView
        api={harness.api}
        listenerState={CONNECTED_LISTENER}
        focusTodoId={null}
        onClearFocusTodo={vi.fn()}
        onCountsUpdated={vi.fn()}
        onListenerStateUpdated={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: /已完成/ }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: /查看私信上下文/ })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: /查看私信上下文/ }));

    await waitFor(() => {
      expect(screen.getByText('网络连接不可用')).toBeInTheDocument();
      const localHistory = screen.getByTestId('slack-local-archived-history');
      expect(within(localHistory).getByText('本地已归档历史记录 (2 条)')).toBeInTheDocument();
      expect(within(localHistory).getByText('离线记录一')).toBeInTheDocument();
      expect(within(localHistory).getByText('离线记录二')).toBeInTheDocument();
    });
  });

  it('selects the previous Slack todo above (instead of jumping to the first) when completing the bottommost item', async () => {
    const now = Date.now();
    const baseTodo = SAMPLE_SLACK_TODOS[0]!;
    let pendingItems: SlackTodoItem[] = [
      {
        ...baseTodo,
        id: 701,
        source: 'dm',
        channelId: 'D_TOP',
        channelName: 'Alice',
        channelType: 'im',
        messageTs: '1733400300.000100',
        threadTs: null,
        senderId: 'U_ALICE',
        senderName: 'Alice',
        displayText: '第一条待办（最上面）',
        permalink: 'https://acme.slack.com/archives/D_TOP/p1733400300000100',
        status: 'pending',
        messageCreatedAt: now - 10_000,
        updatedAt: now - 10_000,
      },
      {
        ...baseTodo,
        id: 702,
        source: 'dm',
        channelId: 'D_MID',
        channelName: 'Bob',
        channelType: 'im',
        messageTs: '1733400200.000100',
        threadTs: null,
        senderId: 'U_BOB',
        senderName: 'Bob',
        displayText: '第二条待办（中间）',
        permalink: 'https://acme.slack.com/archives/D_MID/p1733400200000100',
        status: 'pending',
        messageCreatedAt: now - 20_000,
        updatedAt: now - 20_000,
      },
      {
        ...baseTodo,
        id: 703,
        source: 'dm',
        channelId: 'D_BOT',
        channelName: 'Carol',
        channelType: 'im',
        messageTs: '1733400100.000100',
        threadTs: null,
        senderId: 'U_CAROL',
        senderName: 'Carol',
        displayText: '第三条待办（最下面）',
        permalink: 'https://acme.slack.com/archives/D_BOT/p1733400100000100',
        status: 'pending',
        messageCreatedAt: now - 30_000,
        updatedAt: now - 30_000,
      },
    ];

    const buildCounts = () => ({
      pending: pendingItems.length,
      snoozed: 0,
      replied: 0,
      done: 3 - pendingItems.length,
      ignored: 0,
      total: 3,
    });

    const harness = createMockDeskApi({
      listSlackTodos: vi.fn(async (filter) => ({
        ok: true as const,
        status: filter,
        counts: buildCounts(),
        items: filter === 'pending' ? pendingItems : [],
      })),
      updateSlackTodoStatus: vi.fn(async ({ todoId }) => {
        pendingItems = pendingItems.filter((item) => item.id !== todoId);
        return {
          ok: true as const,
          todoId,
          status: 'done' as const,
          counts: buildCounts(),
        };
      }),
    });

    render(
      <SlackInboxView
        api={harness.api}
        listenerState={CONNECTED_LISTENER}
        focusTodoId={null}
        onClearFocusTodo={vi.fn()}
        onCountsUpdated={vi.fn()}
        onListenerStateUpdated={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getAllByRole('option')).toHaveLength(3);
    });

    // Select the bottommost item (Carol, id 703)
    fireEvent.click(screen.getByRole('option', { name: /Carol/ }));
    expect(screen.getByRole('option', { name: /Carol/ })).toHaveAttribute('aria-selected', 'true');

    // Mark Carol done -> must select Bob (the item directly above), NOT Alice (the first item)!
    fireEvent.click(screen.getByRole('button', { name: /标完成/ }));
    await waitFor(() => {
      expect(screen.getAllByRole('option')).toHaveLength(2);
      expect(screen.getByRole('option', { name: /Bob/ })).toHaveAttribute('aria-selected', 'true');
      expect(screen.getByRole('option', { name: /Alice/ })).toHaveAttribute(
        'aria-selected',
        'false',
      );
    });

    // Mark Bob done -> steps up to Alice cleanly
    fireEvent.click(screen.getByRole('button', { name: /标完成/ }));
    await waitFor(() => {
      expect(screen.getAllByRole('option')).toHaveLength(1);
      expect(screen.getByRole('option', { name: /Alice/ })).toHaveAttribute('aria-selected', 'true');
    });
  });
});
