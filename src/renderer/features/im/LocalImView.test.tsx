// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  LocalImChat,
  LocalImMessage,
  LocalImPushEvent,
  LocalImSessionRuntime,
  LocalImStatus,
  LocalImTopic,
  SpacefoldDeskImApi,
} from '../../../shared/local-im-types';
import type { SpacefoldDeskApi } from '../../../shared/types';
import { LocalImView } from './LocalImView';
import { ImAvatar } from './ImAvatar';
import {
  buildImMediaProtocolUrl,
  fetchAttachmentImageDeduped,
  getBoundedImageCache,
  putBoundedImageCache,
  type ImAttachmentImage,
} from './ImAttachmentGallery';
import { MAX_INACTIVE_MESSAGE_SCOPES, pruneInactiveMessageScopes } from './im-pts-reducer';
import { applyStreamFrameToMessages, type ImDisplayMessage } from './im-ui-utils';

afterEach(() => {
  cleanup();
});

const SAMPLE_SESSION: LocalImSessionRuntime = {
  sessionKey: 'localim:dm:assistant:main',
  backend: 'antigravity',
  model: 'gemini-4-hydrogen',
  effort: 'medium',
  workspacePath: '/workspace/spacefold-desk',
  personaKey: 'architect',
  status: 'idle',
  approvalState: 'none',
  availableBackends: ['antigravity', 'codex'],
  availableModels: {
    antigravity: [
      { slug: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', shortLabel: 'G4-H' },
      { slug: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', shortLabel: 'Sonnet 5.5' },
    ],
    codex: [{ slug: 'gpt-5-codex', label: 'GPT-5 Codex', shortLabel: 'Codex' }],
  },
  availableEfforts: {
    antigravity: ['low', 'medium', 'high'],
    codex: ['low', 'medium', 'high', 'xhigh'],
  },
  cdAllowedRoots: ['/workspace/spacefold-desk', '/workspace/local-im-agent'],
};

const SAMPLE_CHATS: LocalImChat[] = [
  {
    id: 'assistant:main',
    kind: 'dm',
    title: '主助手',
    subtitle: '全能本地 Agent',
    avatarGlyph: '✦',
    folder: 'chats',
    pinnedRank: 100,
    mutedUntil: null,
    defaultBackend: 'antigravity',
    defaultModel: 'gemini-4-hydrogen',
    defaultEffort: 'medium',
    workspacePath: '/workspace/spacefold-desk',
    personaKey: 'architect',
    sessionKey: 'localim:dm:assistant:main',
    unreadCount: 2,
    readSeq: 1,
    lastSeq: 3,
    lastMessagePreview: '请审批写入操作',
    lastMessageAt: '2026-12-08T10:05:00.000Z',
    draftText: null,
    draftReplyToId: null,
    isRunning: false,
    hasPendingApproval: true,
    createdAt: '2026-12-08T09:00:00.000Z',
    updatedAt: '2026-12-08T10:05:00.000Z',
  },
  {
    id: 'forum:proj',
    kind: 'forum',
    title: '研发专题组',
    subtitle: '多专题并行',
    avatarGlyph: '#',
    folder: 'topics',
    pinnedRank: 0,
    mutedUntil: null,
    unreadCount: 1,
    readSeq: 0,
    lastSeq: 1,
    lastMessagePreview: '专题更新',
    lastMessageAt: '2026-12-08T09:50:00.000Z',
    draftText: null,
    draftReplyToId: null,
    isRunning: false,
    hasPendingApproval: false,
    topicCount: 1,
    createdAt: '2026-12-08T09:00:00.000Z',
    updatedAt: '2026-12-08T09:50:00.000Z',
  },
  {
    id: 'channel:alerts',
    kind: 'channel',
    title: '系统告警',
    subtitle: '主动推送',
    avatarGlyph: '◈',
    folder: 'channels',
    pinnedRank: 50,
    mutedUntil: null,
    unreadCount: 0,
    readSeq: 1,
    lastSeq: 1,
    lastMessagePreview: '一切正常',
    lastMessageAt: '2026-12-08T09:30:00.000Z',
    draftText: null,
    draftReplyToId: null,
    isRunning: false,
    hasPendingApproval: false,
    createdAt: '2026-12-08T09:00:00.000Z',
    updatedAt: '2026-12-08T09:30:00.000Z',
  },
];

const SAMPLE_TOPICS: LocalImTopic[] = [
  {
    id: 'topic-1',
    chatId: 'forum:proj',
    title: '网关性能优化',
    iconGlyph: '⚡',
    status: 'open',
    pinnedRank: 10,
    sessionKey: 'localim:topic:topic-1',
    unreadCount: 1,
    readSeq: 0,
    lastSeq: 1,
    lastMessagePreview: '延迟降至 12ms',
    lastMessageAt: '2026-12-08T09:50:00.000Z',
    draftText: null,
    draftReplyToId: null,
    isRunning: false,
    hasPendingApproval: false,
    createdAt: '2026-12-08T09:00:00.000Z',
    updatedAt: '2026-12-08T09:50:00.000Z',
  },
];

const SAMPLE_MESSAGES: LocalImMessage[] = [
  {
    id: 'msg-1',
    seq: 1,
    chatId: 'assistant:main',
    topicId: null,
    clientMsgId: 'c-1',
    senderRole: 'user',
    senderName: '我',
    msgKind: 'text',
    textMd: '请重构登录模块并给出 diff',
    card: null,
    replyToId: null,
    replyTo: null,
    attachments: [],
    reactionState: 'done',
    status: 'final',
    createdAt: '2026-12-08T10:00:00.000Z',
    editedAt: null,
  },
  {
    id: 'msg-2',
    seq: 2,
    chatId: 'assistant:main',
    topicId: null,
    clientMsgId: null,
    senderRole: 'assistant',
    senderName: '主助手',
    msgKind: 'approval',
    textMd: '已完成分析，详见 [架构说明](file:///workspace/spacefold-desk/README.md)。准备写入补丁：',
    card: {
      traceSteps: [
        { id: 't1', title: 'read_file src/auth.ts', status: 'complete', durationSeconds: 0.4 },
        { id: 't2', title: 'grep_search loginHandler', status: 'complete', durationSeconds: 0.2 },
      ],
      footerText: 'G4-H · 1.4s · 1.2k tok',
      approval: {
        sessionKey: 'localim:dm:assistant:main',
        status: 'pending',
      },
      retryKey: 'retry-2',
    },
    replyToId: 'msg-1',
    replyTo: {
      id: 'msg-1',
      senderRole: 'user',
      senderName: '我',
      preview: '请重构登录模块并给出 diff',
    },
    attachments: [],
    reactionState: null,
    status: 'final',
    createdAt: '2026-12-08T10:02:00.000Z',
    editedAt: null,
  },
];

function createImTestHarness(options?: { readonly connected?: boolean }) {
  const connected = options?.connected ?? true;
  const listeners = new Set<(event: LocalImPushEvent) => void>();

  const status: LocalImStatus = {
    connected,
    enabled: true,
    url: 'http://127.0.0.1:3890',
    hasToken: true,
    version: '1.0.0',
    latestPts: 10,
    unreadTotal: 3,
    activeRunsCount: 0,
    error: connected ? null : 'ECONNREFUSED 127.0.0.1:3890',
    defaultBackend: 'antigravity',
    defaultModel: 'gemini-4-hydrogen',
    defaultEffort: 'medium',
  };

  const imApi: SpacefoldDeskImApi = {
    getStatus: vi.fn(async () => status),
    reconnect: vi.fn(async () => ({ ...status, connected: true, error: null })),
    updateConfig: vi.fn(async () => ({ ok: true as const, status })),
    getServiceStatus: vi.fn(async () => ({
      projectPath: '',
      projectValid: false,
      projectError: '尚未选择 local-im-agent 项目目录',
      state: 'idle' as const,
      managedByDesk: false,
      externalRunning: connected,
      pid: null,
      startedAt: null,
      nodePath: null,
      hasDistBuild: false,
      logPath: null,
      lastError: null,
    })),
    pickProjectDir: vi.fn(async () => ({
      canceled: false as const,
      service: {
        projectPath: '/workspace/local-im-agent',
        projectValid: true,
        projectError: null,
        state: 'idle' as const,
        managedByDesk: false,
        externalRunning: false,
        pid: null,
        startedAt: null,
        nodePath: '/opt/homebrew/bin/node',
        hasDistBuild: true,
        logPath: '/workspace/local-im-agent/.agent-runs/desk-launched.log',
        lastError: null,
      },
    })),
    setProjectDir: vi.fn(async (projectPath: string) => ({
      ok: true as const,
      service: {
        projectPath,
        projectValid: projectPath.trim().length > 0,
        projectError: null,
        state: 'idle' as const,
        managedByDesk: false,
        externalRunning: false,
        pid: null,
        startedAt: null,
        nodePath: null,
        hasDistBuild: true,
        logPath: null,
        lastError: null,
      },
    })),
    startService: vi.fn(async () => ({
      ok: true as const,
      status: { ...status, connected: true, error: null },
      service: {
        projectPath: '/workspace/local-im-agent',
        projectValid: true,
        projectError: null,
        state: 'running' as const,
        managedByDesk: true,
        externalRunning: false,
        pid: 4242,
        startedAt: Date.now(),
        nodePath: '/opt/homebrew/bin/node',
        hasDistBuild: true,
        logPath: '/workspace/local-im-agent/.agent-runs/desk-launched.log',
        lastError: null,
      },
      message: '已启动 local-im-agent（PID 4242）并建立连接',
    })),
    stopService: vi.fn(async () => ({
      ok: true as const,
      service: {
        projectPath: '/workspace/local-im-agent',
        projectValid: true,
        projectError: null,
        state: 'idle' as const,
        managedByDesk: false,
        externalRunning: false,
        pid: null,
        startedAt: null,
        nodePath: '/opt/homebrew/bin/node',
        hasDistBuild: true,
        logPath: null,
        lastError: null,
      },
    })),
    restartService: vi.fn(async () => ({
      ok: true as const,
      status: { ...status, connected: true, error: null },
      service: {
        projectPath: '/workspace/local-im-agent',
        projectValid: true,
        projectError: null,
        state: 'running' as const,
        managedByDesk: true,
        externalRunning: false,
        pid: 4243,
        startedAt: Date.now(),
        nodePath: '/opt/homebrew/bin/node',
        hasDistBuild: true,
        logPath: null,
        lastError: null,
      },
    })),
    getServiceLogs: vi.fn(async () => ({ ok: true as const, logPath: null, lines: [] })),
    sync: vi.fn(async () => ({
      ok: true as const,
      latestPts: 10,
      fullResyncRequired: false,
      events: [],
    })),
    listChats: vi.fn(async () => ({
      ok: true as const,
      latestPts: 10,
      chats: [...SAMPLE_CHATS],
    })),
    createChat: vi.fn(async (input) => ({
      ok: true as const,
      pts: 11,
      chat: {
        ...SAMPLE_CHATS[0]!,
        id: 'dm:custom-1',
        kind: input.kind,
        title: input.title,
        folder: input.kind === 'forum' ? ('topics' as const) : ('chats' as const),
        pinnedRank: 0,
        unreadCount: 0,
        hasPendingApproval: false,
      },
    })),
    patchChat: vi.fn(async (input) => {
      const target = SAMPLE_CHATS.find((c) => c.id === input.chatId) ?? SAMPLE_CHATS[0]!;
      return {
        ok: true as const,
        pts: 12,
        chat: { ...target, pinnedRank: input.pinnedRank ?? target.pinnedRank },
      };
    }),
    deleteChat: vi.fn(async () => ({ ok: true as const, pts: 13 })),
    listTopics: vi.fn(async () => ({ ok: true as const, topics: [...SAMPLE_TOPICS] })),
    createTopic: vi.fn(async (input) => ({
      ok: true as const,
      pts: 14,
      topic: {
        ...SAMPLE_TOPICS[0]!,
        id: 'topic-new',
        chatId: input.chatId,
        title: input.title,
        unreadCount: 0,
      },
    })),
    patchTopic: vi.fn(async (input) => ({
      ok: true as const,
      pts: 15,
      topic: { ...SAMPLE_TOPICS[0]!, id: input.topicId, status: input.status ?? 'open' },
    })),
    getSession: vi.fn(async () => ({ ok: true as const, session: SAMPLE_SESSION })),
    getMessages: vi.fn(async () => ({
      ok: true as const,
      messages: [...SAMPLE_MESSAGES],
      hasMore: false,
      latestPts: 10,
      session: SAMPLE_SESSION,
    })),
    sendMessage: vi.fn(async (input) => ({
      ok: true as const,
      deduplicated: false,
      pts: 16,
      message: {
        id: 'msg-sent-16',
        seq: 16,
        chatId: input.chatId,
        topicId: input.topicId ?? null,
        clientMsgId: input.clientMsgId,
        senderRole: 'user' as const,
        senderName: '我',
        msgKind: 'text' as const,
        textMd: input.text,
        card: null,
        replyToId: input.replyToId ?? null,
        replyTo: null,
        attachments: [],
        reactionState: 'queued' as const,
        status: 'sent' as const,
        createdAt: '2026-12-08T10:10:00.000Z',
        editedAt: null,
      },
    })),
    sendAction: vi.fn(async (input) => ({
      ok: true as const,
      pts: 17,
      session:
        input.action.type === 'model_select' && input.action.model
          ? { ...SAMPLE_SESSION, backend: input.action.backend, model: input.action.model }
          : SAMPLE_SESSION,
      updatedMessage:
        input.action.type === 'approval'
          ? {
              ...SAMPLE_MESSAGES[1]!,
              card: {
                ...SAMPLE_MESSAGES[1]!.card,
                approval: {
                  sessionKey: SAMPLE_SESSION.sessionKey,
                  status: input.action.approved ? ('approved' as const) : ('rejected' as const),
                  decidedAt: '2026-12-08T10:11:00.000Z',
                },
              },
            }
          : undefined,
    })),
    markRead: vi.fn(async () => ({ ok: true as const, unreadCount: 0, pts: 18 })),
    markAllRead: vi.fn(async () => ({
      ok: true as const,
      markedCount: 2,
      unreadTotal: 0,
      pts: 19,
    })),
    saveDraft: vi.fn(async () => ({ ok: true as const, pts: 19 })),
    uploadAttachment: vi.fn(async (input) => ({
      ok: true as const,
      attachment: {
        id: 'att-1',
        kind: 'image' as const,
        name: input.name,
        mimeType: input.mimeType,
        sizeBytes: 128,
        url: '/api/im/v1/attachments/att-1',
      },
    })),
    pickAndUploadAttachments: vi.fn(async () => ({ canceled: true as const })),
    getAttachmentData: vi.fn(async () => ({
      ok: true as const,
      dataUrl: 'data:image/png;base64,AAAA',
      mimeType: 'image/png',
      name: 'shot.png',
      sizeBytes: 128,
    })),
    search: vi.fn(async () => ({
      ok: true as const,
      results: [
        {
          message: SAMPLE_MESSAGES[0]!,
          chatId: 'assistant:main',
          chatTitle: '主助手',
          topicId: null,
          topicTitle: null,
          snippet: '请重构登录模块并给出 diff',
        },
      ],
    })),
    getChannelFeed: vi.fn(async (input) => {
      if (input.channelId === 'channel:alerts') {
        return {
          ok: true as const,
          feed: {
            kind: 'alerts' as const,
            channelId: 'channel:alerts' as const,
            available: true,
            unackedCount: 1,
            alerts: [
              {
                id: 101,
                ruleKey: 'channel_disconnected',
                scopeKey: 'localim',
                severity: 'error' as const,
                title: '通道连接中断',
                message: 'Telegram Bot 长轮询超时 3 次',
                delivered: true,
                createdAt: '2026-12-08T09:50:00.000Z',
                createdAtMs: Date.parse('2026-12-08T09:50:00.000Z'),
              },
            ],
            rules: [
              {
                ruleKey: 'channel_disconnected',
                title: '通道连接中断',
                description: 'IM 通道连续断开时触发告警',
                severity: 'error' as const,
                enabled: true,
                threshold: null,
                cooldownSec: 600,
                updatedAt: '2026-12-08T09:00:00.000Z',
              },
            ],
          },
        };
      }
      if (input.channelId === 'channel:cron') {
        return {
          ok: true as const,
          feed: {
            kind: 'cron' as const,
            channelId: 'channel:cron' as const,
            available: true,
            jobs: [
              {
                id: 'cron_1',
                name: '每日仓库巡检',
                cronExpr: '0 9 * * *',
                cronDescription: '每天 09:00',
                enabled: true,
                oneShot: false,
                targetPlatform: 'localim',
                targetChatId: 'channel:cron',
                targetSessionKey: 'localim:channel:cron',
                prompt: '汇总昨日 Git 提交并检查未关闭告警',
                runCount: 3,
                lastStatus: 'ok' as const,
                createdAt: '2026-12-07T09:00:00.000Z',
                updatedAt: '2026-12-08T09:00:00.000Z',
              },
            ],
            runs: [],
          },
        };
      }
      if (input.channelId === 'channel:briefing') {
        return {
          ok: true as const,
          feed: {
            kind: 'briefing' as const,
            channelId: 'channel:briefing' as const,
            available: true,
            profiles: [],
            briefings: [],
            todayTodos: [],
            todayEvents: [],
          },
        };
      }
      return {
        ok: true as const,
        feed: {
          kind: 'intel' as const,
          channelId: 'channel:intel' as const,
          available: true,
          topics: [],
          items: [],
          stats: null,
        },
      };
    }),
    runChannelAction: vi.fn(async (input) => {
      if (input.channelId === 'channel:alerts') {
        return {
          ok: true as const,
          message: '已确认告警 #101',
          feed: {
            kind: 'alerts' as const,
            channelId: 'channel:alerts' as const,
            available: true,
            unackedCount: 0,
            alerts: [
              {
                id: 101,
                ruleKey: 'channel_disconnected',
                scopeKey: 'localim',
                severity: 'error' as const,
                title: '通道连接中断',
                message: 'Telegram Bot 长轮询超时 3 次',
                delivered: true,
                acknowledgedAt: '2026-12-08T10:15:00.000Z',
                createdAt: '2026-12-08T09:50:00.000Z',
                createdAtMs: Date.parse('2026-12-08T09:50:00.000Z'),
              },
            ],
            rules: [
              {
                ruleKey: 'channel_disconnected',
                title: '通道连接中断',
                description: 'IM 通道连续断开时触发告警',
                severity: 'error' as const,
                enabled: true,
                threshold: null,
                cooldownSec: 600,
                updatedAt: '2026-12-08T09:00:00.000Z',
              },
            ],
          },
        };
      }
      return {
        ok: false as const,
        message: 'not mocked',
      };
    }),
    readLocalFilePreview: vi.fn(async (filePath) => ({
      ok: true as const,
      path: filePath,
      name: 'README.md',
      language: 'markdown',
      content: '# Spacefold Desk\n\n本地 Agent IM 文档预览。',
      truncated: false,
      sizeBytes: 42,
    })),
    revealLocalFile: vi.fn(async () => ({ ok: true as const })),
    handoffSlackTodo: vi.fn(async (input) => ({
      ok: true as const,
      chatId: input.target === 'assistant' ? 'assistant:main' : `forum:${input.target}`,
      topicId: input.target === 'assistant' ? null : `topic-${input.target}-1`,
      messageId: 'msg-handoff-1',
      createdTopic: input.target !== 'assistant',
    })),
    getManagedSlackChannels: vi.fn(async () => ({
      ok: true as const,
      channels: [],
      updatedAt: null,
    })),
    onEvent: vi.fn((listener: (event: LocalImPushEvent) => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    }),
  };

  const api = {
    im: imApi,
    copyToClipboard: vi.fn(async () => ({ ok: true as const })),
    openExternalUrl: vi.fn(async () => ({ ok: true as const })),
  } as unknown as SpacefoldDeskApi;

  return {
    api,
    imApi,
    emit: (event: LocalImPushEvent) => {
      for (const listener of listeners) {
        listener(event);
      }
    },
  };
}

describe('LocalImView', () => {
  it('renders Disconnected/Offline state with 1-click reconnect & settings navigation', async () => {
    const harness = createImTestHarness({ connected: false });
    const onOpenSettings = vi.fn();
    const onNotify = vi.fn();

    render(
      <LocalImView
        api={harness.api}
        focusTarget={null}
        onClearFocusTarget={vi.fn()}
        onOpenSettings={onOpenSettings}
        onNotify={onNotify}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('未连接到本地 Agent IM 引擎')).toBeInTheDocument();
    });
    // Must stay full-bleed 3-column workspace (folder rail mounted, ZERO floating centered card)
    expect(screen.getByLabelText('Agent IM 会话分组')).toBeInTheDocument();
    expect(document.querySelector('.sf-card')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: '前往设置配置' }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '立即重连' }));
    await waitFor(() => {
      expect(harness.imApi.reconnect).toHaveBeenCalledTimes(1);
    });
  });

  it('supports 1-click pick project directory and start local-im-agent service from full-bleed offline pane', async () => {
    const harness = createImTestHarness({ connected: false });

    render(
      <LocalImView
        api={harness.api}
        focusTarget={null}
        onClearFocusTarget={vi.fn()}
        onOpenSettings={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '选择项目并启动' })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '选择项目并启动' }));
    await waitFor(() => {
      expect(harness.imApi.pickProjectDir).toHaveBeenCalledTimes(1);
      expect(harness.imApi.startService).toHaveBeenCalledTimes(1);
    });
    // After starting & connecting, transitions directly into live 3-column chat stream
    await waitFor(() => {
      expect(screen.getByText('已思考 · 工具 2 步')).toBeInTheDocument();
    });
  });

  it('renders 3-column Telegram UI, trace accordion, write-approval action, file:/// modal, context switcher, and slash commands', async () => {
    const harness = createImTestHarness({ connected: true });
    const onNotify = vi.fn();

    render(
      <LocalImView
        api={harness.api}
        focusTarget={null}
        onClearFocusTarget={vi.fn()}
        onNotify={onNotify}
      />,
    );

    // Wait for chats & initial assistant:main messages to load
    await waitFor(() => {
      expect(screen.getByText('已思考 · 工具 2 步')).toBeInTheDocument();
    });

    // Agent mascot image is rendered for assistant:main and raw icon slugs are never shown as text
    expect(screen.getAllByAltText(/头像|Agent 助手形象/).length).toBeGreaterThan(0);
    expect(screen.queryByText('sparkles')).toBeNull();
    expect(screen.queryByText('bell')).toBeNull();

    // 1. Expand trace accordion
    fireEvent.click(screen.getByRole('button', { name: /已思考 · 工具 2 步/ }));
    expect(screen.getByText('read_file src/auth.ts')).toBeInTheDocument();

    // 2. Click file:/// chip -> opens in-app ImFilePreviewModal
    fireEvent.click(screen.getByRole('button', { name: '架构说明' }));
    await waitFor(() => {
      expect(harness.imApi.readLocalFilePreview).toHaveBeenCalledWith(
        '/workspace/spacefold-desk/README.md',
      );
      expect(screen.getByText('本地 Agent IM 文档预览。')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole('button', { name: '关闭弹窗' }));

    // 3. Approve Write-Approval card -> calls sendAction({ type: 'approval', approved: true })
    fireEvent.click(screen.getByRole('button', { name: '批准执行' }));
    await waitFor(() => {
      expect(harness.imApi.sendAction).toHaveBeenCalledWith({
        chatId: 'assistant:main',
        action: {
          type: 'approval',
          approved: true,
          messageId: 'msg-2',
          topicId: undefined,
        },
      });
    });

    // 4. Open Live Session Context Pill popover -> switch model
    fireEvent.click(screen.getByRole('button', { name: /Antigravity · G4-H/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Claude Sonnet 5.5' }));
    await waitFor(() => {
      expect(harness.imApi.sendAction).toHaveBeenCalledWith({
        chatId: 'assistant:main',
        action: {
          type: 'model_select',
          backend: 'antigravity',
          model: 'claude-sonnet-5-5',
          switchBackend: false,
          topicId: undefined,
        },
      });
    });

    // 5. Slash command palette + message send
    const textarea = screen.getByLabelText('发送消息输入框');
    fireEvent.change(textarea, { target: { value: '/sta', selectionStart: 4 } });
    expect(screen.getByRole('listbox', { name: '斜杠命令补全' })).toBeInTheDocument();
    fireEvent.keyDown(textarea, { key: 'Tab' });
    expect((textarea as HTMLTextAreaElement).value).toBe('/status');

    // Send via Enter
    fireEvent.keyDown(textarea, { key: 'Enter' });
    await waitFor(() => {
      expect(harness.imApi.sendMessage).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 'assistant:main',
          text: '/status',
        }),
      );
    });

    // 6. Live SSE streaming frame renders clean thinking capsule first, then streams real text
    act(() => {
      harness.emit({
        type: 'im_stream',
        frame: {
          chatId: 'assistant:main',
          topicId: null,
          messageId: 'msg-stream-99',
          textMd: '✨ **Antigravity** · `neon-med`\n\n🧠 思考中…',
          status: 'streaming',
        },
      });
    });
    expect(screen.getByText('思考中…')).toBeInTheDocument();
    expect(screen.getByText('Antigravity · neon-med')).toBeInTheDocument();
    expect(screen.queryByText(/🧠/)).toBeNull();
    expect(screen.getByRole('button', { name: '停止生成' })).toBeInTheDocument();

    act(() => {
      harness.emit({
        type: 'im_stream',
        frame: {
          chatId: 'assistant:main',
          topicId: null,
          messageId: 'msg-stream-99',
          textMd: '实时流式输出中…',
          status: 'streaming',
          activeTool: 'run_tests',
        },
      });
    });
    expect(screen.getByText('实时流式输出中…')).toBeInTheDocument();
    expect(screen.getByText('执行 run_tests…')).toBeInTheDocument();
  });

  it('supports inline collapsible Forum tree and creating a new Assistant DM', async () => {
    const harness = createImTestHarness({ connected: true });
    render(
      <LocalImView
        api={harness.api}
        focusTarget={null}
        onClearFocusTarget={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    // Preloads topics for visible Forum and auto-expands inline while keeping 主助手 visible
    await waitFor(() => {
      expect(harness.imApi.listTopics).toHaveBeenCalledWith('forum:proj');
      expect(screen.getByText('研发专题组')).toBeInTheDocument();
      expect(screen.getByText('网关性能优化')).toBeInTheDocument();
    });
    expect(screen.getAllByText('主助手').length).toBeGreaterThan(0);

    // Clicking the child topic directly opens it in the right pane without full-sidebar takeover
    fireEvent.click(screen.getByText('网关性能优化'));
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '网关性能优化' })).toBeInTheDocument();
    });

    // Sidebar still shows create button right away -> create Assistant DM
    fireEvent.click(screen.getByRole('button', { name: '新建助手对话或专题群组' }));
    fireEvent.change(screen.getByLabelText(/^标题/), { target: { value: 'Rust 专家' } });
    fireEvent.click(screen.getByRole('button', { name: '创建助手对话' }));

    await waitFor(() => {
      expect(harness.imApi.createChat).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'dm',
          title: 'Rust 专家',
        }),
      );
    });
  });

  it('preserves unsent drafts across chat switches and supports quote-reply & FTS5 search', async () => {
    const harness = createImTestHarness({ connected: true });
    render(
      <LocalImView
        api={harness.api}
        focusTarget={null}
        onClearFocusTarget={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('已思考 · 工具 2 步')).toBeInTheDocument();
    });

    // Type draft in assistant:main
    const textarea = screen.getByLabelText('发送消息输入框');
    fireEvent.change(textarea, { target: { value: '草稿不丢失测试', selectionStart: 7 } });

    // Switch to channel:alerts -> flushes draft for assistant:main and shows native channel pane (no generic chat box)
    fireEvent.click(screen.getByText('系统告警'));
    await waitFor(() => {
      expect(harness.imApi.saveDraft).toHaveBeenCalledWith(
        expect.objectContaining({
          chatId: 'assistant:main',
          text: '草稿不丢失测试',
        }),
      );
    });
    expect(screen.queryByLabelText('发送消息输入框')).toBeNull();

    // Switch back to assistant:main -> draft restored from parent ref cache
    fireEvent.click(screen.getAllByText('主助手')[0]!);
    await waitFor(() => {
      expect((screen.getByLabelText('发送消息输入框') as HTMLTextAreaElement).value).toBe(
        '草稿不丢失测试',
      );
    });

    // Enable FTS5 backend search mode and search
    fireEvent.click(screen.getByRole('button', { name: '全文' }));
    fireEvent.change(screen.getByLabelText('搜索会话或消息'), { target: { value: '重构登录' } });
    await waitFor(() => {
      expect(harness.imApi.search).toHaveBeenCalledWith({ q: '重构登录', limit: 30 });
    });
  });

  it('U1/U2/U4/U5/U6/m5: enforces pts cursor safety, live reaction/topic upserts, fast-switch guard, merge load, quick-prompt mutex, and getStatus error recovery', async () => {
    // Part A: m5 — getStatus rejection renders reconnect screen
    const failingHarness = createImTestHarness({ connected: true });
    vi.mocked(failingHarness.imApi.getStatus).mockRejectedValueOnce(new Error('IPC timeout'));
    render(
      <LocalImView
        api={failingHarness.api}
        focusTarget={null}
        onClearFocusTarget={vi.fn()}
        onNotify={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '立即重连' })).toBeInTheDocument();
    });
    cleanup();

    // Part B: U1 + U2 + U4 + U5
    const harness = createImTestHarness({ connected: true });
    let resolveDelayedTopics: ((val: { ok: true; topics: LocalImTopic[] }) => void) | null = null;
    vi.mocked(harness.imApi.listTopics).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDelayedTopics = resolve;
        }),
    );
    // getMessages returns latestPts=25 (> listChats latestPts=10)
    vi.mocked(harness.imApi.getMessages).mockResolvedValue({
      ok: true,
      messages: [...SAMPLE_MESSAGES],
      hasMore: false,
      latestPts: 25,
      session: SAMPLE_SESSION,
    });

    render(
      <LocalImView
        api={harness.api}
        focusTarget={null}
        onClearFocusTarget={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('已思考 · 工具 2 步')).toBeInTheDocument();
    });

    // U1: HTTP getMessages latestPts=25 MUST NOT have advanced cursor past 10 -> im_ready(25) triggers sync(10)
    act(() => {
      harness.emit({ type: 'im_ready', latestPts: 25 });
    });
    await waitFor(() => {
      expect(harness.imApi.sync).toHaveBeenCalledWith(10);
    });

    // U2: live message_reaction updates tick on msg-1 (done -> working 👀)
    act(() => {
      harness.emit({
        type: 'im_pts',
        event: {
          pts: 11,
          eventType: 'message_reaction',
          chatId: 'assistant:main',
          topicId: null,
          payload: { messageId: 'msg-1', reactionState: 'working' },
        },
      });
    });
    expect(screen.getByLabelText('Agent 正在处理')).toHaveTextContent('👀');

    // U2: chat_upserted & topic_upserted update sidebar live
    act(() => {
      harness.emit({
        type: 'im_pts',
        event: {
          pts: 12,
          eventType: 'chat_upserted',
          chatId: 'dm:live',
          topicId: null,
          payload: {
            chat: {
              ...SAMPLE_CHATS[0]!,
              id: 'dm:live',
              title: '实时新增助手',
              pinnedRank: 0,
              unreadCount: 0,
              hasPendingApproval: false,
            },
          },
        },
      });
    });
    expect(screen.getByText('实时新增助手')).toBeInTheDocument();

    // U4: Fast switch — click Forum child topic (messages pending) & immediately switch to channel:alerts before messages resolve
    await act(async () => {
      resolveDelayedTopics?.({ ok: true, topics: [...SAMPLE_TOPICS] });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.getByText('网关性能优化')).toBeInTheDocument();
    });
    let resolveDelayedTopicMessages:
      | ((val: {
          ok: true;
          messages: LocalImMessage[];
          hasMore: boolean;
          latestPts: number;
          session: LocalImSessionRuntime;
        }) => void)
      | null = null;
    vi.mocked(harness.imApi.getMessages).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDelayedTopicMessages = resolve;
        }),
    );
    fireEvent.click(screen.getByText('网关性能优化'));
    fireEvent.click(screen.getByText('系统告警'));
    await act(async () => {
      resolveDelayedTopicMessages?.({
        ok: true,
        messages: [...SAMPLE_MESSAGES],
        hasMore: false,
        latestPts: 25,
        session: SAMPLE_SESSION,
      });
      await Promise.resolve();
    });
    // Header MUST stay on 系统告警, never hijacked by 研发专题组's topic
    expect(screen.getByRole('heading', { name: '系统告警' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: '网关性能优化' })).not.toBeInTheDocument();

    // U5: Concurrent SSE message_created arriving while getMessages is in flight MUST NOT be dropped
    let resolveInFlightMessages:
      | ((val: {
          ok: true;
          messages: LocalImMessage[];
          hasMore: boolean;
          latestPts: number;
          session: LocalImSessionRuntime;
        }) => void)
      | null = null;
    vi.mocked(harness.imApi.getMessages).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveInFlightMessages = resolve;
        }),
    );
    fireEvent.click(screen.getByText('实时新增助手'));
    act(() => {
      harness.emit({
        type: 'im_pts',
        event: {
          pts: 13,
          eventType: 'message_created',
          chatId: 'dm:live',
          topicId: null,
          payload: {
            message: {
              ...SAMPLE_MESSAGES[0]!,
              id: 'msg-live-sse-99',
              seq: 99,
              chatId: 'dm:live',
              senderRole: 'assistant',
              textMd: '并发到达的 SSE 实时消息',
            },
          },
        },
      });
    });
    await act(async () => {
      resolveInFlightMessages?.({
        ok: true,
        messages: [
          {
            ...SAMPLE_MESSAGES[0]!,
            id: 'msg-live-old-1',
            seq: 1,
            chatId: 'dm:live',
            textMd: '较早的历史消息',
          },
        ],
        hasMore: false,
        latestPts: 13,
        session: SAMPLE_SESSION,
      });
      await Promise.resolve();
    });
    expect(screen.getByText('并发到达的 SSE 实时消息')).toBeInTheDocument();
    expect(screen.getByText('较早的历史消息')).toBeInTheDocument();

    // Verify streamed assistant reply in a non-active chat STILL increments unread when canonical message_created arrives
    act(() => {
      harness.emit({
        type: 'im_stream',
        frame: {
          chatId: 'channel:alerts',
          topicId: null,
          messageId: 'msg-alert-stream-1',
          textMd: '后台流式告警…',
          status: 'streaming',
        },
      });
    });
    act(() => {
      harness.emit({
        type: 'im_pts',
        event: {
          pts: 14,
          eventType: 'message_created',
          chatId: 'channel:alerts',
          topicId: null,
          payload: {
            message: {
              ...SAMPLE_MESSAGES[0]!,
              id: 'msg-alert-stream-1',
              seq: 2,
              chatId: 'channel:alerts',
              senderRole: 'assistant',
              status: 'final',
              textMd: '后台流式告警已完成',
            },
          },
        },
      });
    });
    // channel:alerts unread badge went from 0 -> 1 despite prior im_stream placeholder
    const alertRow = screen.getByText('系统告警').closest('button');
    expect(alertRow).toHaveTextContent('1');
  });

  it('U6: quick prompt buttons obey sendingScopes mutex and do not double-send', async () => {
    const harness = createImTestHarness({ connected: true });
    vi.mocked(harness.imApi.getMessages).mockResolvedValue({
      ok: true,
      messages: [],
      hasMore: false,
      latestPts: 10,
      session: SAMPLE_SESSION,
    });
    let resolveSend: (() => void) | null = null;
    vi.mocked(harness.imApi.sendMessage).mockImplementation(
      (input) =>
        new Promise((resolve) => {
          resolveSend = () =>
            resolve({
              ok: true,
              deduplicated: false,
              pts: 16,
              message: {
                ...SAMPLE_MESSAGES[0]!,
                id: 'msg-qp-1',
                seq: 16,
                clientMsgId: input.clientMsgId,
                textMd: input.text,
              },
            });
        }),
    );

    render(
      <LocalImView
        api={harness.api}
        focusTarget={null}
        onClearFocusTarget={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '/status' })).toBeInTheDocument();
    });

    const btn = screen.getByRole('button', { name: '/status' });
    fireEvent.click(btn);
    fireEvent.click(btn);

    expect(harness.imApi.sendMessage).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveSend?.();
      await Promise.resolve();
    });
  });

  it('renders unified single sidebar (no extra folder rail) and real interactive channel pane with 1-click handoff to 主助手', async () => {
    const harness = createImTestHarness({ connected: true });
    const onNotify = vi.fn();

    render(
      <LocalImView
        api={harness.api}
        focusTarget={null}
        onClearFocusTarget={vi.fn()}
        onNotify={onNotify}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('系统告警')).toBeInTheDocument();
    });

    // Zero separate vertical <aside> folder rail — folder tabs live horizontally inside the single IM sidebar
    expect(document.querySelector('aside[aria-label="Agent IM 会话分组"]')).toBeNull();
    expect(screen.getByRole('tablist', { name: 'Agent IM 会话分组' })).toBeInTheDocument();

    // Verify model switcher popover uses clamped left positioning (no right-0 clipping class)
    const modelTrigger = screen.getByTitle('点击切换执行后端、模型与思考深度');
    fireEvent.click(modelTrigger);
    const modelDialog = screen.getByRole('dialog', { name: '切换后端、模型与思考深度' });
    expect(modelDialog.className).not.toContain('right-0');
    fireEvent.click(modelTrigger);

    // Click 系统告警 -> renders real native ImChannelPane instead of generic chat UI
    fireEvent.click(screen.getByText('系统告警'));
    await waitFor(() => {
      expect(screen.getByText('Telegram Bot 长轮询超时 3 次')).toBeInTheDocument();
    });
    expect(screen.queryByTitle('点击切换执行后端、模型与思考深度')).toBeNull();
    expect(screen.getByText('频道视图')).toBeInTheDocument();

    // Ack alert calls runChannelAction
    fireEvent.click(screen.getByRole('button', { name: '确认已读' }));
    await waitFor(() => {
      expect(harness.imApi.runChannelAction).toHaveBeenCalledWith({
        channelId: 'channel:alerts',
        action: { type: 'ack_alert', alertId: 101 },
      });
    });

    // Click "让主助手排查 →" switches back to 主助手 and prefills composer draft
    fireEvent.click(screen.getByRole('button', { name: '让主助手排查 →' }));
    await waitFor(() => {
      expect(screen.getByTitle('点击切换执行后端、模型与思考深度')).toBeInTheDocument();
    });
    const composer = screen.getByLabelText('发送消息输入框') as HTMLTextAreaElement;
    expect(composer.value).toContain('Telegram Bot 长轮询超时 3 次');

    // Telegram-style paperclip popover menu triggers file picker and quick slash actions
    fireEvent.click(screen.getByRole('button', { name: '添加图片或文件附件' }));
    expect(screen.getByRole('menu', { name: '附件与快捷操作菜单' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('menuitem', { name: '图片或文件' }));
    await waitFor(() => {
      expect(harness.imApi.pickAndUploadAttachments).toHaveBeenCalledTimes(1);
    });

    // Slash button toggles slash command palette directly
    fireEvent.click(screen.getByRole('button', { name: '斜杠命令' }));
    expect(screen.getByRole('listbox', { name: '斜杠命令补全' })).toBeInTheDocument();

    // No default hover 引用/复制 buttons on bubbles — right-click opens Telegram context menu
    expect(screen.queryByRole('button', { name: '引用' })).toBeNull();
    const firstMsgBubble = document.querySelector('[data-im-msg-id]');
    expect(firstMsgBubble).not.toBeNull();
    const clickableInner = firstMsgBubble!.querySelector('div[class*="rounded-[18px]"]');
    expect(clickableInner).not.toBeNull();
    fireEvent.contextMenu(clickableInner!, { clientX: 200, clientY: 220 });
    expect(screen.getByRole('menu', { name: '消息操作菜单' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('menuitem', { name: '引用回复' }));
    expect(screen.getByText(/回复 我/)).toBeInTheDocument();

    // Right-click on sidebar chat row opens 会话操作菜单
    const alertRow = screen.getByText('系统告警').closest('button');
    expect(alertRow).not.toBeNull();
    fireEvent.contextMenu(alertRow!, { clientX: 100, clientY: 160 });
    expect(screen.getByRole('menu', { name: '会话操作菜单' })).toBeInTheDocument();

    // Live message_reaction transitions render Telegram-style reaction capsule (👀 -> 👌) under user message
    act(() => {
      harness.emit({
        type: 'im_pts',
        event: {
          pts: 11,
          eventType: 'message_reaction',
          chatId: 'assistant:main',
          topicId: null,
          payload: { messageId: 'msg-1', reactionState: 'working' },
        },
      });
    });
    expect(screen.getByLabelText('Agent 正在处理')).toHaveTextContent('👀');

    act(() => {
      harness.emit({
        type: 'im_pts',
        event: {
          pts: 12,
          eventType: 'message_reaction',
          chatId: 'assistant:main',
          topicId: null,
          payload: { messageId: 'msg-1', reactionState: 'done' },
        },
      });
    });
    expect(screen.getByLabelText('Agent 已完成')).toHaveTextContent('👌');

    // Aborting an active thinking capsule removes the placeholder cleanly and renders only the single system stop pill
    act(() => {
      harness.emit({
        type: 'im_stream',
        frame: {
          chatId: 'assistant:main',
          topicId: null,
          messageId: 'msg-abort-stream',
          textMd: '✨ **Antigravity** · `neon-med`\n\n🧠 思考中…',
          status: 'streaming',
        },
      });
    });
    expect(screen.getByText('思考中…')).toBeInTheDocument();

    act(() => {
      harness.emit({
        type: 'im_stream',
        frame: {
          chatId: 'assistant:main',
          topicId: null,
          messageId: 'msg-abort-stream',
          textMd: '',
          status: 'aborted',
        },
      });
    });
    expect(screen.queryByText('思考中…')).toBeNull();
    expect(screen.queryByText(/处理完成/)).toBeNull();

    act(() => {
      harness.emit({
        type: 'im_pts',
        event: {
          pts: 13,
          eventType: 'message_created',
          chatId: 'assistant:main',
          topicId: null,
          payload: {
            message: {
              ...SAMPLE_MESSAGES[0]!,
              id: 'msg-stop-pill',
              seq: 3,
              senderRole: 'system',
              senderName: 'System',
              msgKind: 'system',
              status: 'aborted',
              textMd: '已停止当前任务',
            },
          },
        },
      });
    });
    expect(screen.getByText('已停止当前任务')).toBeInTheDocument();
  });

  it('Batch 1 regressions: preserves reference identity on no-op im_stream frames, clears sticky running session on terminal im_stream, supports closed-topic reopen + disabled reason, surfaces cached-feed channel errors, and guards cross-channel actions', async () => {
    // 0. applyStreamFrameToMessages returns exact original reference on no-op branches
    const canonicalList: ImDisplayMessage[] = [
      { ...SAMPLE_MESSAGES[0]! },
      { ...SAMPLE_MESSAGES[1]! },
    ];
    expect(
      applyStreamFrameToMessages(canonicalList, {
        chatId: 'assistant:main',
        topicId: null,
        messageId: 'msg-2',
        textMd: 'late trailing chunk',
        status: 'streaming',
      }),
    ).toBe(canonicalList);
    expect(
      applyStreamFrameToMessages(canonicalList, {
        chatId: 'assistant:main',
        topicId: null,
        messageId: 'unknown-msg',
        textMd: '',
        status: 'aborted',
      }),
    ).toBe(canonicalList);
    expect(
      applyStreamFrameToMessages(canonicalList, {
        chatId: 'assistant:main',
        topicId: null,
        messageId: 'unknown-msg',
        textMd: 'orphan final',
        status: 'final',
      }),
    ).toBe(canonicalList);

    // 1. Setup: assistant:main without pending approval so header renders '运行中' while running
    const harness = createImTestHarness({ connected: true });
    vi.mocked(harness.imApi.listChats).mockResolvedValue({
      ok: true,
      latestPts: 10,
      chats: [
        { ...SAMPLE_CHATS[0]!, hasPendingApproval: false, isRunning: true },
        SAMPLE_CHATS[1]!,
        SAMPLE_CHATS[2]!,
        {
          ...SAMPLE_CHATS[2]!,
          id: 'channel:cron',
          title: '定时任务',
          pinnedRank: 40,
        },
      ],
    });
    vi.mocked(harness.imApi.listTopics).mockResolvedValue({
      ok: true,
      topics: [
        {
          ...SAMPLE_TOPICS[0]!,
          id: 'topic-closed',
          title: '已归档专题',
          status: 'closed',
          unreadCount: 1,
          readSeq: 0,
          lastSeq: 2,
        },
      ],
    });
    vi.mocked(harness.imApi.getMessages).mockResolvedValueOnce({
      ok: true,
      messages: [...SAMPLE_MESSAGES],
      hasMore: false,
      latestPts: 10,
      session: { ...SAMPLE_SESSION, status: 'running' },
    });

    const onNotify = vi.fn();
    const { rerender } = render(
      <LocalImView
        api={harness.api}
        isActive={true}
        focusTarget={null}
        onClearFocusTarget={vi.fn()}
        onNotify={onNotify}
      />,
    );

    // Wait for initial assistant:main load (session starts in 'running' -> header shows 运行中)
    await waitFor(() => {
      expect(screen.getByText('运行中')).toBeInTheDocument();
    });

    // Repeated streaming frames while already running must keep running without churn, and terminal frame must clear sticky '运行中'
    act(() => {
      harness.emit({
        type: 'im_stream',
        frame: {
          chatId: 'assistant:main',
          topicId: null,
          messageId: 'msg-run-1',
          textMd: 'chunk 1',
          status: 'streaming',
        },
      });
      harness.emit({
        type: 'im_stream',
        frame: {
          chatId: 'assistant:main',
          topicId: null,
          messageId: 'msg-run-1',
          textMd: 'chunk 1 + 2',
          status: 'streaming',
        },
      });
    });
    expect(screen.getByText('运行中')).toBeInTheDocument();

    act(() => {
      harness.emit({
        type: 'im_stream',
        frame: {
          chatId: 'assistant:main',
          topicId: null,
          messageId: 'msg-run-1',
          textMd: 'chunk 1 + 2 done',
          status: 'final',
        },
      });
    });
    await waitFor(() => {
      expect(screen.queryByText('运行中')).toBeNull();
    });

    // 2. Background message while isActive=false increments unread; returning (isActive=true) marks viewed scope read
    rerender(
      <LocalImView
        api={harness.api}
        isActive={false}
        focusTarget={null}
        onClearFocusTarget={vi.fn()}
        onNotify={onNotify}
      />,
    );
    const markReadBeforeReturn = vi.mocked(harness.imApi.markRead).mock.calls.length;
    act(() => {
      harness.emit({
        type: 'im_pts',
        event: {
          pts: 11,
          eventType: 'message_created',
          chatId: 'assistant:main',
          topicId: null,
          payload: {
            message: {
              ...SAMPLE_MESSAGES[1]!,
              id: 'msg-bg-3',
              seq: 3,
              card: null,
              textMd: '后台到达的新消息',
            },
          },
        },
      });
    });
    expect(vi.mocked(harness.imApi.markRead).mock.calls.length).toBe(markReadBeforeReturn);

    rerender(
      <LocalImView
        api={harness.api}
        isActive={true}
        focusTarget={null}
        onClearFocusTarget={vi.fn()}
        onNotify={onNotify}
      />,
    );
    await waitFor(() => {
      expect(harness.imApi.markRead).toHaveBeenCalledWith({
        chatId: 'assistant:main',
        topicId: undefined,
        readSeq: 3,
      });
    });

    // 3. Select closed topic from inline expanded Forum -> composer disabled with contextual reason + header has 重新打开
    await waitFor(() => {
      expect(screen.getByText('已归档专题')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByText('已归档专题'));
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: '已归档专题' })).toBeInTheDocument();
    });
    const closedTextarea = screen.getByLabelText('发送消息输入框') as HTMLTextAreaElement;
    expect(closedTextarea).toBeDisabled();
    expect(
      screen.getByText(/该专题已关闭，点击顶部「重新打开」后可继续对话/),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '重新打开' }));
    await waitFor(() => {
      expect(harness.imApi.patchTopic).toHaveBeenCalledWith({
        chatId: 'forum:proj',
        topicId: 'topic-closed',
        status: 'open',
      });
    });
    await waitFor(() => {
      expect(screen.getByLabelText('发送消息输入框')).not.toBeDisabled();
    });

    // 4. Collapse forum inline (parent forum unreadCount decremented from 1 -> 0 after reading topic-closed!)
    const forumButton = screen
      .getAllByText('研发专题组')
      .map((el) => el.closest('button'))
      .find((btn): btn is HTMLButtonElement => btn !== null);
    expect(forumButton).toBeDefined();
    fireEvent.click(forumButton!);
    expect(forumButton!.textContent).toMatch(/专题更新$/);

    // 5. Switch to channel:alerts -> cached feed refresh error surfaces dismissible inline banner
    fireEvent.click(screen.getByText('系统告警'));
    await waitFor(() => {
      expect(screen.getByText('Telegram Bot 长轮询超时 3 次')).toBeInTheDocument();
    });

    vi.mocked(harness.imApi.getChannelFeed).mockResolvedValueOnce({
      ok: false,
      message: '上游频道接口超时 504',
    });
    fireEvent.click(screen.getByRole('button', { name: '刷新频道内容' }));
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('上游频道接口超时 504');
    });
    expect(screen.getByText('Telegram Bot 长轮询超时 3 次')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '关闭频道错误提示' }));
    expect(screen.queryByText('上游频道接口超时 504')).toBeNull();

    // 6. Cross-channel runAction race: start slow action on alerts, switch to cron, late alerts response must NOT overwrite cron
    let resolveSlowAlertAction: (() => void) | null = null;
    vi.mocked(harness.imApi.runChannelAction).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSlowAlertAction = () =>
            resolve({
              ok: true,
              message: '已确认告警 #101',
              feed: {
                kind: 'alerts',
                channelId: 'channel:alerts',
                available: true,
                unackedCount: 0,
                alerts: [],
                rules: [],
              },
            });
        }),
    );
    fireEvent.click(screen.getByRole('button', { name: '确认已读' }));
    fireEvent.click(screen.getByText('定时任务'));
    await waitFor(() => {
      expect(screen.getByText('每日仓库巡检')).toBeInTheDocument();
    });
    await act(async () => {
      resolveSlowAlertAction?.();
      await Promise.resolve();
    });
    expect(screen.getByText('每日仓库巡检')).toBeInTheDocument();
    expect(screen.queryByText('告警规则')).toBeNull();
  });

  it('Batch 1 regressions: disabledByUser offline pane promotes settings CTA and hides manual-start copy', async () => {
    const harness = createImTestHarness({ connected: false });
    vi.mocked(harness.imApi.getStatus).mockResolvedValue({
      connected: false,
      enabled: false,
      url: 'http://127.0.0.1:3890',
      hasToken: false,
      version: null,
      latestPts: 0,
      unreadTotal: 0,
      activeRunsCount: 0,
      error: null,
      defaultBackend: 'antigravity',
      defaultModel: 'gemini-4-hydrogen',
      defaultEffort: 'medium',
    });
    const onOpenSettings = vi.fn();

    render(
      <LocalImView
        api={harness.api}
        focusTarget={null}
        onClearFocusTarget={vi.fn()}
        onOpenSettings={onOpenSettings}
        onNotify={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('Agent IM 桌面桥接已关闭')).toBeInTheDocument();
    });
    const enableBtn = screen.getByRole('button', { name: '前往设置开启桥接' });
    expect(enableBtn).toBeInTheDocument();
    expect(screen.queryByText('npm start')).toBeNull();

    fireEvent.click(enableBtn);
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
  });

  it('Batch 2: enforces byte-bounded true LRU image cache, in-flight dedup, protocol URL validation, disconnect isRunning clearing, and inactive scope cap', async () => {
    // 1. True LRU recency refresh + entry count & byte budget enforcement
    const cache = new Map<string, ImAttachmentImage>();
    putBoundedImageCache(cache, 'a', { dataUrl: 'x'.repeat(10), name: 'a.png', sizeBytes: 10 }, 3, 25);
    putBoundedImageCache(cache, 'b', { dataUrl: 'y'.repeat(10), name: 'b.png', sizeBytes: 10 }, 3, 25);
    // Access 'a' -> promotes 'a' above 'b' so 'b' becomes LRU
    expect(getBoundedImageCache(cache, 'a')?.name).toBe('a.png');
    // Insert 'c' (10 bytes -> total 30 > 25) -> evicts 'b' (LRU), keeps 'a' and 'c'!
    putBoundedImageCache(cache, 'c', { dataUrl: 'z'.repeat(10), name: 'c.png', sizeBytes: 10 }, 3, 25);
    expect(Array.from(cache.keys())).toEqual(['a', 'c']);
    // Single entry exceeding maxBytes is never stored and does not wipe existing cache
    putBoundedImageCache(cache, 'huge', { dataUrl: 'h'.repeat(30), name: 'huge.png', sizeBytes: 30 }, 3, 25);
    expect(Array.from(cache.keys())).toEqual(['a', 'c']);

    // 2. Protocol URL builder validation
    expect(buildImMediaProtocolUrl('att_123-a.png', { thumb: true })).toBe(
      'spacefold-im-media://attachment/att_123-a.png?thumb=1',
    );
    expect(buildImMediaProtocolUrl('att_123-a.png')).toBe(
      'spacefold-im-media://attachment/att_123-a.png',
    );
    expect(buildImMediaProtocolUrl('../etc/passwd')).toBeNull();
    expect(buildImMediaProtocolUrl('a/b')).toBeNull();

    // 3. In-flight fetch deduplication
    const harness = createImTestHarness({ connected: true });
    let resolveFetch: (() => void) | null = null;
    vi.mocked(harness.imApi.getAttachmentData).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFetch = () =>
            resolve({
              ok: true,
              dataUrl: 'data:image/png;base64,BBBB',
              mimeType: 'image/png',
              name: 'dedup.png',
              sizeBytes: 32,
            });
        }),
    );
    const p1 = fetchAttachmentImageDeduped(harness.api, cache, 'att-dedup');
    const p2 = fetchAttachmentImageDeduped(harness.api, cache, 'att-dedup');
    expect(harness.imApi.getAttachmentData).toHaveBeenCalledTimes(1);
    resolveFetch!();
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual(r2);

    // 4. Inactive scope cap in messagesByScope (keeps active + streaming + at most MAX_INACTIVE_MESSAGE_SCOPES)
    const scopesRecord: Record<string, string[]> = { 'active::': ['a'], 'streaming::': ['s'] };
    const accessOrder: string[] = ['active::', 'streaming::'];
    for (let i = 0; i < MAX_INACTIVE_MESSAGE_SCOPES + 4; i += 1) {
      const key = `idle-${i}::`;
      scopesRecord[key] = [`m-${i}`];
      accessOrder.push(key);
    }
    const pruned = pruneInactiveMessageScopes(
      scopesRecord,
      'active::',
      new Set(['streaming::']),
      accessOrder,
    );
    expect('active::' in pruned).toBe(true);
    expect('streaming::' in pruned).toBe(true);
    expect(Object.keys(pruned).length).toBe(MAX_INACTIVE_MESSAGE_SCOPES + 2);
    // Oldest 4 inactive scopes evicted, newest retained
    expect('idle-0::' in pruned).toBe(false);
    expect('idle-3::' in pruned).toBe(false);
    expect(`idle-${MAX_INACTIVE_MESSAGE_SCOPES + 3}::` in pruned).toBe(true);
    // Already bounded returns exact original reference
    expect(
      pruneInactiveMessageScopes(pruned, 'active::', new Set(['streaming::']), accessOrder),
    ).toBe(pruned);

    // 5. Disconnect (`im_status` connected: false) clears stale `isRunning` on chats & running header badge
    vi.mocked(harness.imApi.listChats).mockResolvedValue({
      ok: true,
      latestPts: 10,
      chats: [{ ...SAMPLE_CHATS[0]!, hasPendingApproval: false, isRunning: true }],
    });
    vi.mocked(harness.imApi.getMessages).mockResolvedValue({
      ok: true,
      messages: [...SAMPLE_MESSAGES],
      hasMore: false,
      latestPts: 10,
      session: { ...SAMPLE_SESSION, status: 'running' },
    });

    render(
      <LocalImView
        api={harness.api}
        isActive={true}
        focusTarget={null}
        onClearFocusTarget={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('运行中')).toBeInTheDocument();
    });

    // Simulate engine disconnect -> running state cleared cleanly
    act(() => {
      harness.emit({
        type: 'im_status',
        status: {
          connected: false,
          enabled: true,
          url: 'http://127.0.0.1:3890',
          hasToken: true,
          version: '1.0.0',
          latestPts: 10,
          unreadTotal: 0,
          activeRunsCount: 0,
          error: 'SSE 连接断开',
        },
      });
    });

    // Reconnect (without re-hydrating since chats already loaded) -> stale '运行中' MUST remain cleared!
    act(() => {
      harness.emit({
        type: 'im_status',
        status: {
          connected: true,
          enabled: true,
          url: 'http://127.0.0.1:3890',
          hasToken: true,
          version: '1.0.0',
          latestPts: 10,
          unreadTotal: 0,
          activeRunsCount: 0,
          error: null,
        },
      });
    });

    await waitFor(() => {
      expect(screen.queryByText('运行中')).toBeNull();
    });
  });

  it('renders quick compact button on context_bloat alerts and invokes compact_session action', async () => {
    const harness = createImTestHarness();
    vi.mocked(harness.imApi.getChannelFeed).mockResolvedValue({
      ok: true as const,
      feed: {
        kind: 'alerts' as const,
        channelId: 'channel:alerts' as const,
        available: true,
        unackedCount: 2,
        alerts: [
          {
            id: 202,
            ruleKey: 'context_bloat',
            scopeKey: 'localim:dm:assistant:main',
            severity: 'warn' as const,
            title: '主助手 上下文偏长',
            message: '会话「主助手」（localim）本轮输入已达 320,000 tokens，建议执行 /compact 压缩上下文。',
            metricValue: 320_000,
            threshold: 300_000,
            delivered: true,
            deliveryTarget: 'localim:channel:alerts',
            createdAt: '2026-12-09T03:00:00.000Z',
            createdAtMs: Date.parse('2026-12-09T03:00:00.000Z'),
          },
          {
            id: 203,
            ruleKey: 'channel_disconnected',
            scopeKey: 'telegram',
            severity: 'error' as const,
            title: '通道连接中断',
            message: 'Telegram Bot 断开',
            delivered: true,
            createdAt: '2026-12-09T02:50:00.000Z',
            createdAtMs: Date.parse('2026-12-09T02:50:00.000Z'),
          },
        ],
        rules: [
          {
            ruleKey: 'context_bloat',
            title: '会话上下文膨胀',
            description: '单次运行的输入 Token 达到阈值，建议对会话执行 /compact 压缩上下文。',
            severity: 'warn' as const,
            enabled: true,
            threshold: 300_000,
            thresholdUnit: 'tokens',
            cooldownSec: 3600,
            updatedAt: '2026-12-09T00:00:00.000Z',
          },
        ],
      },
    });

    render(
      <LocalImView
        api={harness.api}
        focusTarget={null}
        onClearFocusTarget={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('系统告警')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByText('系统告警'));

    await waitFor(() => {
      expect(screen.getByText('主助手 上下文偏长')).toBeInTheDocument();
    });

    // Only the context_bloat card gets the quick compact button (1 button total, not 2)
    const compactButtons = screen.getAllByRole('button', { name: '压缩上下文' });
    expect(compactButtons).toHaveLength(1);
    expect(screen.queryByText(/投递异常/)).toBeNull();

    fireEvent.click(compactButtons[0]!);
    await waitFor(() => {
      expect(harness.imApi.runChannelAction).toHaveBeenCalledWith({
        channelId: 'channel:alerts',
        action: {
          type: 'compact_session',
          sessionKey: 'localim:dm:assistant:main',
          alertId: 202,
        },
      });
    });
  });

  it('allows stop while another action is in-flight, immediately clears isRunning on stop, and clears draft/unread on user message_created', async () => {
    const harness = createImTestHarness();
    const runningChat: LocalImChat = {
      ...SAMPLE_CHATS[0]!,
      isRunning: true,
      hasPendingApproval: false,
      draftText: 'stale draft from before',
    };
    vi.mocked(harness.imApi.listChats).mockResolvedValue({
      ok: true as const,
      latestPts: 10,
      chats: [runningChat, ...SAMPLE_CHATS.slice(1)],
    });
    vi.mocked(harness.imApi.getMessages).mockResolvedValue({
      ok: true as const,
      messages: [
        {
          id: 'm-user-1',
          chatId: 'assistant:main',
          topicId: null,
          seq: 1,
          senderRole: 'user',
          senderName: '我',
          msgKind: 'text',
          textMd: '执行长任务',
          status: 'sent',
          reactionState: 'working',
          attachments: [],
          createdAt: '2026-12-08T10:00:00.000Z',
        },
      ],
      hasMore: false,
      latestPts: 10,
      session: { ...SAMPLE_SESSION, status: 'running' },
    });

    let resolveModelSwitch!: () => void;
    vi.mocked(harness.imApi.sendAction).mockImplementation(async (input) => {
      if (input.action.type === 'model_select') {
        await new Promise<void>((resolve) => {
          resolveModelSwitch = resolve;
        });
        return { ok: true as const, session: { ...SAMPLE_SESSION, status: 'running' } };
      }
      if (input.action.type === 'stop') {
        return { ok: true as const, session: { ...SAMPLE_SESSION, status: 'idle' } };
      }
      return { ok: true as const };
    });

    render(
      <LocalImView
        api={harness.api}
        focusTarget={null}
        onClearFocusTarget={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('运行中')).toBeInTheDocument();
    });
    const composer = screen.getByPlaceholderText(/输入消息/) as HTMLTextAreaElement;
    expect(composer.value).toBe('stale draft from before');

    // Trigger a slow model_select action first
    fireEvent.click(screen.getByTitle('点击切换执行后端、模型与思考深度'));
    fireEvent.click(await screen.findByText('Claude Sonnet 5.5'));

    // Even while model_select is in-flight, the Stop button MUST remain enabled and work immediately!
    const stopBtn = screen.getByTitle('停止当前执行');
    expect(stopBtn).not.toBeDisabled();
    fireEvent.click(stopBtn);

    await waitFor(() => {
      expect(harness.imApi.sendAction).toHaveBeenCalledWith({
        chatId: 'assistant:main',
        action: { type: 'stop', topicId: undefined },
      });
    });

    // Resolving stop with status: 'idle' MUST clear header '运行中' immediately (patching chat.isRunning)
    await waitFor(() => {
      expect(screen.queryByText('运行中')).toBeNull();
    });
    resolveModelSwitch();

    // User message_created from another device clears local draft cleanly
    act(() => {
      harness.emit({
        type: 'im_pts',
        event: {
          pts: 11,
          eventType: 'message_created',
          chatId: 'assistant:main',
          payload: {
            message: {
              id: 'm-user-mobile',
              chatId: 'assistant:main',
              topicId: null,
              seq: 4,
              senderRole: 'user',
              senderName: '我',
              msgKind: 'text',
              textMd: '从手机发送',
              status: 'sent',
              reactionState: null,
              attachments: [],
              createdAt: '2026-12-08T10:10:00.000Z',
            },
          },
        },
      });
    });

    await waitFor(() => {
      expect(composer.value).toBe('');
    });
  });

  it('decouples compact_session from intermediate refreshSignal, shows fallback toast + inline error, and disables alert assistant button when disconnected', async () => {
    const harness = createImTestHarness();
    const onNotify = vi.fn();

    const baseAlertsFeed = {
      kind: 'alerts' as const,
      channelId: 'channel:alerts' as const,
      available: true,
      unackedCount: 1,
      alerts: [
        {
          id: 301,
          ruleKey: 'context_bloat',
          scopeKey: 'localim:dm:assistant:main',
          severity: 'warn' as const,
          title: '主助手 上下文偏长',
          message: '上下文超过阈值',
          delivered: true,
          createdAt: '2026-12-09T03:00:00.000Z',
          createdAtMs: Date.parse('2026-12-09T03:00:00.000Z'),
        },
      ],
      rules: [],
    };
    const compactedAlertsFeed = {
      ...baseAlertsFeed,
      unackedCount: 0,
      alerts: [{ ...baseAlertsFeed.alerts[0]!, acknowledgedAt: '2026-12-09T03:05:00.000Z' }],
    };

    vi.mocked(harness.imApi.getChannelFeed).mockResolvedValue({
      ok: true as const,
      feed: baseAlertsFeed,
    });

    let resolveCompact!: () => void;
    vi.mocked(harness.imApi.runChannelAction).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveCompact = () =>
            resolve({
              ok: true as const,
              feed: compactedAlertsFeed,
              message: '',
            });
        }),
    );

    render(
      <LocalImView
        api={harness.api}
        focusTarget={null}
        onClearFocusTarget={vi.fn()}
        onNotify={onNotify}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('系统告警')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByText('系统告警'));
    const compactBtn = await screen.findByRole('button', { name: '压缩上下文' });
    fireEvent.click(compactBtn);

    // Emit an intermediate chat update (refreshSignal bump) while compact_session is in-flight!
    act(() => {
      harness.emit({
        type: 'im_pts',
        event: {
          pts: 20,
          eventType: 'read_updated',
          chatId: 'channel:alerts',
          payload: { unreadCount: 0, readSeq: 5 },
        },
      });
    });
    await new Promise((r) => setTimeout(r, 20));

    // Now resolve compact_session -> its fresh compacted feed MUST apply despite intermediate refreshSignal!
    resolveCompact();
    await waitFor(() => {
      expect(screen.getByText('已确认')).toBeInTheDocument();
    });
    expect(onNotify).toHaveBeenCalledWith('上下文已压缩', 'emerald');

    // Disconnecting disables the "让主助手排查 →" button
    act(() => {
      harness.emit({
        type: 'im_status',
        status: {
          connected: false,
          enabled: true,
          url: 'http://127.0.0.1:3890',
          hasToken: true,
          version: '1.0.0',
          latestPts: 20,
          unreadTotal: 0,
          activeRunsCount: 0,
          error: 'disconnected',
        },
      });
    });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: '让主助手排查 →' })).toBeDisabled();
    });
  });

  it('renders rich Bilibili intel cards with spacefold-im-media cover, duration, badge, UP author, metrics, and graceful error fallback', async () => {
    const harness = createImTestHarness();
    const onNotify = vi.fn();
    vi.mocked(harness.imApi.listChats).mockResolvedValue({
      ok: true as const,
      latestPts: 20,
      chats: [
        ...SAMPLE_CHATS,
        {
          ...SAMPLE_CHATS[2]!,
          id: 'channel:intel',
          title: '情报雷达',
          subtitle: 'B站热门与 RSS 情报',
          avatarGlyph: 'radar',
        },
      ],
    });
    vi.mocked(harness.imApi.getChannelFeed).mockImplementation(async (input) => {
      if (input.channelId === 'channel:intel') {
        return {
          ok: true as const,
          feed: {
            kind: 'intel' as const,
            channelId: 'channel:intel' as const,
            available: true,
            topics: [
              {
                id: 'bili-hot',
                name: 'B站热门',
                description: '热门视频推荐',
                enabled: true,
                refreshCron: '0 */2 * * *',
                refreshCronDescription: '每 2 小时',
                summaryMode: 'template' as const,
                fetchCount: 3,
                cacheHits: 2,
                latestDigest: null,
              },
            ],
            items: [
              {
                itemHash: 'bili-item-hash-1',
                topicId: 'bili-hot',
                sourceId: 'b1',
                sourceLabel: 'B站热门',
                sourceType: 'bilibili',
                title: '现代着色器渲染原理拆解',
                url: 'https://www.bilibili.com/video/BV1demoCover',
                summary: '手把手讲解现代渲染流水线',
                author: 'DemoCreator',
                category: '科技',
                publishedAt: '2026-12-19T06:00:00.000Z',
                coverUrl: 'https://i1.hdslb.com/bfs/archive/demo.jpg',
                metrics: {
                  views: '125万',
                  likes: '8.8万',
                  danmaku: '4320',
                  duration: '12:34',
                  badge: '百万播放',
                },
                fetchedAt: '2026-12-19T07:00:00.000Z',
              },
            ],
            stats: null,
          },
        };
      }
      return {
        ok: true as const,
        feed: {
          kind: 'alerts' as const,
          channelId: 'channel:alerts' as const,
          available: true,
          unackedCount: 0,
          alerts: [],
          rules: [],
        },
      };
    });

    const { container } = render(
      <LocalImView
        api={harness.api}
        focusTarget={null}
        onClearFocusTarget={vi.fn()}
        onNotify={onNotify}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('情报雷达')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByText('情报雷达'));

    await waitFor(() => {
      expect(screen.getByText('现代着色器渲染原理拆解')).toBeInTheDocument();
    });

    const img = container.querySelector('img[src="spacefold-im-media://intel-cover/bili-hot/bili-item-hash-1"]');
    expect(img).not.toBeNull();
    expect(screen.getByText('12:34')).toBeInTheDocument();
    expect(screen.getByText('百万播放')).toBeInTheDocument();
    expect(screen.getByText('UP DemoCreator')).toBeInTheDocument();
    expect(screen.getByText('▶ 125万')).toBeInTheDocument();
    expect(screen.getByText('♥ 8.8万')).toBeInTheDocument();
    expect(screen.getByText('弹 4320')).toBeInTheDocument();

    // Clicking the cover opens the Bilibili video URL
    fireEvent.click(screen.getByRole('button', { name: '打开封面链接：现代着色器渲染原理拆解' }));
    expect(harness.api.openExternalUrl).toHaveBeenCalledWith(
      'https://www.bilibili.com/video/BV1demoCover',
    );

    // If cover fails to load, card gracefully hides broken <img> while preserving badge & text
    fireEvent.error(img!);
    await waitFor(() => {
      expect(
        container.querySelector('img[src="spacefold-im-media://intel-cover/bili-hot/bili-item-hash-1"]'),
      ).toBeNull();
    });
    expect(screen.getByText('现代着色器渲染原理拆解')).toBeInTheDocument();
    expect(screen.getByText('百万播放')).toBeInTheDocument();
  });

  it('renders coverless ranked hot-search intel items with compact rank emblems and suppresses redundant rank boilerplate', async () => {
    const harness = createImTestHarness();
    const onNotify = vi.fn();
    vi.mocked(harness.imApi.listChats).mockResolvedValue({
      ok: true as const,
      latestPts: 20,
      chats: [
        ...SAMPLE_CHATS,
        {
          ...SAMPLE_CHATS[2]!,
          id: 'channel:intel',
          title: '情报雷达',
          subtitle: 'B站热门与实时热搜',
          avatarGlyph: 'radar',
        },
      ],
    });
    vi.mocked(harness.imApi.getChannelFeed).mockImplementation(async (input) => {
      if (input.channelId === 'channel:intel') {
        return {
          ok: true as const,
          feed: {
            kind: 'intel' as const,
            channelId: 'channel:intel' as const,
            available: true,
            topics: [
              {
                id: 'bili-hot',
                name: 'B站每日热门精选',
                description: '热门视频与实时热搜',
                enabled: true,
                refreshCron: '50 11 * * *',
                refreshCronDescription: '每天 11:50',
                summaryMode: 'llm' as const,
                fetchCount: 2,
                cacheHits: 1,
                latestDigest: null,
              },
            ],
            items: [
              // Feed intentionally delivers #5 before #1 (simulating DB ORDER BY id DESC);
              // grouped leaderboard must merge them into one compact card sorted ascending (#1 -> #5).
              {
                itemHash: 'hot-5',
                topicId: 'bili-hot',
                sourceId: 'bili-hotsearch',
                sourceLabel: 'B站实时热搜',
                sourceType: 'bilibili',
                title: 'AI 编程新突破',
                url: 'https://search.bilibili.com/all?keyword=test5',
                summary: 'B站热搜第 5 名（搜索词：AI编程）',
                category: '热搜',
                metrics: { rank: 5, heat: '98.2万' },
                fetchedAt: '2026-12-22T02:00:00.000Z',
              },
              {
                itemHash: 'hot-1',
                topicId: 'bili-hot',
                sourceId: 'bili-hotsearch',
                sourceLabel: 'B站实时热搜',
                sourceType: 'bilibili',
                title: '来看年度挚爱想对你说的话',
                url: 'https://search.bilibili.com/all?keyword=test1',
                summary: 'B站热搜第 1 名',
                category: '热搜',
                metrics: { rank: 1, heat: '367.5万' },
                fetchedAt: '2026-12-22T02:00:00.000Z',
              },
            ],
            stats: null,
          },
        };
      }
      return {
        ok: true as const,
        feed: {
          kind: 'alerts' as const,
          channelId: 'channel:alerts' as const,
          available: true,
          unackedCount: 0,
          alerts: [],
          rules: [],
        },
      };
    });

    render(
      <LocalImView
        api={harness.api}
        focusTarget={null}
        onClearFocusTarget={vi.fn()}
        onNotify={onNotify}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('情报雷达')).toBeInTheDocument();
    });
    fireEvent.click(screen.getByText('情报雷达'));

    await waitFor(() => {
      expect(screen.getByText('来看年度挚爱想对你说的话')).toBeInTheDocument();
    });

    // Grouped into one compact leaderboard card with a single source header (no repeated headers)
    const board = screen.getByRole('region', { name: 'B站实时热搜榜单' });
    expect(board).toBeInTheDocument();
    expect(screen.getAllByText('B站实时热搜')).toHaveLength(1);
    expect(screen.getByText('2 条')).toBeInTheDocument();

    // Rows are sorted ascending (#1 before #5)
    const rows = Array.from(board.querySelectorAll('li'));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent('来看年度挚爱想对你说的话');
    expect(rows[1]).toHaveTextContent('AI 编程新突破');

    // Left rank emblems rendered cleanly
    expect(screen.getByLabelText('热搜第 1 名')).toBeInTheDocument();
    expect(screen.getByLabelText('热搜第 5 名')).toBeInTheDocument();
    // Redundant "B站热搜第 1 名" boilerplate suppressed, while extra search-keyword detail is kept
    expect(screen.queryByText('B站热搜第 1 名')).toBeNull();
    expect(screen.getByText('B站热搜第 5 名（搜索词：AI编程）')).toBeInTheDocument();
    // Duplicate "#1" / "#5" chips omitted, heat remains visible
    expect(screen.queryByText('#1')).toBeNull();
    expect(screen.queryByText('#5')).toBeNull();
    expect(screen.getByText('热度 367.5万')).toBeInTheDocument();
    expect(screen.getByText('热度 98.2万')).toBeInTheDocument();
  });

  it('renders collapsible 2-level built-in forums, inbox unread/pending-approval filters, mark-all-read, unified approval cards (approve/save_draft/deny & 423/409 handling), automation events, and enriched topic header', async () => {
    const onNotify = vi.fn();
    const onOpenExternalUrl = vi.fn();

    const engForum: LocalImChat = {
      id: 'forum:engineering',
      kind: 'forum',
      title: '工程交付',
      subtitle: 'PR 与上线监控',
      avatarGlyph: 'git-branch',
      folder: 'topics',
      pinnedRank: 90,
      mutedUntil: null,
      unreadCount: 2,
      readSeq: 0,
      lastSeq: 6,
      lastMessagePreview: '等待合并审批',
      lastMessageAt: '2026-12-08T10:05:00Z',
      isRunning: false,
      hasPendingApproval: true,
      topicCount: 2,
      openTopicCount: 1,
      pendingApprovalCount: 2,
      createdAt: '2026-12-08T00:00:00Z',
      updatedAt: '2026-12-08T10:05:00Z',
    };
    const autoForum: LocalImChat = {
      id: 'forum:automation',
      kind: 'forum',
      title: '自动化中心',
      subtitle: '工作流与目标',
      avatarGlyph: 'bot',
      folder: 'topics',
      pinnedRank: 80,
      mutedUntil: null,
      unreadCount: 0,
      readSeq: 0,
      lastSeq: 2,
      lastMessagePreview: '已完成日报',
      lastMessageAt: '2026-12-08T09:00:00Z',
      isRunning: false,
      hasPendingApproval: false,
      topicCount: 1,
      openTopicCount: 0,
      pendingApprovalCount: 0,
      createdAt: '2026-12-08T00:00:00Z',
      updatedAt: '2026-12-08T09:00:00Z',
    };

    const prTopic: LocalImTopic = {
      id: 'topic-pr-88',
      chatId: 'forum:engineering',
      title: 'PR #88 · Auth hardening',
      status: 'open',
      pinnedRank: 0,
      sessionKey: 'localim:forum:engineering:topic-pr-88',
      externalKey: 'pr:org/repo#88',
      sourceKind: 'engineering_pr',
      badgeState: 'watching',
      meta: {
        subtitle: 'org/repo · feat/auth',
        repoName: 'sample-repo',
        prNumber: 88,
        prUrl: 'https://github.com/example-org/sample-repo/pull/88',
        links: [
          { label: '打开 PR', url: 'https://github.com/example-org/sample-repo/pull/88' },
        ],
      },
      unreadCount: 2,
      readSeq: 1,
      lastSeq: 4,
      lastMessagePreview: 'PR #88 等待确认',
      lastMessageAt: '2026-12-08T10:05:00Z',
      isRunning: false,
      hasPendingApproval: true,
      pendingApprovalCount: 2,
      createdAt: '2026-12-08T00:00:00Z',
      updatedAt: '2026-12-08T10:05:00Z',
    };
    const mergedTopic: LocalImTopic = {
      id: 'topic-pr-77',
      chatId: 'forum:engineering',
      title: 'PR #77 · Cache cleanup',
      status: 'closed',
      pinnedRank: 0,
      sessionKey: 'localim:forum:engineering:topic-pr-77',
      sourceKind: 'engineering_pr',
      badgeState: 'merged',
      unreadCount: 0,
      readSeq: 4,
      lastSeq: 4,
      lastMessagePreview: '已合并到 main',
      lastMessageAt: '2026-12-08T08:00:00Z',
      isRunning: false,
      hasPendingApproval: false,
      pendingApprovalCount: 0,
      createdAt: '2026-12-08T00:00:00Z',
      updatedAt: '2026-12-08T08:00:00Z',
    };
    const archivedFlowTopic: LocalImTopic = {
      id: 'topic-flow-1',
      chatId: 'forum:automation',
      title: '每日巡检任务',
      status: 'closed',
      pinnedRank: 0,
      sessionKey: 'localim:forum:automation:topic-flow-1',
      sourceKind: 'flow',
      badgeState: 'completed',
      unreadCount: 0,
      readSeq: 2,
      lastSeq: 2,
      lastMessagePreview: '巡检全部通过',
      lastMessageAt: '2026-12-08T09:00:00Z',
      isRunning: false,
      hasPendingApproval: false,
      pendingApprovalCount: 0,
      createdAt: '2026-12-08T00:00:00Z',
      updatedAt: '2026-12-08T09:00:00Z',
    };

    const automationMsg: LocalImMessage = {
      id: 'msg-auto-88',
      seq: 2,
      chatId: 'forum:engineering',
      topicId: 'topic-pr-88',
      senderRole: 'assistant',
      senderName: 'PR Watch',
      msgKind: 'text',
      textMd: '这里是折叠后的详细构建与评审日志内容。',
      card: {
        automationEvent: {
          sourceKind: 'engineering_pr',
          sourceLabel: 'PR Watch',
          headline: 'CI 全部通过，等待 Reviewer 最终确认',
          badgeText: '监控中',
          tone: 'success',
          details: [
            { label: '仓库', value: 'sample-repo' },
            { label: 'PR', value: '#88' },
          ],
          links: [
            { label: '查看 Diff', url: 'https://github.com/example-org/sample-repo/pull/88/files' },
          ],
          collapsible: true,
        },
      },
      attachments: [],
      reactionState: null,
      status: 'final',
      createdAt: '2026-12-08T10:02:00Z',
    };

    const unifiedApprovalMsg: LocalImMessage = {
      id: 'msg-apr-88',
      seq: 3,
      chatId: 'forum:engineering',
      topicId: 'topic-pr-88',
      senderRole: 'assistant',
      senderName: '审批中心',
      msgKind: 'approval',
      textMd: '**回复 #eng-review 确认合入** (`8801`)\n\n向 #eng-review 线程发送 1 条回复消息',
      card: {
        unifiedApproval: {
          approvalId: 'apr_8801',
          shortId: '8801',
          sourceKind: 'slack_reply',
          sourceLabel: 'Slack 评审回复',
          title: '回复 #eng-review 确认合入',
          status: 'pending',
          originPlatform: 'slack',
          originChatLabel: '#eng-review',
          originUrl: 'https://slack.example.com/archives/C1/p123',
          originSenderLabel: 'Reviewer',
          triggerPreview: 'Can we merge PR #88 now?',
          proposedText: 'CI 已绿，已按反馈补齐测试，可以合入。',
          readOnlySummary: '向 #eng-review 线程发送 1 条回复消息',
          needsAttention: true,
          attentionReason: '目标频道为团队公开评审频道',
          allowSaveDraft: true,
        },
      },
      attachments: [],
      reactionState: null,
      status: 'final',
      createdAt: '2026-12-08T10:05:00Z',
    };

    const secondApprovalMsg: LocalImMessage = {
      id: 'msg-apr-89',
      seq: 4,
      chatId: 'forum:engineering',
      topicId: 'topic-pr-88',
      senderRole: 'assistant',
      senderName: '审批中心',
      msgKind: 'approval',
      textMd: '**自动触发 Squash Merge** (`8802`)\n\nSquash merge PR #88 into main',
      card: {
        unifiedApproval: {
          approvalId: 'apr_8802',
          shortId: '8802',
          sourceKind: 'github_merge',
          sourceLabel: 'GitHub 自动合并',
          title: '自动触发 Squash Merge',
          status: 'pending',
          originPlatform: 'github',
          originChatLabel: 'example-org/sample-repo#88',
          proposedText: 'Squash merge PR #88 into main',
          allowSaveDraft: false,
        },
      },
      attachments: [],
      reactionState: null,
      status: 'final',
      createdAt: '2026-12-08T10:06:00Z',
    };

    const harness = createImTestHarness({ connected: true });
    vi.mocked(harness.imApi.listChats).mockResolvedValue({
      ok: true,
      latestPts: 20,
      chats: [
        { ...SAMPLE_CHATS[0]!, unreadCount: 0, hasPendingApproval: false },
        engForum,
        autoForum,
      ],
    });

    vi.mocked(harness.imApi.listTopics).mockImplementation(async (chatId: string) => {
      if (chatId === 'forum:engineering') {
        return { ok: true, topics: [prTopic, mergedTopic] };
      }
      if (chatId === 'forum:automation') {
        return { ok: true, topics: [archivedFlowTopic] };
      }
      return { ok: true, topics: [] };
    });

    vi.mocked(harness.imApi.getMessages).mockImplementation(async (input) => {
      if (input.chatId === 'forum:engineering' && input.topicId === 'topic-pr-88') {
        return {
          ok: true,
          messages: [automationMsg, unifiedApprovalMsg, secondApprovalMsg],
          hasMore: false,
          latestPts: 20,
          session: { ...SAMPLE_SESSION, approvalState: 'none', status: 'idle' },
        };
      }
      return {
        ok: true,
        messages: [...SAMPLE_MESSAGES],
        hasMore: false,
        latestPts: 20,
        session: SAMPLE_SESSION,
      };
    });

    render(
      <LocalImView
        api={harness.api}
        focusTarget={null}
        onClearFocusTarget={vi.fn()}
        onOpenExternalUrl={onOpenExternalUrl}
        onNotify={onNotify}
      />,
    );

    // 1. Preloads & auto-expands 工程交付 inline (open thread visible alongside 主助手); 自动化中心 collapsed (0 open)
    await waitFor(() => {
      expect(screen.getByText('PR #88 · Auth hardening')).toBeInTheDocument();
    });
    expect(screen.getAllByText('主助手').length).toBeGreaterThan(0);
    expect(screen.getByText('自动化中心')).toBeInTheDocument();
    expect(screen.queryByText('每日巡检任务')).not.toBeInTheDocument();

    // Protected built-in forum context menu MUST NOT offer 删除会话
    fireEvent.contextMenu(screen.getByText('工程交付'));
    expect(screen.getByRole('menuitem', { name: '取消置顶' })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: '删除会话' })).not.toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });

    // Expanding 自动化中心 (0 open, 1 closed) smartly displays the archived topic and allows switching to 进行中 with hint
    fireEvent.click(screen.getByText('自动化中心'));
    expect(screen.getByText('每日巡检任务')).toBeInTheDocument();
    const autoTree = screen.getByLabelText('自动化中心 专题列表');
    fireEvent.click(within(autoTree).getByRole('button', { name: /^进行中/ }));
    expect(within(autoTree).getByText('暂无进行中专题')).toBeInTheDocument();
    fireEvent.click(within(autoTree).getByRole('button', { name: /查看已归档 \(1\)/ }));
    expect(screen.getByText('每日巡检任务')).toBeInTheDocument();

    // Collapsing 自动化中心 remembers toggle
    fireEvent.click(screen.getByText('自动化中心'));
    expect(screen.queryByText('每日巡检任务')).not.toBeInTheDocument();

    // 2. Quick inbox filters: 未读 & 待审批
    fireEvent.click(screen.getByRole('button', { name: /^待审批/ }));
    expect(screen.getByText('工程交付')).toBeInTheDocument();
    expect(screen.queryByText('自动化中心')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^待审批/ }));
    expect(screen.getByText('自动化中心')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /^未读/ }));
    expect(screen.getByText('工程交付')).toBeInTheDocument();
    expect(screen.queryByText('自动化中心')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^未读/ }));

    // 3. Mark-all-read button calls api.im.markAllRead and clears unread badges & hides button
    const markAllBtn = screen.getByRole('button', { name: '全部已读' });
    fireEvent.click(markAllBtn);
    await waitFor(() => {
      expect(harness.imApi.markAllRead).toHaveBeenCalledWith({ folder: 'all' });
    });
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: '全部已读' })).not.toBeInTheDocument();
    });

    // 4. Open PR #88 Thread -> inspect enriched header, automation event card & unified approval cards
    fireEvent.click(screen.getByText('PR #88 · Auth hardening'));
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'PR #88 · Auth hardening' })).toBeInTheDocument();
    });

    // Enriched header: clickable 打开 PR link & quick 归档 button
    fireEvent.click(screen.getByRole('button', { name: /打开 PR/ }));
    expect(onOpenExternalUrl).toHaveBeenCalledWith(
      'https://github.com/example-org/sample-repo/pull/88',
    );
    expect(screen.getByRole('button', { name: '归档' })).toBeInTheDocument();

    // Automation event card: headline, metadata chips, clickable Diff link, collapsible body toggle
    expect(screen.getByText('CI 全部通过，等待 Reviewer 最终确认')).toBeInTheDocument();
    expect(screen.getByText('sample-repo')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /查看 Diff/ }));
    expect(onOpenExternalUrl).toHaveBeenCalledWith(
      'https://github.com/example-org/sample-repo/pull/88/files',
    );
    expect(screen.queryByText('这里是折叠后的详细构建与评审日志内容。')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '展开全文' }));
    expect(screen.getByText('这里是折叠后的详细构建与评审日志内容。')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '收起' }));
    expect(screen.queryByText('这里是折叠后的详细构建与评审日志内容。')).not.toBeInTheDocument();

    // Unified Approval Card #8801 (fallback summary textMd is NOT duplicated above the native card)
    expect(screen.getAllByText('回复 #eng-review 确认合入')).toHaveLength(1);
    const firstCard = screen.getByText('回复 #eng-review 确认合入').closest('[data-approval-id]') as HTMLElement;
    expect(firstCard).toBeInTheDocument();
    expect(within(firstCard).getByText('#8801')).toBeInTheDocument();
    expect(within(firstCard).getByText('目标频道为团队公开评审频道')).toBeInTheDocument();
    expect(within(firstCard).getByText('向 #eng-review 线程发送 1 条回复消息')).toBeInTheDocument();
    expect(within(firstCard).getByText('CI 已绿，已按反馈补齐测试，可以合入。')).toBeInTheDocument();
    fireEvent.click(within(firstCard).getByRole('button', { name: /打开来源/ }));
    expect(onOpenExternalUrl).toHaveBeenCalledWith('https://slack.example.com/archives/C1/p123');

    // 4a. 423 Kill Switch surfaces crimson toast and keeps card pending
    vi.mocked(harness.imApi.sendAction).mockResolvedValueOnce({
      ok: false,
      statusCode: 423,
      errorCode: 'KILL_SWITCH',
      message: '全局 Kill Switch 已启用，拒绝外发',
    });
    fireEvent.click(within(firstCard).getByRole('button', { name: '批准' }));
    await waitFor(() => {
      expect(onNotify).toHaveBeenCalledWith('全局 Kill Switch 已启用，拒绝外发', 'crimson');
    });
    expect(within(firstCard).getByRole('button', { name: '批准' })).toBeInTheDocument();

    // 4b. 409 Already Decided surfaces amber toast
    vi.mocked(harness.imApi.sendAction).mockResolvedValueOnce({
      ok: false,
      statusCode: 409,
      errorCode: 'ALREADY_DECIDED',
      message: '该审批已由 Slack 端处理',
    });
    fireEvent.click(within(firstCard).getByRole('button', { name: '存草稿' }));
    await waitFor(() => {
      expect(harness.imApi.sendAction).toHaveBeenLastCalledWith({
        chatId: 'forum:engineering',
        action: {
          type: 'unified_approval',
          approvalId: 'apr_8801',
          decision: 'save_draft',
          messageId: 'msg-apr-88',
          topicId: 'topic-pr-88',
        },
      });
      expect(onNotify).toHaveBeenCalledWith('该审批已由 Slack 端处理', 'amber');
    });

    // 4c. Approve succeeds and locks card #8801 into 已执行 state with resolutionNote
    vi.mocked(harness.imApi.sendAction).mockResolvedValueOnce({
      ok: true,
      message: '已发送到 #eng-review',
      updatedMessage: {
        ...unifiedApprovalMsg,
        card: {
          unifiedApproval: {
            ...unifiedApprovalMsg.card!.unifiedApproval!,
            status: 'executed',
            resolutionNote: '已通过 Spacefold Desk 发送到 #eng-review',
            decidedAt: '2026-12-08T10:06:00Z',
            decidedBy: 'Local IM',
          },
        },
      },
    });
    fireEvent.click(within(firstCard).getByRole('button', { name: '批准' }));
    await waitFor(() => {
      expect(within(firstCard).getByText('已执行')).toBeInTheDocument();
      expect(within(firstCard).getByText('已通过 Spacefold Desk 发送到 #eng-review')).toBeInTheDocument();
    });
    expect(within(firstCard).queryByRole('button', { name: '批准' })).not.toBeInTheDocument();
    expect(within(firstCard).queryByRole('button', { name: '存草稿' })).not.toBeInTheDocument();
    expect(within(firstCard).queryByRole('button', { name: '拒绝' })).not.toBeInTheDocument();

    // 4d. Deny card #8802 (allowSaveDraft=false has no 存草稿 button) -> locks into 已拒绝 state
    const secondCard = screen.getByText('自动触发 Squash Merge').closest('[data-approval-id]') as HTMLElement;
    expect(within(secondCard).queryByRole('button', { name: '存草稿' })).not.toBeInTheDocument();
    vi.mocked(harness.imApi.sendAction).mockResolvedValueOnce({
      ok: true,
      message: '已拒绝合并请求',
      updatedMessage: {
        ...secondApprovalMsg,
        card: {
          unifiedApproval: {
            ...secondApprovalMsg.card!.unifiedApproval!,
            status: 'denied',
            resolutionNote: '人工取消自动合并',
            decidedAt: '2026-12-08T10:07:00Z',
          },
        },
      },
    });
    fireEvent.click(within(secondCard).getByRole('button', { name: '拒绝' }));
    await waitFor(() => {
      expect(harness.imApi.sendAction).toHaveBeenLastCalledWith({
        chatId: 'forum:engineering',
        action: {
          type: 'unified_approval',
          approvalId: 'apr_8802',
          decision: 'deny',
          messageId: 'msg-apr-89',
          topicId: 'topic-pr-88',
        },
      });
      expect(within(secondCard).getByText('已拒绝')).toBeInTheDocument();
      expect(within(secondCard).getByText('人工取消自动合并')).toBeInTheDocument();
    });
    expect(within(secondCard).queryByRole('button', { name: '拒绝' })).not.toBeInTheDocument();

    // 5. Quick archive button in enriched header calls patchTopic(status: 'closed')
    fireEvent.click(screen.getByRole('button', { name: '归档' }));
    await waitFor(() => {
      expect(harness.imApi.patchTopic).toHaveBeenCalledWith({
        chatId: 'forum:engineering',
        topicId: 'topic-pr-88',
        status: 'closed',
      });
    });
  });

  it('supports forum hover quick mark-all-read and context-menu mark-read for forums and individual topics', async () => {
    const engForum: LocalImChat = {
      id: 'forum:engineering',
      kind: 'forum',
      title: '工程交付',
      subtitle: 'PR 与上线监控',
      avatarGlyph: 'git-branch',
      folder: 'topics',
      pinnedRank: 90,
      mutedUntil: null,
      unreadCount: 3,
      readSeq: 0,
      lastSeq: 6,
      lastMessagePreview: 'PR #2015 监控中',
      lastMessageAt: '2026-12-08T10:05:00Z',
      isRunning: false,
      hasPendingApproval: false,
      topicCount: 1,
      openTopicCount: 1,
      pendingApprovalCount: 0,
      createdAt: '2026-12-08T00:00:00Z',
      updatedAt: '2026-12-08T10:05:00Z',
    };
    const prTopic: LocalImTopic = {
      id: 'topic-pr-2015',
      chatId: 'forum:engineering',
      title: 'Office Agent · PR #2015',
      status: 'open',
      pinnedRank: 0,
      sessionKey: 'localim:forum:engineering:topic-pr-2015',
      externalKey: 'pr:org/repo#2015',
      sourceKind: 'engineering_pr',
      badgeState: 'watching',
      unreadCount: 3,
      readSeq: 2,
      lastSeq: 5,
      lastMessagePreview: 'CI 通过',
      lastMessageAt: '2026-12-08T10:05:00Z',
      isRunning: false,
      hasPendingApproval: false,
      pendingApprovalCount: 0,
      createdAt: '2026-12-08T09:00:00Z',
      updatedAt: '2026-12-08T10:05:00Z',
    };

    const harness = createImTestHarness({ connected: true });
    vi.mocked(harness.imApi.listChats).mockResolvedValue({
      ok: true,
      latestPts: 20,
      chats: [{ ...SAMPLE_CHATS[0]!, unreadCount: 0 }, engForum],
    });
    vi.mocked(harness.imApi.listTopics).mockResolvedValue({
      ok: true,
      topics: [prTopic],
    });
    vi.mocked(harness.imApi.markRead).mockResolvedValue({
      ok: true,
      unreadCount: 0,
      pts: 21,
    });
    vi.mocked(harness.imApi.markAllRead).mockResolvedValue({
      ok: true,
      markedCount: 1,
      unreadTotal: 0,
      pts: 22,
    });

    render(
      <LocalImView
        api={harness.api}
        focusTarget={null}
        onClearFocusTarget={vi.fn()}
        onOpenExternalUrl={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    const topicBtn = await screen.findByRole('button', { name: /Office Agent · PR #2015/ });
    // 1. Right-click single topic -> 标为已读 calls markRead with topic lastSeq
    fireEvent.contextMenu(topicBtn);
    fireEvent.click(await screen.findByRole('menuitem', { name: '标为已读' }));
    await waitFor(() => {
      expect(harness.imApi.markRead).toHaveBeenCalledWith({
        chatId: 'forum:engineering',
        topicId: 'topic-pr-2015',
        readSeq: 5,
      });
    });

    // 2. Hover quick mark-forum-read button when unread > 0 calls markAllRead({ chatId })
    cleanup();
    const harness2 = createImTestHarness({ connected: true });
    vi.mocked(harness2.imApi.listChats).mockResolvedValue({
      ok: true,
      latestPts: 20,
      chats: [{ ...SAMPLE_CHATS[0]!, unreadCount: 0 }, engForum],
    });
    vi.mocked(harness2.imApi.listTopics).mockResolvedValue({
      ok: true,
      topics: [prTopic],
    });
    vi.mocked(harness2.imApi.markAllRead).mockResolvedValue({
      ok: true,
      markedCount: 1,
      unreadTotal: 0,
      pts: 23,
    });
    render(
      <LocalImView
        api={harness2.api}
        focusTarget={null}
        onClearFocusTarget={vi.fn()}
        onOpenExternalUrl={vi.fn()}
        onNotify={vi.fn()}
      />,
    );
    const quickMarkForumBtn = await screen.findByRole('button', {
      name: '将 工程交付 全部标为已读',
    });
    fireEvent.click(quickMarkForumBtn);
    await waitFor(() => {
      expect(harness2.imApi.markAllRead).toHaveBeenCalledWith({
        chatId: 'forum:engineering',
      });
    });
  });

  it('renders unified illustrated artwork for mascot & 7 core IM icons with SVG fallback on image error', () => {
    const { container } = render(
      <div>
        <ImAvatar forceMascot size="md" />
        <ImAvatar glyphOverride="git-pull-request" size="md" />
        <ImAvatar glyphOverride="workflow" size="md" />
        <ImAvatar glyphOverride="bell" size="md" />
        <ImAvatar glyphOverride="sun" size="md" />
        <ImAvatar glyphOverride="clock" size="md" />
        <ImAvatar glyphOverride="radar" size="md" />
        <ImAvatar glyphOverride="slack" size="md" />
        <ImAvatar glyphOverride="target" size="md" />
      </div>,
    );

    const expectedKinds = [
      'mascot',
      'git-pull-request',
      'workflow',
      'bell',
      'sun',
      'clock',
      'radar',
      'slack',
    ];
    for (const kind of expectedKinds) {
      const img = container.querySelector(`img[data-im-illustration="${kind}"]`);
      expect(img).not.toBeNull();
    }

    // Secondary topic glyph ('target') stays crisp SVG without an illustration image
    expect(container.querySelector('img[data-im-illustration="target"]')).toBeNull();
    expect(container.querySelectorAll('svg').length).toBe(1);

    // Firing onError on an illustrated icon gracefully falls back to its SVG badge
    const bellImg = container.querySelector('img[data-im-illustration="bell"]');
    expect(bellImg).not.toBeNull();
    fireEvent.error(bellImg!);
    expect(container.querySelector('img[data-im-illustration="bell"]')).toBeNull();
    expect(container.querySelectorAll('svg').length).toBe(2);
  });

  it('renders custom Slack reaction GIF in Agent IM reaction capsule when status.reactionEmojis is configured and degrades on error', async () => {
    const harness = createImTestHarness({ connected: true });
    vi.mocked(harness.imApi.getStatus).mockResolvedValue({
      connected: true,
      enabled: true,
      url: 'http://127.0.0.1:3890',
      hasToken: true,
      version: '0.1.0',
      latestPts: 2,
      unreadTotal: 0,
      activeRunsCount: 1,
      reactionEmojis: {
        working: {
          emoji: 'lu-seen',
          imageUrl: 'https://emoji.slack-edge.com/T1/lu-seen/a.gif',
        },
        done: {
          emoji: 'lu-done',
          imageUrl: 'https://emoji.slack-edge.com/T1/lu-done/b.gif',
        },
      },
      error: null,
      errorCode: null,
      defaultBackend: 'antigravity',
      defaultModel: 'gemini-4-hydrogen',
      defaultEffort: 'medium',
    });

    const { container } = render(
      <LocalImView
        api={harness.api}
        focusTarget={null}
        onClearFocusTarget={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    await waitFor(() => {
      const rxImg = container.querySelector('img[data-im-reaction-emoji="lu-done"]');
      expect(rxImg).not.toBeNull();
      expect(rxImg).toHaveAttribute('src', 'https://emoji.slack-edge.com/T1/lu-done/b.gif');
    });

    // If the custom reaction GIF fails to load, degrades cleanly back to built-in Unicode 👌
    const rxImg = container.querySelector('img[data-im-reaction-emoji="lu-done"]')!;
    fireEvent.error(rxImg);
    expect(container.querySelector('img[data-im-reaction-emoji="lu-done"]')).toBeNull();
    expect(screen.getByRole('status', { name: 'Agent 已完成' })).toHaveTextContent('👌');
  });
});
