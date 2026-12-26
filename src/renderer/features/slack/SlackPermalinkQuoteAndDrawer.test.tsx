// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  LocalImChat,
  LocalImMessage,
  LocalImSessionRuntime,
} from '../../../shared/local-im-types';
import { parseSlackPermalink } from '../../../shared/slack-permalink';
import type {
  SlackListenerState,
  SlackReplyByLinkResult,
} from '../../../shared/types';
import { createMockDeskApi, SAMPLE_SLACK_TODOS } from '../../__tests__/mockApi';
import { UnifiedMessagesView } from '../messages/UnifiedMessagesView';
import {
  SlackPermalinkQuoteCards,
  clearSlackPermalinkQuoteCacheForTest,
} from './SlackPermalinkQuoteCards';
import { SlackPermalinkThreadDrawer } from './SlackPermalinkThreadDrawer';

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
    lastSeq: 1,
    lastMessagePreview: 'PR #1830 已自动请求合并',
    lastMessageAt: '2026-12-26T05:24:00.000Z',
    isRunning: false,
    hasPendingApproval: false,
    createdAt: '2026-12-26T05:00:00.000Z',
    updatedAt: '2026-12-26T05:24:00.000Z',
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

afterEach(() => {
  cleanup();
  clearSlackPermalinkQuoteCacheForTest();
  window.localStorage.clear();
});

describe('SlackPermalinkQuoteCards', () => {
  it('renders a Slack-style quote card, supports in-app jump click, and keeps corner external button isolated', async () => {
    const url =
      'https://acme.slack.com/archives/C01ENG001/p1798261315870959?thread_ts=1798260281.003499&cid=C01ENG001';
    const parsed = parseSlackPermalink(url)!;
    const resolveSlackPermalink = vi.fn(async () => ({
      ok: true as const,
      preview: {
        permalink: parsed.permalink,
        channelId: 'C01ENG001',
        channelName: 'release-ops',
        channelType: 'channel' as const,
        messageTs: '1798261315.870959',
        threadTs: '1798260281.003499',
        isThreadReply: true,
        senderName: 'Alice',
        senderAvatarUrl: null,
        text: '@release-bot merge',
        time: '13:01',
        replyCount: 3,
        matchingTodoId: null,
        matchingTodoStatus: null,
      },
    }));
    const harness = createMockDeskApi({ resolveSlackPermalink });
    const onOpenInApp = vi.fn();
    const onOpenExternalUrl = vi.fn();

    render(
      <SlackPermalinkQuoteCards
        api={harness.api}
        permalinks={[parsed]}
        onOpenInApp={onOpenInApp}
        onOpenExternalUrl={onOpenExternalUrl}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('slack-permalink-quote-card')).toBeInTheDocument();
    });

    expect(screen.getByText('Alice')).toBeInTheDocument();
    expect(screen.getByText(/来自 #release-ops 的线程/)).toBeInTheDocument();
    expect(screen.getByText(/3 条回复/)).toBeInTheDocument();
    expect(screen.getByText('打开线程')).toBeInTheDocument();

    // Clicking corner external button opens externally WITHOUT triggering card in-app handler
    fireEvent.click(screen.getByRole('button', { name: '在 Slack 打开原消息' }));
    expect(onOpenExternalUrl).toHaveBeenCalledWith(parsed.permalink);
    expect(onOpenInApp).not.toHaveBeenCalled();

    // Clicking card body triggers in-app jump with loaded preview
    fireEvent.click(screen.getByTestId('slack-permalink-quote-card'));
    expect(onOpenInApp).toHaveBeenCalledTimes(1);
    expect(onOpenInApp.mock.calls[0]?.[0]).toBe(parsed.permalink);
  });

  it('renders a clean clickable fallback card when Slack preview fails', async () => {
    const parsed = parseSlackPermalink(
      'https://acme.slack.com/archives/C01ENG009/p1798261315870959',
    )!;
    const harness = createMockDeskApi({
      resolveSlackPermalink: vi.fn(async () => ({
        ok: false as const,
        code: 'unconfigured' as const,
        message: '未配置有效的 SLACK_USER_TOKEN',
      })),
    });
    const onOpenInApp = vi.fn();
    const onOpenExternalUrl = vi.fn();

    render(
      <SlackPermalinkQuoteCards
        api={harness.api}
        permalinks={[parsed]}
        onOpenInApp={onOpenInApp}
        onOpenExternalUrl={onOpenExternalUrl}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('slack-permalink-quote-fallback')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId('slack-permalink-quote-fallback'));
    expect(onOpenExternalUrl).toHaveBeenCalledWith(parsed.permalink);
  });
});

describe('SlackPermalinkThreadDrawer', () => {
  it('loads thread messages, highlights target message, and enforces confirmed + single-flight quick reply', async () => {
    const parsed = parseSlackPermalink(
      'https://acme.slack.com/archives/C01OPS001/p1798261315870959?thread_ts=1798260281.003499&cid=C01OPS001',
    )!;

    let resolveReply: ((res: SlackReplyByLinkResult) => void) | null = null;
    const replySlackThreadByLink = vi.fn(
      () =>
        new Promise<SlackReplyByLinkResult>((resolve) => {
          resolveReply = resolve;
        }),
    );
    const getSlackThreadByLink = vi.fn(async () => ({
      ok: true as const,
      permalink: parsed.permalink,
      channelId: 'C01OPS001',
      channelName: 'release-ops',
      channelType: 'channel' as const,
      messageTs: '1798261315.870959',
      threadTs: '1798260281.003499',
      mode: 'thread' as const,
      messages: [
        {
          ts: '1798260281.003499',
          time: '12:44',
          senderName: 'Alice',
          text: 'Please review PR #1830',
          isTarget: false,
        },
        {
          ts: '1798261315.870959',
          time: '13:01',
          senderName: 'ReviewBot',
          text: 'Blocking: none. Ready to merge.',
          isTarget: true,
        },
      ],
      matchingTodoId: null,
      matchingTodoStatus: null,
    }));

    const harness = createMockDeskApi({ getSlackThreadByLink, replySlackThreadByLink });
    const onClose = vi.fn();
    const onNotify = vi.fn();

    render(
      <SlackPermalinkThreadDrawer
        api={harness.api}
        target={parsed}
        onClose={onClose}
        onNavigatePermalink={vi.fn()}
        onOpenExternalUrl={vi.fn()}
        onNotify={onNotify}
      />,
    );

    const drawer = screen.getByTestId('slack-permalink-thread-drawer');
    await waitFor(() => {
      expect(within(drawer).getByText('Blocking: none. Ready to merge.')).toBeInTheDocument();
    });

    expect(drawer.querySelector('[data-slack-drawer-target="true"]')).not.toBeNull();

    const textarea = within(drawer).getByLabelText('回复该 Slack 线程');
    fireEvent.change(textarea, { target: { value: '@ReviewBot merge' } });

    const sendBtn = within(drawer).getByRole('button', { name: '发送回复' });
    fireEvent.click(sendBtn);
    fireEvent.click(sendBtn); // Double-click ignored while in-flight

    expect(replySlackThreadByLink).toHaveBeenCalledTimes(1);
    expect(replySlackThreadByLink).toHaveBeenCalledWith({
      channelId: 'C01OPS001',
      channelType: 'channel',
      messageTs: '1798261315.870959',
      threadTs: '1798260281.003499',
      text: '@ReviewBot merge',
      sendToMainChannel: false,
      confirmed: true,
    });

    resolveReply!({ ok: true, ts: '1798261400.000100', message: '已回复到 Slack 线程' });
    await waitFor(() => {
      expect(textarea).toHaveValue('');
      expect(getSlackThreadByLink).toHaveBeenCalledTimes(2);
    });
  });
});

describe('UnifiedMessagesView Slack permalink cards and in-app jump routing', () => {
  it('strips redundant link wrapper in IM bubble and opens Slack Thread Drawer when not in Todo Inbox', async () => {
    const managedUrl =
      'https://acme.slack.com/archives/C01MANAGED1/p1798261315870959?thread_ts=1798260281.003499&cid=C01MANAGED1';
    const imMessages: readonly LocalImMessage[] = [
      {
        id: 'msg-im-quote-1',
        seq: 1,
        chatId: 'assistant:main',
        topicId: null,
        senderRole: 'assistant',
        senderName: '主助手',
        msgKind: 'text',
        textMd: `🚀 PR #1830 已通过审查\n- 已回复：\`@reviewer merge\` · [查看原消息](${managedUrl})`,
        attachments: [],
        reactionState: 'done',
        status: 'final',
        createdAt: '2026-12-26T05:24:00.000Z',
      },
    ];

    const harness = createMockDeskApi({
      resolveSlackPermalink: vi.fn(async () => ({
        ok: true as const,
        preview: {
          permalink: managedUrl,
          channelId: 'C01MANAGED1',
          channelName: 'chief-ops',
          channelType: 'channel' as const,
          messageTs: '1798261315.870959',
          threadTs: '1798260281.003499',
          isThreadReply: true,
          senderName: 'DevUser',
          senderAvatarUrl: null,
          text: '@reviewer merge',
          time: '13:01',
          matchingTodoId: null,
          matchingTodoStatus: null,
        },
      })),
      getSlackThreadByLink: vi.fn(async () => ({
        ok: true as const,
        permalink: managedUrl,
        channelId: 'C01MANAGED1',
        channelName: 'chief-ops',
        channelType: 'channel' as const,
        messageTs: '1798261315.870959',
        threadTs: '1798260281.003499',
        mode: 'thread' as const,
        messages: [
          {
            ts: '1798261315.870959',
            time: '13:01',
            senderName: 'DevUser',
            text: '@reviewer merge',
            isTarget: true,
          },
        ],
        matchingTodoId: null,
        matchingTodoStatus: null,
      })),
    });
    vi.mocked(harness.api.im.listChats).mockResolvedValue({
      ok: true,
      chats: [...SAMPLE_CHATS],
      latestPts: 1,
    });
    vi.mocked(harness.api.im.getSession).mockResolvedValue({
      ok: true,
      session: SAMPLE_SESSION,
    });
    vi.mocked(harness.api.im.getMessages).mockResolvedValue({
      ok: true,
      messages: [...imMessages],
      hasMore: false,
      latestPts: 1,
      session: SAMPLE_SESSION,
    });

    render(
      <UnifiedMessagesView
        api={harness.api}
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

    await waitFor(() => {
      expect(screen.getByTestId('slack-permalink-quote-card')).toBeInTheDocument();
    });

    // Redundant `查看原消息` text link is stripped while body text + quote card remain crisp
    expect(screen.queryByRole('link', { name: '查看原消息' })).not.toBeInTheDocument();
    expect(screen.getByText(/来自 #chief-ops 的线程/)).toBeInTheDocument();

    // Clicking the quote card opens the in-app Slack Thread Drawer (NOT external browser)
    fireEvent.click(screen.getByTestId('slack-permalink-quote-card'));

    await waitFor(() => {
      expect(screen.getByTestId('slack-permalink-thread-drawer')).toBeInTheDocument();
    });
    expect(harness.api.openExternalUrl).not.toHaveBeenCalled();
  });

  it('jumps directly into the Slack Inbox pane and expands context when quote card matches an existing Todo', async () => {
    const todo = SAMPLE_SLACK_TODOS[0]!;
    const todoUrl = todo.permalink!;
    const imMessages: readonly LocalImMessage[] = [
      {
        id: 'msg-im-quote-todo',
        seq: 1,
        chatId: 'assistant:main',
        topicId: null,
        senderRole: 'assistant',
        senderName: '主助手',
        msgKind: 'text',
        textMd: `需要你跟进这条 Slack 待办\n${todoUrl}`,
        attachments: [],
        reactionState: 'done',
        status: 'final',
        createdAt: '2026-12-26T05:24:00.000Z',
      },
    ];

    const harness = createMockDeskApi({
      resolveSlackPermalink: vi.fn(async () => ({
        ok: true as const,
        preview: {
          permalink: todoUrl,
          channelId: todo.channelId,
          channelName: todo.channelName,
          channelType: 'channel' as const,
          messageTs: todo.messageTs,
          threadTs: todo.threadTs,
          isThreadReply: false,
          senderName: todo.senderName,
          senderAvatarUrl: null,
          text: todo.displayText,
          time: '16:00',
          matchingTodoId: todo.id,
          matchingTodoStatus: todo.status,
        },
      })),
    });
    vi.mocked(harness.api.im.listChats).mockResolvedValue({
      ok: true,
      chats: [...SAMPLE_CHATS],
      latestPts: 1,
    });
    vi.mocked(harness.api.im.getSession).mockResolvedValue({
      ok: true,
      session: SAMPLE_SESSION,
    });
    vi.mocked(harness.api.im.getMessages).mockResolvedValue({
      ok: true,
      messages: [...imMessages],
      hasMore: false,
      latestPts: 1,
      session: SAMPLE_SESSION,
    });

    const { container } = render(
      <UnifiedMessagesView
        api={harness.api}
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

    await waitFor(() => {
      expect(screen.getByTestId('slack-permalink-quote-card')).toBeInTheDocument();
    });

    expect(screen.getByText('跳到待办')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('slack-permalink-quote-card'));

    await waitFor(() => {
      const mainPane = container.querySelector('[data-active-pane]');
      expect(mainPane?.getAttribute('data-active-pane')).toBe('slack');
    });
    expect(screen.queryByTestId('slack-permalink-thread-drawer')).not.toBeInTheDocument();
    await waitFor(() => {
      expect(harness.api.getSlackTodoContext).toHaveBeenCalledWith(todo.id);
    });
  });
});
