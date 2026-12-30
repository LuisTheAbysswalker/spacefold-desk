// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  LocalImChat,
  LocalImMessage,
  LocalImSessionRuntime,
  LocalImTopic,
} from '../../../shared/local-im-types';
import type { SlackListenerState, SlackTodoItem } from '../../../shared/types';
import { createMockDeskApi, SAMPLE_SLACK_TODOS } from '../../__tests__/mockApi';
import { UnifiedMessagesView } from './UnifiedMessagesView';

const CONNECTED_LISTENER: SlackListenerState = {
  status: 'connected',
  connectedSince: Date.now() - 10_000,
  userLabel: 'dev',
  team: 'Demo Workspace',
  lastEventAt: Date.now(),
};

const SAMPLE_CHATS: readonly LocalImChat[] = [
  {
    id: 'assistant:main',
    kind: 'dm',
    title: '主助手',
    subtitle: '通用 AI 助手',
    folder: 'chats',
    pinnedRank: 100,
    mutedUntil: null,
    unreadCount: 1,
    readSeq: 1,
    lastSeq: 2,
    lastMessagePreview: '已整理今日待办清单',
    lastMessageAt: '2026-12-25T08:00:00.000Z',
    isRunning: false,
    hasPendingApproval: false,
    createdAt: '2026-12-25T07:00:00.000Z',
    updatedAt: '2026-12-25T08:00:00.000Z',
  },
  {
    id: 'forum:engineering',
    kind: 'forum',
    title: '工程交付',
    subtitle: 'PR 协作与部署跟进',
    folder: 'topics',
    pinnedRank: 90,
    mutedUntil: null,
    unreadCount: 0,
    readSeq: 1,
    lastSeq: 1,
    lastMessagePreview: 'PR #42 评审同步',
    lastMessageAt: '2026-12-25T07:50:00.000Z',
    isRunning: false,
    hasPendingApproval: false,
    topicCount: 1,
    openTopicCount: 1,
    createdAt: '2026-12-25T07:00:00.000Z',
    updatedAt: '2026-12-25T07:50:00.000Z',
  },
];

const SAMPLE_ENGINEERING_TOPICS: readonly LocalImTopic[] = [
  {
    id: 'topic-eng-1',
    chatId: 'forum:engineering',
    title: 'PR #42 · Auth Fix',
    status: 'open',
    pinnedRank: 0,
    sessionKey: 'sess:eng:1',
    unreadCount: 0,
    readSeq: 1,
    lastSeq: 1,
    lastMessagePreview: '来自 Slack 的转交卡片',
    lastMessageAt: '2026-12-25T08:05:00.000Z',
    isRunning: false,
    hasPendingApproval: false,
    createdAt: '2026-12-25T08:05:00.000Z',
    updatedAt: '2026-12-25T08:05:00.000Z',
  },
];

const SAMPLE_SESSION: LocalImSessionRuntime = {
  sessionKey: 'sess:main',
  backend: 'antigravity',
  model: 'gemini-4-neon',
  effort: 'medium',
  workspacePath: '/workspace/demo',
  status: 'idle',
  approvalState: 'none',
  availableBackends: ['antigravity'],
  availableModels: {
    antigravity: [{ slug: 'gemini-4-neon', label: 'Gemini 4 Neon' }],
    codex: [],
  },
  availableEfforts: {
    antigravity: ['low', 'medium', 'high'],
    codex: [],
  },
  cdAllowedRoots: ['/workspace'],
};

const SAMPLE_IM_MESSAGES: readonly LocalImMessage[] = [
  {
    id: 'msg-im-1',
    seq: 1,
    chatId: 'assistant:main',
    topicId: null,
    senderRole: 'assistant',
    senderName: '主助手',
    msgKind: 'text',
    textMd: '你好，有什么可以帮你处理？',
    attachments: [],
    reactionState: 'done',
    status: 'final',
    createdAt: '2026-12-25T08:00:00.000Z',
  },
];

afterEach(() => {
  cleanup();
  window.localStorage.clear();
});

describe('UnifiedMessagesView', () => {
  it('renders single-tree Slack 待办 in 全部, switches to Slack filter & panes, shows 自动化托管 badge, and executes 1-click 转交 IM jump', async () => {
    const harness = createMockDeskApi();
    const onNotify = vi.fn();

    vi.mocked(harness.api.im.listChats).mockResolvedValue({
      ok: true,
      latestPts: 2,
      chats: [...SAMPLE_CHATS],
    });
    vi.mocked(harness.api.im.listTopics).mockResolvedValue({
      ok: true,
      topics: [...SAMPLE_ENGINEERING_TOPICS],
    });
    vi.mocked(harness.api.im.getMessages).mockImplementation(async (input) => ({
      ok: true,
      hasMore: false,
      latestPts: 2,
      session: SAMPLE_SESSION,
      messages:
        input.chatId === 'forum:engineering'
          ? [
              {
                id: 'msg-handoff-eng',
                seq: 1,
                chatId: 'forum:engineering',
                topicId: input.topicId ?? 'topic-eng-1',
                senderRole: 'assistant',
                senderName: '工程交付',
                msgKind: 'text',
                textMd: '已收到来自 Slack 的工程转交，正在分析迁移窗口。',
                attachments: [],
                reactionState: 'done',
                status: 'final',
                createdAt: '2026-12-25T08:06:00.000Z',
              },
            ]
          : [...SAMPLE_IM_MESSAGES],
    }));
    vi.mocked(harness.api.im.getManagedSlackChannels).mockResolvedValue({
      ok: true,
      channels: [
        {
          channelId: SAMPLE_SLACK_TODOS[0]!.channelId,
          reason: 'engineering_handoff',
          sourceId: 'repo-demo',
          sourceName: 'demo-org/service-api',
          suppressInboxNotifications: true,
        },
      ],
      updatedAt: '2026-12-25T08:00:00.000Z',
    });
    vi.mocked(harness.api.im.handoffSlackTodo).mockResolvedValue({
      ok: true,
      chatId: 'forum:engineering',
      topicId: 'topic-eng-1',
      messageId: 'msg-handoff-eng',
      createdTopic: true,
    });

    render(
      <UnifiedMessagesView
        api={harness.api}
        isActive
        listenerState={CONNECTED_LISTENER}
        focusTodoId={null}
        onClearFocusTodo={vi.fn()}
        onCountsUpdated={vi.fn()}
        onListenerStateUpdated={vi.fn()}
        imFocusTarget={null}
        onClearImFocusTarget={vi.fn()}
        onNotify={onNotify}
      />,
    );

    // 1. In `全部`, both Agent IM (`主助手`, `工程交付`) AND collapsible `Slack 待办` live in ONE sidebar,
    // and `Slack 待办` defaults collapsed so pending threads stay calm until expanded on demand
    const sidebar = screen.getByRole('region', { name: '会话列表' });
    await waitFor(() => {
      expect(within(sidebar).getByText('主助手')).toBeInTheDocument();
      expect(within(sidebar).getByText('工程交付')).toBeInTheDocument();
      expect(screen.getByTestId('unified-slack-tree-group')).toBeInTheDocument();
    });
    const slackTree = screen.getByTestId('unified-slack-tree-group');
    const slackTreeToggle = within(slackTree).getByRole('button', { name: /^Slack 待办/ });
    expect(slackTreeToggle).toHaveAttribute('aria-expanded', 'false');
    expect(within(slackTree).queryByText('Alice')).not.toBeInTheDocument();

    // Expand Slack 待办 on click -> shows aggregated pending rows
    fireEvent.click(slackTreeToggle);
    expect(slackTreeToggle).toHaveAttribute('aria-expanded', 'true');
    expect(within(slackTree).getByText('Alice')).toBeInTheDocument();
    expect(within(slackTree).getByText('Bob')).toBeInTheDocument();

    // Verify 5 unified folder tabs: 全部 | 对话 | 专题 | Slack | 推送
    const folderTabs = screen.getByRole('tablist', { name: '消息中心分组' });
    expect(within(folderTabs).getByRole('tab', { name: /全部/ })).toBeInTheDocument();
    expect(within(folderTabs).getByRole('tab', { name: /对话/ })).toBeInTheDocument();
    expect(within(folderTabs).getByRole('tab', { name: /专题/ })).toBeInTheDocument();
    expect(within(folderTabs).getByRole('tab', { name: /Slack/ })).toBeInTheDocument();
    expect(within(folderTabs).getByRole('tab', { name: /推送/ })).toBeInTheDocument();

    // 2. Clicking a Slack todo switches the right pane to Slack and shows 自动化托管 badge for managed channel
    fireEvent.click(within(slackTree).getByRole('button', { name: /Alice/ }));
    await waitFor(() => {
      expect(screen.getByRole('main')).toHaveAttribute('data-active-pane', 'slack');
      expect(screen.getByRole('region', { name: 'Slack 回复输入框' })).toBeInTheDocument();
      expect(screen.getByText('自动化托管')).toBeInTheDocument();
    });
    expect(screen.getByText('自动化托管')).toHaveAttribute(
      'title',
      '自动化托管 · demo-org/service-api',
    );

    // 3. Clicking `Slack` filter tab swaps sidebar body cleanly to full Slack status tabs + SlackTodoSidebar (zero double sidebar)
    fireEvent.click(within(folderTabs).getByRole('tab', { name: /Slack/ }));
    await waitFor(() => {
      expect(screen.getByRole('tablist', { name: 'Slack 待办分组' })).toBeInTheDocument();
      expect(screen.getByRole('complementary', { name: 'Slack 待办列表栏' })).toBeInTheDocument();
    });
    expect(screen.queryByTestId('unified-slack-tree-group')).not.toBeInTheDocument();

    // 4. 1-click `转交 IM` -> `转交工程交付` invokes handoffSlackTodo and jumps right pane to Agent IM thread
    fireEvent.click(screen.getByRole('button', { name: '转交 IM' }));
    const handoffMenu = screen.getByRole('menu', { name: '转交至 Agent IM' });
    fireEvent.click(within(handoffMenu).getByRole('menuitem', { name: /转交工程交付/ }));

    await waitFor(() => {
      expect(harness.api.im.handoffSlackTodo).toHaveBeenCalledWith(
        expect.objectContaining({
          target: 'engineering',
          channelId: SAMPLE_SLACK_TODOS[0]!.channelId,
          channelName: SAMPLE_SLACK_TODOS[0]!.channelName,
          messageTs: SAMPLE_SLACK_TODOS[0]!.messageTs,
          senderName: 'Alice',
          autoRun: true,
        }),
      );
      expect(screen.getByRole('main')).toHaveAttribute('data-active-pane', 'im');
      expect(
        screen.getByText('已收到来自 Slack 的工程转交，正在分析迁移窗口。'),
      ).toBeInTheDocument();
    });
    expect(onNotify).toHaveBeenCalledWith(
      expect.stringContaining('已转交至 Agent IM（工程交付'),
      'emerald',
    );
  });

  it('keeps Slack 待办 fully usable when local-im-agent is offline (independent degradation)', async () => {
    const harness = createMockDeskApi();
    vi.mocked(harness.api.im.getStatus).mockResolvedValue({
      connected: false,
      enabled: true,
      url: 'http://127.0.0.1:3890',
      hasToken: false,
      version: null,
      latestPts: 0,
      unreadTotal: 0,
      activeRunsCount: 0,
      error: 'ECONNREFUSED',
    });
    vi.mocked(harness.api.im.listChats).mockResolvedValue({
      ok: false,
      message: '连接 Agent IM 失败',
      statusCode: 503,
    });

    render(
      <UnifiedMessagesView
        api={harness.api}
        isActive
        listenerState={CONNECTED_LISTENER}
        focusTodoId={null}
        onClearFocusTodo={vi.fn()}
        onCountsUpdated={vi.fn()}
        onListenerStateUpdated={vi.fn()}
        imFocusTarget={null}
        onClearImFocusTarget={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    // Even while Agent IM is offline, Slack 待办 tree renders in sidebar with inline notice
    await waitFor(() => {
      expect(screen.getByTestId('unified-slack-tree-group')).toBeInTheDocument();
      expect(screen.getByText(/Agent IM 引擎暂未连接/)).toBeInTheDocument();
    });

    // Clicking Slack 待办 expands it, then clicking a todo immediately opens Slack thread & reply composer (not locked out!)
    const slackTree = screen.getByTestId('unified-slack-tree-group');
    fireEvent.click(within(slackTree).getByRole('button', { name: /^Slack 待办/ }));
    fireEvent.click(within(slackTree).getByRole('button', { name: /Bob/ }));
    await waitFor(() => {
      expect(screen.getByRole('main')).toHaveAttribute('data-active-pane', 'slack');
      expect(screen.getByRole('region', { name: 'Slack 回复输入框' })).toBeInTheDocument();
    });
    // 转交 IM is cleanly disabled while IM engine is disconnected
    expect(screen.getByRole('button', { name: '转交 IM' })).toBeDisabled();
  });

  it('aggregates Slack views by DM/thread in UnifiedMessagesView and expands context on demand with archived highlights', async () => {
    const now = Date.now();
    const doneTodos = [
      {
        ...SAMPLE_SLACK_TODOS[1]!,
        id: 601,
        channelId: 'D_BOB',
        channelName: 'Bob',
        senderName: 'Bob',
        messageTs: '1733300601.000100',
        displayText: '已完成私信 A',
        status: 'done' as const,
        messageCreatedAt: now - 120_000,
        updatedAt: now - 120_000,
      },
      {
        ...SAMPLE_SLACK_TODOS[1]!,
        id: 602,
        channelId: 'D_BOB',
        channelName: 'Bob',
        senderName: 'Bob',
        messageTs: '1733300602.000200',
        displayText: '已完成私信 B',
        status: 'done' as const,
        messageCreatedAt: now - 20_000,
        updatedAt: now - 20_000,
      },
      {
        ...SAMPLE_SLACK_TODOS[0]!,
        id: 603,
        channelId: 'C_ENG',
        channelName: 'engineering',
        senderName: 'Alice',
        messageTs: '1733300700.000100',
        threadTs: '1733300700.000100',
        displayText: '线程消息 1',
        status: 'done' as const,
        messageCreatedAt: now - 80_000,
        updatedAt: now - 80_000,
      },
      {
        ...SAMPLE_SLACK_TODOS[0]!,
        id: 604,
        channelId: 'C_ENG',
        channelName: 'engineering',
        senderName: 'Dave',
        messageTs: '1733300710.000200',
        threadTs: '1733300700.000100',
        displayText: '线程消息 2',
        status: 'done' as const,
        messageCreatedAt: now - 40_000,
        updatedAt: now - 40_000,
      },
    ];

    const getSlackTodoContext = vi.fn(async (todoId: number) => {
      if (todoId === 602) {
        return {
          ok: true as const,
          mode: 'channel' as const,
          messages: [
            {
              ts: '1733300601.000100',
              time: '16:10',
              senderName: 'Bob',
              text: '已完成私信 A',
              isTarget: false,
            },
            {
              ts: '1733300602.000200',
              time: '16:12',
              senderName: 'Bob',
              text: '已完成私信 B',
              isTarget: true,
            },
          ],
        };
      }
      return {
        ok: true as const,
        mode: 'thread' as const,
        messages: [
          {
            ts: '1733300700.000100',
            time: '16:15',
            senderName: 'Alice',
            text: '线程消息 1',
            isTarget: false,
          },
          {
            ts: '1733300710.000200',
            time: '16:16',
            senderName: 'Dave',
            text: '线程消息 2',
            isTarget: true,
          },
        ],
      };
    });

    const harness = createMockDeskApi({
      listSlackTodos: vi.fn(async (filter) => ({
        ok: true as const,
        status: filter,
        counts: { pending: 2, snoozed: 0, replied: 0, done: 4, ignored: 0, total: 6 },
        items: filter === 'done' ? doneTodos : [...SAMPLE_SLACK_TODOS],
      })),
      getSlackTodoContext,
    });

    render(
      <UnifiedMessagesView
        api={harness.api}
        isActive
        listenerState={CONNECTED_LISTENER}
        focusTodoId={null}
        onClearFocusTodo={vi.fn()}
        onCountsUpdated={vi.fn()}
        onListenerStateUpdated={vi.fn()}
        imFocusTarget={null}
        onClearImFocusTarget={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    const folderTabs = screen.getByRole('tablist', { name: '消息中心分组' });
    fireEvent.click(within(folderTabs).getByRole('tab', { name: /Slack/ }));

    await waitFor(() => {
      expect(screen.getByRole('tablist', { name: 'Slack 待办分组' })).toBeInTheDocument();
      expect(screen.getAllByRole('option')).toHaveLength(2);
    });
    expect(getSlackTodoContext).not.toHaveBeenCalled();

    // Switch Slack sub-tab to 已完成
    const slackTabs = screen.getByRole('tablist', { name: 'Slack 待办分组' });
    fireEvent.click(within(slackTabs).getByRole('tab', { name: /已完成/ }));

    await waitFor(() => {
      const badges = screen.getAllByTestId('slack-cluster-count-badge');
      expect(badges.map((el) => el.textContent)).toEqual(['2 条', '2 条线程']);
    });

    // Default collapsed: does NOT auto-fetch context; shows latest message + calm banner
    expect(getSlackTodoContext).not.toHaveBeenCalled();
    expect(screen.getByTestId('slack-aggregated-cluster-banner')).toHaveTextContent(
      '已按联系人聚合 2 条已完成消息 · 默认仅展示最新一条',
    );

    // Click to expand context on demand for DM cluster (id 602) with highlighted archived messages
    fireEvent.click(screen.getByRole('button', { name: /查看私信上下文/ }));
    await waitFor(() => {
      expect(getSlackTodoContext).toHaveBeenCalledWith(602);
      expect(screen.getByTestId('slack-aggregated-cluster-banner')).toHaveTextContent(
        '已按联系人聚合 2 条已完成消息',
      );
    });
    const main = screen.getByRole('main');
    expect(main.querySelectorAll('[data-slack-archived-message="true"]')).toHaveLength(2);

    // Click thread cluster card -> stays collapsed until clicked, then expands thread conversation & highlights both items
    fireEvent.click(screen.getByRole('option', { name: /Dave 等 2 人/ }));
    expect(getSlackTodoContext).not.toHaveBeenCalledWith(604);
    fireEvent.click(screen.getByRole('button', { name: /查看线程上下文/ }));
    await waitFor(() => {
      expect(getSlackTodoContext).toHaveBeenCalledWith(604);
      expect(screen.getByTestId('slack-aggregated-cluster-banner')).toHaveTextContent(
        '已按线程聚合 2 条已完成消息',
      );
    });
    expect(main.querySelectorAll('[data-slack-archived-message="true"]')).toHaveLength(2);
  });

  it('follows flat visual order in 全部 Slack 待办 tree so completing bottom item selects the row directly above', async () => {
    const now = Date.now();
    const baseTodo = SAMPLE_SLACK_TODOS[0]!;
    // Deliberately put newest & oldest in the same channel (#alpha) with #beta in between:
    // Flat order in `全部` tree: [801 (#alpha newest), 802 (#beta middle), 803 (#alpha oldest)]
    // Channel-grouped order would be [#alpha: 801, 803] then [#beta: 802].
    let pendingItems: SlackTodoItem[] = [
      {
        ...baseTodo,
        id: 801,
        source: 'mention',
        channelId: 'C_ALPHA',
        channelName: 'alpha',
        channelType: 'channel',
        messageTs: '1733500300.000100',
        threadTs: null,
        senderId: 'U_A',
        senderName: 'Alice',
        displayText: 'Alpha 最新消息',
        permalink: 'https://acme.slack.com/archives/C_ALPHA/p1733500300000100',
        status: 'pending',
        messageCreatedAt: now - 10_000,
        updatedAt: now - 10_000,
      },
      {
        ...baseTodo,
        id: 802,
        source: 'mention',
        channelId: 'C_BETA',
        channelName: 'beta',
        channelType: 'channel',
        messageTs: '1733500200.000100',
        threadTs: null,
        senderId: 'U_B',
        senderName: 'Bob',
        displayText: 'Beta 中间消息',
        permalink: 'https://acme.slack.com/archives/C_BETA/p1733500200000100',
        status: 'pending',
        messageCreatedAt: now - 20_000,
        updatedAt: now - 20_000,
      },
      {
        ...baseTodo,
        id: 803,
        source: 'mention',
        channelId: 'C_ALPHA',
        channelName: 'alpha',
        channelType: 'channel',
        messageTs: '1733500100.000100',
        threadTs: null,
        senderId: 'U_C',
        senderName: 'Carol',
        displayText: 'Alpha 最下面消息',
        permalink: 'https://acme.slack.com/archives/C_ALPHA/p1733500100000100',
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
    vi.mocked(harness.api.im.listChats).mockResolvedValue({
      ok: true,
      latestPts: 2,
      chats: [...SAMPLE_CHATS],
    });
    vi.mocked(harness.api.im.listTopics).mockResolvedValue({
      ok: true,
      topics: [...SAMPLE_ENGINEERING_TOPICS],
    });
    vi.mocked(harness.api.im.getMessages).mockResolvedValue({
      ok: true,
      latestPts: 2,
      messages: [...SAMPLE_IM_MESSAGES],
      session: SAMPLE_SESSION,
      hasMore: false,
    });

    render(
      <UnifiedMessagesView
        api={harness.api}
        isActive
        listenerState={CONNECTED_LISTENER}
        focusTodoId={null}
        onClearFocusTodo={vi.fn()}
        onCountsUpdated={vi.fn()}
        onListenerStateUpdated={vi.fn()}
        imFocusTarget={null}
        onClearImFocusTarget={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    const slackTree = await screen.findByTestId('unified-slack-tree-group');
    fireEvent.click(within(slackTree).getByRole('button', { name: /^Slack 待办/ }));

    // Select the bottommost row in `全部` tree (Carol, id 803)
    const carolRow = await within(slackTree).findByRole('button', { name: /Carol/ });
    fireEvent.click(carolRow);
    await waitFor(() => {
      expect(carolRow).toHaveAttribute('aria-current', 'true');
    });

    // Complete Carol -> must select Bob (802, directly above in flat `全部` tree), NOT Alice (801)!
    fireEvent.click(screen.getByRole('button', { name: /标完成/ }));
    await waitFor(() => {
      const bobRow = within(slackTree).getByRole('button', { name: /Bob/ });
      expect(bobRow).toHaveAttribute('aria-current', 'true');
      expect(within(slackTree).getByRole('button', { name: /Alice/ })).not.toHaveAttribute(
        'aria-current',
        'true',
      );
    });
  });
});
