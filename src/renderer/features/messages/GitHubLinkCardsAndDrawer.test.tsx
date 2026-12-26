// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  LocalImChat,
  LocalImMessage,
  LocalImSessionRuntime,
} from '../../../shared/local-im-types';
import { parseGitHubLink } from '../../../shared/github-link';
import type { SlackListenerState } from '../../../shared/types';
import { createMockDeskApi } from '../../__tests__/mockApi';
import { clearSlackPermalinkQuoteCacheForTest } from '../slack/SlackPermalinkQuoteCards';
import {
  clearGitHubLinkCardCacheForTest,
  GitHubLinkCards,
} from './GitHubLinkCards';
import { GitHubLinkDetailDrawer } from './GitHubLinkDetailDrawer';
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
    unreadCount: 0,
    readSeq: 1,
    lastSeq: 1,
    lastMessagePreview: 'PR #42 已就绪',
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
  clearGitHubLinkCardCacheForTest();
  clearSlackPermalinkQuoteCacheForTest();
  window.localStorage.clear();
});

describe('GitHubLinkCards', () => {
  it('renders a rich PR card with state/CI/diff stats and isolates corner external button', async () => {
    const parsed = parseGitHubLink('https://github.com/acme/demo-app/pull/42')!;
    const harness = createMockDeskApi();
    const onOpenInApp = vi.fn();
    const onOpenExternalUrl = vi.fn();

    render(
      <GitHubLinkCards
        api={harness.api}
        links={[parsed]}
        onOpenInApp={onOpenInApp}
        onOpenExternalUrl={onOpenExternalUrl}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('github-link-card')).toBeInTheDocument();
    });

    expect(screen.getByText('acme/demo-app #42')).toBeInTheDocument();
    expect(screen.getByText('fix(auth): refresh session token cleanly')).toBeInTheDocument();
    expect(screen.getByText('CI 3/3 通过')).toBeInTheDocument();
    expect(screen.getByText('+48')).toBeInTheDocument();
    expect(screen.getByText('-12')).toBeInTheDocument();

    // Corner external button does not trigger drawer
    fireEvent.click(screen.getByRole('button', { name: '在 GitHub 打开' }));
    expect(onOpenExternalUrl).toHaveBeenCalledWith(parsed.url);
    expect(onOpenInApp).not.toHaveBeenCalled();

    // Card click triggers in-app quick drawer
    fireEvent.click(screen.getByTestId('github-link-card'));
    expect(onOpenInApp).toHaveBeenCalledTimes(1);
  });
});

describe('GitHubLinkDetailDrawer', () => {
  it('renders PR description, CI checks, reviews, expandable files, and comments', async () => {
    const parsed = parseGitHubLink('https://github.com/acme/demo-app/pull/42')!;
    const harness = createMockDeskApi();
    const onClose = vi.fn();
    const onOpenExternalUrl = vi.fn();

    render(
      <GitHubLinkDetailDrawer
        api={harness.api}
        target={parsed}
        onClose={onClose}
        onOpenUrl={vi.fn()}
        onOpenExternalUrl={onOpenExternalUrl}
      />,
    );

    const drawer = screen.getByTestId('github-link-detail-drawer');
    await waitFor(() => {
      expect(within(drawer).getByText('CI / test')).toBeInTheDocument();
    });

    expect(within(drawer).getByText('@bob')).toBeInTheDocument();
    expect(within(drawer).getByText(/Fixes token refresh race condition/)).toBeInTheDocument();
    expect(within(drawer).getByText('LGTM, clean fix!')).toBeInTheDocument();

    // Expand changed files list
    fireEvent.click(within(drawer).getByRole('button', { name: /改动文件/ }));
    expect(within(drawer).getByText('src/auth/session.ts')).toBeInTheDocument();

    fireEvent.click(within(drawer).getByRole('button', { name: '在 GitHub 打开' }));
    expect(onOpenExternalUrl).toHaveBeenCalledWith(parsed.url);
  });
});

describe('UnifiedMessagesView GitHub cards and drawer integration', () => {
  it('renders GitHub PR card inside Agent IM bubble and opens quick drawer on click', async () => {
    const prUrl = 'https://github.com/acme/demo-app/pull/42';
    const imMessages: readonly LocalImMessage[] = [
      {
        id: 'msg-im-gh-1',
        seq: 1,
        chatId: 'assistant:main',
        topicId: null,
        senderRole: 'assistant',
        senderName: '主助手',
        msgKind: 'text',
        textMd: `🚀 PR #42 检查全绿\n- PR：[#42 fix(auth): refresh session](${prUrl})\n- 链接：${prUrl}`,
        attachments: [],
        reactionState: 'done',
        status: 'final',
        createdAt: '2026-12-26T05:24:00.000Z',
      },
    ];

    const harness = createMockDeskApi();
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
      expect(screen.getByTestId('github-link-card')).toBeInTheDocument();
    });

    // Standalone PR link lines are stripped because the GitHub card right below already shows PR #42 + title
    expect(screen.queryByText('#42 fix(auth): refresh session')).not.toBeInTheDocument();
    expect(screen.queryByText(/链接：/)).not.toBeInTheDocument();

    // Clicking the GitHub card opens the in-app detail drawer instead of external browser
    fireEvent.click(screen.getByTestId('github-link-card'));
    await waitFor(() => {
      expect(screen.getByTestId('github-link-detail-drawer')).toBeInTheDocument();
    });
    expect(harness.api.openExternalUrl).not.toHaveBeenCalled();
  });

  it('deduplicates automation event headline & exact PR link when GitHub card is rendered, formats approval origin URL, and folds long diagnostic alerts', async () => {
    const prUrl = 'https://github.com/acme/demo-app/pull/42';
    const diffUrl = `${prUrl}/files`;
    const longStack = Array.from({ length: 18 }, (_, idx) => `ERR line ${idx + 1}: ENOENT`).join('\n');
    const imMessages: readonly LocalImMessage[] = [
      {
        id: 'msg-auto-dedup',
        seq: 1,
        chatId: 'assistant:main',
        topicId: null,
        senderRole: 'assistant',
        senderName: '主助手',
        msgKind: 'text',
        textMd: `🎉 **PR #42 已合并** · Demo App\n[#42 fix(auth): refresh session](${prUrl})`,
        card: {
          automationEvent: {
            sourceKind: 'engineering_pr',
            sourceLabel: '工程交付 · Demo App',
            headline: '🎉 PR #42 已合并 · Demo App',
            badgeText: '监控中',
            tone: 'info',
            details: [{ label: 'PR', value: '#42' }],
            links: [
              { label: '打开 PR #42', url: prUrl },
              { label: '查看 Diff', url: diffUrl },
            ],
            collapsible: false,
          },
        },
        attachments: [],
        reactionState: 'done',
        status: 'final',
        createdAt: '2026-12-26T05:24:00.000Z',
      },
      {
        id: 'msg-long-alert',
        seq: 2,
        chatId: 'assistant:main',
        topicId: null,
        senderRole: 'assistant',
        senderName: '系统告警',
        msgKind: 'alert',
        textMd: `构建失败详情：\n${longStack}`,
        attachments: [],
        reactionState: null,
        status: 'final',
        createdAt: '2026-12-26T05:25:00.000Z',
      },
      {
        id: 'msg-unified-approval',
        seq: 3,
        chatId: 'assistant:main',
        topicId: null,
        senderRole: 'assistant',
        senderName: '主助手',
        msgKind: 'approval',
        textMd: 'fallback',
        card: {
          unifiedApproval: {
            approvalId: 'apr_test_42',
            shortId: 'test42',
            sourceKind: 'post_deploy_hotfix',
            sourceLabel: '上线监控 (dev)',
            title: '上线回归 Hotfix · PR #42',
            status: 'pending',
            originPlatform: 'slack',
            originChatLabel: prUrl,
            originUrl: prUrl,
            proposedText: '检查 `session.ts` 中的刷新锁',
            allowSaveDraft: false,
            needsAttention: false,
          },
        },
        attachments: [],
        reactionState: null,
        status: 'final',
        createdAt: '2026-12-26T05:26:00.000Z',
      },
    ];

    const harness = createMockDeskApi();
    vi.mocked(harness.api.im.listChats).mockResolvedValue({
      ok: true,
      chats: [...SAMPLE_CHATS],
      latestPts: 3,
    });
    vi.mocked(harness.api.im.getSession).mockResolvedValue({
      ok: true,
      session: SAMPLE_SESSION,
    });
    vi.mocked(harness.api.im.getMessages).mockResolvedValue({
      ok: true,
      messages: [...imMessages],
      hasMore: false,
      latestPts: 3,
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
      expect(screen.getByTestId('github-link-card')).toBeInTheDocument();
    });

    // Headline appears ONCE (in header card), not duplicated in body below
    expect(screen.getAllByText('🎉 PR #42 已合并 · Demo App')).toHaveLength(1);
    // Exact duplicate `打开 PR #42` button hidden, while `查看 Diff` stays visible
    expect(screen.queryByRole('button', { name: /打开 PR #42/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /查看 Diff/ })).toBeInTheDocument();

    // Long alert defaults collapsed with toggle button
    const expandAlertBtn = screen.getByRole('button', { name: '展开完整诊断 / 日志' });
    expect(expandAlertBtn).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(expandAlertBtn);
    expect(screen.getByRole('button', { name: '收起长日志' })).toHaveAttribute('aria-expanded', 'true');

    // Unified approval compacts GitHub originChatLabel and renders inline code inside proposedText
    expect(screen.getByText('slack · demo-app #42')).toBeInTheDocument();
    expect(screen.getByText('session.ts')).toBeInTheDocument();
  });
});
