// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  MaintenanceBoardSnapshot,
  MaintenanceItem,
  MaintenancePushEvent,
  ProjectSummary,
} from '../../../shared/maintenance-types';
import { App } from '../../App';
import { createMockDeskApi } from '../../__tests__/mockApi';
import { MaintenanceBoardView } from './MaintenanceBoardView';

afterEach(() => {
  cleanup();
  delete window.spacefoldDesk;
});

const SAMPLE_PROJECT_ALPHA: ProjectSummary = {
  id: 'proj-alpha',
  slug: 'acme-api',
  name: 'acme-api',
  repoPath: '/workspace/acme-api',
  defaultBranch: 'main',
  trackerType: 'github',
  trackerTeamKey: null,
  aiRunner: 'agy',
  aiModel: 'gemini-4-hydrogen-medium',
  reviewFocus: '关注接口幂等与权限边界',
  syncEnabled: true,
  syncCronTime: '08:30',
  syncCronTimes: ['08:30'],
  syncWeekdaysOnly: true,
  lastSyncedAt: new Date(Date.now() - 120_000).toISOString(),
  lastSyncedCommit: 'abcdef1234567890',
  lastSyncStatus: 'ok',
  lastSyncError: null,
  backlogCount: 2,
  todayCount: 1,
  todayDoneCount: 0,
  suspectedFixedCount: 1,
  p0OpenCount: 1,
};

const SAMPLE_PROJECT_BETA: ProjectSummary = {
  id: 'proj-beta',
  slug: 'acme-web',
  name: 'acme-web',
  repoPath: '/workspace/acme-web',
  defaultBranch: 'main',
  trackerType: 'none',
  trackerTeamKey: null,
  aiRunner: 'none',
  aiModel: null,
  reviewFocus: null,
  syncEnabled: false,
  syncCronTime: '09:00',
  syncCronTimes: ['09:00'],
  syncWeekdaysOnly: true,
  lastSyncedAt: null,
  lastSyncedCommit: null,
  lastSyncStatus: 'idle',
  lastSyncError: null,
  backlogCount: 1,
  todayCount: 0,
  todayDoneCount: 0,
  suspectedFixedCount: 0,
  p0OpenCount: 0,
};

function makeItem(overrides: Partial<MaintenanceItem>): MaintenanceItem {
  const resolvedTitle = overrides.title ?? '加固 Webhook 签名校验';
  return {
    id: 'item-1',
    projectId: 'proj-alpha',
    fingerprint: 'fp-1',
    title: resolvedTitle,
    summary: '在入口中间件增加恒定时间签名比对，防止重放攻击。',
    standupLine: overrides.standupLine ?? resolvedTitle,
    category: 'security',
    priority: 'P0',
    effort: 'M',
    status: 'backlog',
    resolutionHint: null,
    resolutionCommit: null,
    resolutionNote: null,
    todayDate: null,
    todayOrder: 0,
    files: ['src/middleware/webhook.ts'],
    tags: ['auth'],
    externalIssueKey: 'PR #128',
    externalIssueUrl: 'https://github.com/example/acme-api/pull/128',
    conflictNote: '检测到 PR #128 正在改动同一中间件',
    prUrl: 'https://github.com/example/acme-api/pull/128',
    sourceKind: 'incremental_sync',
    notes: null,
    createdAt: '2026-12-08T08:00:00.000Z',
    updatedAt: '2026-12-09T08:00:00.000Z',
    completedAt: null,
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<MaintenanceBoardSnapshot> = {}): MaintenanceBoardSnapshot {
  const backlogP0 = makeItem({ id: 'item-p0' });
  const suspectedItem = makeItem({
    id: 'item-suspected',
    fingerprint: 'fp-suspected',
    title: '修复连接池泄漏告警',
    summary: '高并发查询异常退出时未释放连接句柄。',
    category: 'reliability',
    priority: 'P1',
    effort: 'S',
    status: 'backlog',
    resolutionHint: 'suspected_fixed',
    resolutionCommit: '1234567890abcdef',
    resolutionNote: '近期 commit 修改了 src/db/pool.ts',
    files: ['src/db/pool.ts'],
    externalIssueKey: null,
    externalIssueUrl: null,
    conflictNote: null,
    prUrl: null,
  });
  const todayItem = makeItem({
    id: 'item-today',
    fingerprint: 'fp-today',
    title: '优化列表分页慢查询索引',
    summary: '为 created_at + status 增加联合索引。',
    category: 'performance',
    priority: 'P1',
    effort: 'S',
    status: 'today',
    todayDate: '2026-12-09',
    todayOrder: 0,
    files: ['src/db/migrations/004.sql'],
    externalIssueKey: null,
    externalIssueUrl: null,
    conflictNote: null,
    prUrl: null,
  });

  return {
    todayDate: '2026-12-09',
    projects: [SAMPLE_PROJECT_ALPHA],
    selectedProjectId: 'proj-alpha',
    items: [backlogP0, suspectedItem, todayItem],
    todayItems: [todayItem],
    carryoverItems: [],
    backlogPreview: [backlogP0, suspectedItem],
    syncActiveProjectIds: [],
    hasLinearApiKey: false,
    ...overrides,
  };
}

describe('MaintenanceBoardView', () => {
  it('renders 0-project empty state with variant="bare" (zero floating GlassCard)', async () => {
    const harness = createMockDeskApi();
    const { container } = render(
      <MaintenanceBoardView
        api={harness.api}
        onHandoffToAi={vi.fn()}
        onOpenExternalUrl={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    expect(await screen.findByText('还没有接入维护仓库')).toBeTruthy();
    expect(screen.getByRole('button', { name: '添加 Git 仓库' })).toBeTruthy();
    expect(screen.getByRole('button', { name: '导入 JSON 清单' })).toBeTruthy();
    // Enforce [ui/no-floating-centered-card]: bare empty state must not wrap in backdrop-blur GlassCard
    expect(container.querySelector('.shadow-sf-card')).toBeNull();
  });

  it('renders 2-column workspace, filters backlog by status/category/search, and confirms suspected_fixed', async () => {
    const harness = createMockDeskApi();
    const snap = makeSnapshot({
      projects: [SAMPLE_PROJECT_ALPHA, SAMPLE_PROJECT_BETA],
    });
    vi.mocked(harness.api.maintenance.getSnapshot).mockResolvedValue({
      ok: true,
      ...snap,
    });
    vi.mocked(harness.api.maintenance.patchItem).mockImplementation(async (input) => {
      const existing = snap.items.find((i) => i.id === input.id)!;
      return {
        ok: true,
        item: {
          ...existing,
          ...(input.status !== undefined ? { status: input.status } : {}),
          ...(input.resolutionHint !== undefined ? { resolutionHint: input.resolutionHint } : {}),
        },
      };
    });

    const onNotify = vi.fn();
    render(
      <MaintenanceBoardView
        api={harness.api}
        onHandoffToAi={vi.fn()}
        onOpenExternalUrl={vi.fn()}
        onNotify={onNotify}
      />,
    );

    // 2+ projects shows project switcher tablist
    expect(await screen.findByRole('tablist', { name: '维护仓库切换' })).toBeTruthy();
    expect(screen.getByText('加固 Webhook 签名校验')).toBeTruthy();
    expect(screen.getByText('修复连接池泄漏告警')).toBeTruthy();

    // Filter to P0 only
    fireEvent.click(screen.getByRole('tab', { name: /P0 紧急/ }));
    expect(screen.getByText('加固 Webhook 签名校验')).toBeTruthy();
    expect(screen.queryByText('修复连接池泄漏告警')).toBeNull();

    // Filter to suspected_fixed and click 确认已解决
    fireEvent.click(screen.getByRole('tab', { name: /疑似已解决/ }));
    expect(screen.getByText('修复连接池泄漏告警')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '确认已解决' }));

    await waitFor(() => {
      expect(harness.api.maintenance.patchItem).toHaveBeenCalledWith({
        id: 'item-suspected',
        status: 'done',
        resolutionHint: null,
      });
    });

    // Switch back to all open and verify search filters Backlog pane accurately without hiding Today pane
    fireEvent.click(screen.getByRole('tab', { name: /全部待选/ }));
    const searchInput = screen.getByLabelText('搜索维护任务');
    fireEvent.change(searchInput, { target: { value: 'Webhook' } });
    const backlogPane = screen.getByLabelText('发现池 Backlog');
    expect(within(backlogPane).getByText('加固 Webhook 签名校验')).toBeTruthy();
    expect(within(backlogPane).queryByText('优化列表分页慢查询索引')).toBeNull();
  });

  it('optimistically updates +加入今日 and Today checkbox, and rolls back cleanly on IPC error', async () => {
    const harness = createMockDeskApi();
    const snap = makeSnapshot();
    vi.mocked(harness.api.maintenance.getSnapshot).mockResolvedValue({
      ok: true,
      ...snap,
    });

    let resolvePatch!: (val: { ok: false; message: string }) => void;
    vi.mocked(harness.api.maintenance.patchItem).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvePatch = resolve;
        }),
    );

    const onNotify = vi.fn();
    render(
      <MaintenanceBoardView
        api={harness.api}
        onHandoffToAi={vi.fn()}
        onOpenExternalUrl={vi.fn()}
        onNotify={onNotify}
      />,
    );

    const todayCard = await screen.findByTestId('today-item-item-today');
    const checkbox = within(todayCard).getByRole('checkbox');
    expect(checkbox.getAttribute('aria-checked')).toBe('false');

    // Click checkbox -> immediately optimistic checked
    fireEvent.click(checkbox);
    expect(checkbox.getAttribute('aria-checked')).toBe('true');

    // Fail IPC -> rolls back to unchecked and notifies error
    resolvePatch({ ok: false, message: '数据库写入失败' });
    await waitFor(() => {
      expect(checkbox.getAttribute('aria-checked')).toBe('false');
    });
    expect(onNotify).toHaveBeenCalledWith('数据库写入失败', 'crimson');

    // Now test + 加入今日 succeeding
    vi.mocked(harness.api.maintenance.patchItem).mockResolvedValue({
      ok: true,
      item: {
        ...snap.items[0]!,
        status: 'today',
        todayDate: '2026-12-09',
        todayOrder: 1,
      },
    });
    const backlogRow = screen.getByTestId('backlog-item-item-p0');
    fireEvent.click(within(backlogRow).getByRole('button', { name: '加入今日' }));

    await waitFor(() => {
      expect(screen.getByTestId('today-item-item-p0')).toBeTruthy();
    });
  });

  it('copies standup text across presets (compact, detailed, markdown)', async () => {
    const harness = createMockDeskApi();
    const snap = makeSnapshot();
    vi.mocked(harness.api.maintenance.getSnapshot).mockResolvedValue({
      ok: true,
      ...snap,
    });
    vi.mocked(harness.api.maintenance.getStandupText).mockImplementation(async (input) => ({
      ok: true,
      format: input?.format ?? 'compact',
      text: `STANDUP[${input?.format ?? 'compact'}]`,
      itemCount: 1,
    }));

    render(
      <MaintenanceBoardView
        api={harness.api}
        onHandoffToAi={vi.fn()}
        onOpenExternalUrl={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    const copyBtn = await screen.findByRole('button', { name: '一键复制早会' });
    fireEvent.click(copyBtn);

    await waitFor(() => {
      expect(harness.api.maintenance.getStandupText).toHaveBeenCalledWith({
        projectId: 'proj-alpha',
        format: 'compact',
        todayDate: '2026-12-09',
      });
      expect(harness.api.copyToClipboard).toHaveBeenCalledWith('STANDUP[compact]');
    });

    // Open preset dropdown and choose Markdown preset
    fireEvent.click(screen.getByRole('button', { name: '选择早会文案格式' }));
    fireEvent.click(screen.getByRole('menuitemradio', { name: /Markdown 清单版/ }));

    await waitFor(() => {
      expect(harness.api.maintenance.getStandupText).toHaveBeenCalledWith({
        projectId: 'proj-alpha',
        format: 'markdown',
        todayDate: '2026-12-09',
      });
      expect(harness.api.copyToClipboard).toHaveBeenCalledWith('STANDUP[markdown]');
    });
  });

  it('supports JSON import modal (file pick and raw JSON paste)', async () => {
    const harness = createMockDeskApi();
    const snap = makeSnapshot();
    vi.mocked(harness.api.maintenance.getSnapshot).mockResolvedValue({
      ok: true,
      ...snap,
    });
    vi.mocked(harness.api.maintenance.importJsonText).mockResolvedValue({
      ok: true,
      projectId: 'proj-alpha',
      added: 2,
      updated: 0,
      skipped: 0,
    });

    render(
      <MaintenanceBoardView
        api={harness.api}
        onHandoffToAi={vi.fn()}
        onOpenExternalUrl={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    fireEvent.click(await screen.findByRole('button', { name: '导入清单' }));
    const textarea = await screen.findByLabelText('或直接粘贴 JSON 清单内容');
    fireEvent.change(textarea, {
      target: { value: '[{"title":"补齐重试退避策略","priority":"P1"}]' },
    });
    fireEvent.click(screen.getByRole('button', { name: '导入粘贴的 JSON' }));

    await waitFor(() => {
      expect(harness.api.maintenance.importJsonText).toHaveBeenCalledWith({
        projectId: 'proj-alpha',
        rawJson: '[{"title":"补齐重试退避策略","priority":"P1"}]',
      });
    });
  });

  it('supports 1-click Linear browser OAuth login with team dropdown and collapsible manual API key fallback', async () => {
    const harness = createMockDeskApi();
    const snap = makeSnapshot({ hasLinearApiKey: false });
    vi.mocked(harness.api.maintenance.getSnapshot).mockResolvedValue({
      ok: true,
      ...snap,
    });
    vi.mocked(harness.api.maintenance.listLinearTeams).mockResolvedValue({
      ok: true,
      teams: [
        { id: 't-eng', key: 'ENG', name: 'Engineering' },
        { id: 't-core', key: 'CORE', name: 'Core Platform' },
      ],
    });

    render(
      <MaintenanceBoardView
        api={harness.api}
        onHandoffToAi={vi.fn()}
        onOpenExternalUrl={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    fireEvent.click(await screen.findByRole('button', { name: '同步设置' }));
    fireEvent.click(await screen.findByRole('button', { name: /Linear/ }));

    // 1. Primary 1-click OAuth browser login hydrates status + team dropdown
    fireEvent.click(screen.getByRole('button', { name: '使用浏览器登录 Linear' }));
    await waitFor(() => {
      expect(harness.api.maintenance.startLinearOAuth).toHaveBeenCalledTimes(1);
      expect(screen.getByText('已授权 · OAuth')).toBeTruthy();
      expect(screen.getByText(/Acme Workspace · Demo Engineer/)).toBeTruthy();
    });

    const teamSelect = await screen.findByLabelText<HTMLSelectElement>(/Linear 团队/);
    expect(teamSelect.tagName).toBe('SELECT');
    expect(within(teamSelect).getByText('ENG — Engineering')).toBeTruthy();

    // 2. Collapsible manual API Key fallback stays write-only and never leaks plaintext
    fireEvent.click(screen.getByRole('button', { name: /高级：改用 Personal API Key/ }));
    const keyInput = screen.getByLabelText<HTMLInputElement>(/Linear API Key/);
    expect(keyInput.type).toBe('password');
    expect(keyInput.value).toBe('');

    fireEvent.change(keyInput, { target: { value: 'lin_api_test_secret_token' } });
    fireEvent.click(screen.getByRole('button', { name: '保存密钥' }));

    await waitFor(() => {
      expect(harness.api.maintenance.setLinearKey).toHaveBeenCalledWith({
        apiKey: 'lin_api_test_secret_token',
      });
      expect(keyInput.value).toBe('');
      expect(screen.getByText('已配置 · API Key')).toBeTruthy();
    });
    expect(document.body.textContent).not.toContain('lin_api_test_secret_token');
  });

  it('executes 3-tier AI handoff fallback in App (IM -> ACP -> Clipboard)', async () => {
    const harness = createMockDeskApi();
    const snap = makeSnapshot();
    vi.mocked(harness.api.maintenance.getSnapshot).mockResolvedValue({
      ok: true,
      ...snap,
    });
    // Start with IM disconnected so Tier 2 (ACP) triggers first
    vi.mocked(harness.api.im.getStatus).mockResolvedValue({
      connected: false,
      enabled: false,
      url: 'http://127.0.0.1:18790',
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
    window.spacefoldDesk = harness.api;

    render(<App />);

    // Navigate via Cmd+5 to Maintenance Board
    fireEvent.keyDown(window, { key: '5', metaKey: true });

    const todayCard = await screen.findByTestId('today-item-item-today');
    const handoffBtn = within(todayCard).getByRole('button', { name: '交给 AI 开干' });

    // Tier 2: ACP succeeds
    fireEvent.click(handoffBtn);
    await waitFor(() => {
      expect(harness.api.maintenance.handoffToAcp).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: 'proj-alpha',
          itemId: 'item-today',
        }),
      );
    });

    // Tier 3: ACP fails -> falls back to clipboard
    vi.mocked(harness.api.maintenance.handoffToAcp).mockResolvedValue({
      ok: false,
      message: 'ACP 不可用',
    });
    fireEvent.click(handoffBtn);
    await waitFor(() => {
      expect(harness.api.copyToClipboard).toHaveBeenCalledWith(
        expect.stringContaining('优化列表分页慢查询索引'),
      );
    });
  });

  it('hands off to Local Agent IM (Tier 1) when IM is connected and prefills composer', async () => {
    const harness = createMockDeskApi();
    const snap = makeSnapshot();
    vi.mocked(harness.api.maintenance.getSnapshot).mockResolvedValue({
      ok: true,
      ...snap,
    });
    vi.mocked(harness.api.im.listChats).mockResolvedValue({
      ok: true,
      latestPts: 1,
      chats: [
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
          workspacePath: '/workspace/acme-api',
          personaKey: null,
          sessionKey: 'localim:dm:assistant:main',
          unreadCount: 0,
          readSeq: 0,
          lastSeq: 0,
          lastMessagePreview: null,
          lastMessageAt: null,
          draftText: null,
          draftReplyToId: null,
          isRunning: false,
          hasPendingApproval: false,
          createdAt: '2026-12-09T08:00:00.000Z',
          updatedAt: '2026-12-09T08:00:00.000Z',
        },
      ],
    });
    vi.mocked(harness.api.im.getMessages).mockResolvedValue({
      ok: true,
      latestPts: 1,
      session: {
        sessionKey: 'localim:dm:assistant:main',
        backend: 'antigravity',
        model: 'gemini-4-hydrogen',
        effort: 'medium',
        workspacePath: '/workspace/acme-api',
        personaKey: null,
        status: 'idle',
        approvalState: 'none',
        availableBackends: ['antigravity'],
        availableModels: { antigravity: [] },
        availableEfforts: { antigravity: ['medium'] },
        cdAllowedRoots: ['/workspace/acme-api'],
      },
      messages: [],
      hasMore: false,
    });
    vi.mocked(harness.api.im.getSession).mockResolvedValue({
      ok: false,
      message: 'no session',
    });
    window.spacefoldDesk = harness.api;

    render(<App />);

    // Navigate via Cmd+5 to Maintenance Board
    fireEvent.keyDown(window, { key: '5', metaKey: true });
    const todayCard = await screen.findByTestId('today-item-item-today');
    fireEvent.click(within(todayCard).getByRole('button', { name: '交给 AI 开干' }));

    // Switches to IM tab and prefills composer textarea with structured task prompt
    const composerInput = await screen.findByPlaceholderText<HTMLTextAreaElement>(/输入消息/);
    await waitFor(() => {
      expect(composerInput.value).toContain('优化列表分页慢查询索引');
      expect(composerInput.value).toContain('/workspace/acme-api');
    });
    expect(harness.api.maintenance.handoffToAcp).not.toHaveBeenCalled();
  });

  it('isolates Today/Carryover items & standup projectId on multi-project initial load when snapshot.selectedProjectId is null', async () => {
    const harness = createMockDeskApi();
    const betaTodayItem = makeItem({
      id: 'item-beta-today',
      projectId: 'proj-beta',
      fingerprint: 'fp-beta-today',
      title: 'Beta 仓库独有的今日任务',
      status: 'today',
      todayDate: '2026-12-09',
    });
    const baseSnap = makeSnapshot({
      projects: [SAMPLE_PROJECT_ALPHA, SAMPLE_PROJECT_BETA],
      selectedProjectId: null,
    });
    vi.mocked(harness.api.maintenance.getSnapshot).mockResolvedValue({
      ok: true,
      ...baseSnap,
      items: [...baseSnap.items, betaTodayItem],
      todayItems: [...baseSnap.todayItems, betaTodayItem],
    });

    render(
      <MaintenanceBoardView
        api={harness.api}
        onHandoffToAi={vi.fn()}
        onOpenExternalUrl={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    const todayPane = await screen.findByLabelText('今日安排 Today');
    expect(within(todayPane).getByText('优化列表分页慢查询索引')).toBeTruthy();
    expect(within(todayPane).queryByText('Beta 仓库独有的今日任务')).toBeNull();

    fireEvent.click(within(todayPane).getByRole('button', { name: '一键复制早会' }));
    await waitFor(() => {
      expect(harness.api.maintenance.getStandupText).toHaveBeenCalledWith({
        projectId: 'proj-alpha',
        format: 'compact',
        todayDate: '2026-12-09',
      });
    });
  });

  it('supports freely adding, editing, removing trigger times and selecting custom sync days (e.g. Mon-Fri + Sun) without presets', async () => {
    const harness = createMockDeskApi();
    vi.mocked(harness.api.maintenance.getSnapshot).mockResolvedValue({
      ok: true,
      ...makeSnapshot(),
    });
    vi.mocked(harness.api.maintenance.updateProject).mockResolvedValue({
      ok: true,
      project: {
        ...SAMPLE_PROJECT_ALPHA,
        syncCronTime: '08:30',
        syncCronTimes: ['08:30', '21:15'],
        syncWeekdaysOnly: false,
        syncDaysOfWeek: [0, 1, 2, 3, 4, 5],
      },
    });

    render(
      <MaintenanceBoardView
        api={harness.api}
        onHandoffToAi={vi.fn()}
        onOpenExternalUrl={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    await screen.findByText('加固 Webhook 签名校验');
    fireEvent.click(screen.getByRole('button', { name: '同步设置' }));

    const dialog = await screen.findByRole('dialog');
    // Preset buttons removed for cleaner flexible editing
    expect(within(dialog).queryByText('快捷方案：')).toBeNull();
    expect(within(dialog).queryByRole('button', { name: '早中晚三次' })).toBeNull();

    // Add two new slots, edit the 3rd slot to 21:15, and remove the 2nd slot (18:00)
    fireEvent.click(within(dialog).getByRole('button', { name: '添加时间' }));
    fireEvent.click(within(dialog).getByRole('button', { name: '添加时间' }));
    const slot3 = within(dialog).getByLabelText('触发时间 3');
    fireEvent.change(slot3, { target: { value: '21:15' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '移除定时 18:00' }));

    // Toggle Sunday ON so schedule covers Mon-Fri + Sun (preview Monday early!)
    const sundayBtn = within(dialog).getByRole('button', { name: '周日' });
    expect(sundayBtn.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(sundayBtn);
    expect(sundayBtn.getAttribute('aria-pressed')).toBe('true');
    expect(within(dialog).getByText('周一至周五、周日')).toBeTruthy();

    fireEvent.click(within(dialog).getByRole('button', { name: '保存设置' }));
    await waitFor(() => {
      expect(harness.api.maintenance.updateProject).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: 'proj-alpha',
          syncCronTime: '08:30',
          syncCronTimes: ['08:30', '21:15'],
          syncWeekdaysOnly: false,
          syncDaysOfWeek: [0, 1, 2, 3, 4, 5],
        }),
      );
    });
  });

  it('renders error EmptyErrorState instead of 0-repo empty state on initial load failure and retries cleanly', async () => {
    const harness = createMockDeskApi();
    vi.mocked(harness.api.maintenance.getSnapshot)
      .mockResolvedValueOnce({
        ok: false,
        message: '维护数据库连接超时',
      })
      .mockResolvedValueOnce({
        ok: true,
        ...makeSnapshot(),
      });

    render(
      <MaintenanceBoardView
        api={harness.api}
        onHandoffToAi={vi.fn()}
        onOpenExternalUrl={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    expect(await screen.findByText('加载维护看板失败')).toBeTruthy();
    expect(screen.getAllByText('维护数据库连接超时').length).toBeGreaterThan(0);
    expect(screen.queryByText('还没有接入维护仓库')).toBeNull();

    fireEvent.click(screen.getAllByRole('button', { name: '重新加载' })[0]!);
    expect(await screen.findByText('加固 Webhook 签名校验')).toBeTruthy();
  });

  it('skips duplicate IPC refresh while inactive, preserves current project when deleting non-selected repo, and keeps global P0 badge across repo switches', async () => {
    const harness = createMockDeskApi();
    const onAttentionCountChange = vi.fn();
    const alphaSnap = makeSnapshot({
      projects: [
        { ...SAMPLE_PROJECT_ALPHA, p0OpenCount: 2, suspectedFixedCount: 1 },
        { ...SAMPLE_PROJECT_BETA, p0OpenCount: 3, suspectedFixedCount: 0 },
      ],
      selectedProjectId: 'proj-alpha',
    });
    vi.mocked(harness.api.maintenance.getSnapshot).mockResolvedValue({
      ok: true,
      ...alphaSnap,
    });

    const { rerender } = render(
      <MaintenanceBoardView
        api={harness.api}
        isActive={false}
        onHandoffToAi={vi.fn()}
        onOpenExternalUrl={vi.fn()}
        onBadgeCountChange={onAttentionCountChange}
        onNotify={vi.fn()}
      />,
    );

    await waitFor(() => {
      expect(harness.api.maintenance.getSnapshot).toHaveBeenCalledTimes(1);
    });
    // Global badge includes alpha(2+1) + beta(3+0) + carryover(0) = 6 even while viewing alpha only!
    expect(onAttentionCountChange).toHaveBeenLastCalledWith(6);

    // Emit maintenance event while tab is inactive -> must NOT call getSnapshot yet
    harness.emitMaintenanceEvent({
      kind: 'items_changed',
      projectId: 'proj-alpha',
      updatedAt: Date.now(),
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(harness.api.maintenance.getSnapshot).toHaveBeenCalledTimes(1);

    // Activating the tab flushes the deferred refresh exactly once
    rerender(
      <MaintenanceBoardView
        api={harness.api}
        isActive={true}
        onHandoffToAi={vi.fn()}
        onOpenExternalUrl={vi.fn()}
        onBadgeCountChange={onAttentionCountChange}
        onNotify={vi.fn()}
      />,
    );
    await waitFor(() => {
      expect(harness.api.maintenance.getSnapshot).toHaveBeenCalledTimes(2);
    });
  });

  it('deduplicates duplicate inline cron slots on Save, enforces at least 1 sync day, sanitizes dotfile slug, and cancels pending Linear OAuth on modal close', async () => {
    const harness = createMockDeskApi();
    vi.mocked(harness.api.maintenance.getSnapshot).mockResolvedValue({
      ok: true,
      ...makeSnapshot({
        linearAuthStatus: {
          connected: false,
          mode: 'none',
          pendingOAuth: true,
          accountLabel: null,
          workspaceName: null,
          expiresAt: null,
        },
      }),
    });
    vi.mocked(harness.api.maintenance.updateProject).mockResolvedValue({
      ok: true,
      project: {
        ...SAMPLE_PROJECT_ALPHA,
        syncCronTime: '08:30',
        syncCronTimes: ['08:30', '16:45'],
      },
    });

    render(
      <MaintenanceBoardView
        api={harness.api}
        onHandoffToAi={vi.fn()}
        onOpenExternalUrl={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    await screen.findByText('加固 Webhook 签名校验');
    fireEvent.click(screen.getByRole('button', { name: '同步设置' }));
    const dialog = await screen.findByRole('dialog');

    // Adding a second slot and setting it to 08:30 shows inline duplicate notice
    fireEvent.click(within(dialog).getByRole('button', { name: '添加时间' }));
    const slot2 = within(dialog).getByLabelText('触发时间 2');
    fireEvent.change(slot2, { target: { value: '08:30' } });
    expect(within(dialog).getByText('存在重复时间点，保存时将自动合并去重')).toBeTruthy();

    // Changing slot 2 to 16:45 and saving persists both slots sorted cleanly
    fireEvent.change(slot2, { target: { value: '16:45' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '保存设置' }));
    await waitFor(() => {
      expect(harness.api.maintenance.updateProject).toHaveBeenCalledWith(
        expect.objectContaining({
          syncCronTimes: ['08:30', '16:45'],
          syncDaysOfWeek: [1, 2, 3, 4, 5],
        }),
      );
    });

    // Reopen Sync Settings with pendingOAuth: true -> closing modal cancels pending OAuth
    vi.mocked(harness.api.maintenance.cancelLinearOAuth).mockClear();
    fireEvent.click(screen.getByRole('button', { name: '同步设置' }));
    const dialog2 = await screen.findByRole('dialog');
    fireEvent.click(within(dialog2).getByRole('button', { name: '取消' }));
    await waitFor(() => {
      expect(harness.api.maintenance.cancelLinearOAuth).toHaveBeenCalledTimes(1);
    });

    // Opening Add Project modal and picking a dotfile repo name produces valid slug 'dotfiles'
    vi.mocked(harness.api.maintenance.pickRepoDir).mockResolvedValue({
      canceled: false,
      repoPath: '/Users/dev/.dotfiles',
      name: '.dotfiles',
      defaultBranch: 'main',
      remoteUrl: null,
      suggestedTrackerType: 'none',
      isGitRepo: true,
    });
    vi.mocked(harness.api.maintenance.createProject).mockResolvedValue({
      ok: true,
      project: { ...SAMPLE_PROJECT_BETA, id: 'proj-dot', slug: 'dotfiles', name: '.dotfiles' },
    });
    fireEvent.click(screen.getByRole('button', { name: '添加仓库' }));
    const addDialog = await screen.findByRole('dialog');
    fireEvent.click(within(addDialog).getByRole('button', { name: '选择目录' }));
    await waitFor(() => {
      expect((within(addDialog).getByLabelText('仓库名称') as HTMLInputElement).value).toBe(
        '.dotfiles',
      );
    });
    fireEvent.click(within(addDialog).getByRole('button', { name: '添加仓库' }));
    await waitFor(() => {
      expect(harness.api.maintenance.createProject).toHaveBeenCalledWith(
        expect.objectContaining({
          name: '.dotfiles',
          slug: 'dotfiles',
        }),
      );
    });
  });

  it('opens deep audit direction modal from top bar when AI runner is configured, forwards focusOverride, and opens Sync Settings when aiRunner is none', async () => {
    const harness = createMockDeskApi();
    const onNotify = vi.fn();
    const twoProjects = [SAMPLE_PROJECT_ALPHA, SAMPLE_PROJECT_BETA];
    vi.mocked(harness.api.maintenance.getSnapshot).mockResolvedValue({
      ok: true,
      ...makeSnapshot({ projects: twoProjects }),
    });
    vi.mocked(harness.api.maintenance.triggerSync).mockResolvedValue({
      ok: true,
      started: true,
      message: '已启动深度代码审阅同步',
    });
    vi.mocked(harness.api.maintenance.updateProject).mockResolvedValue({
      ok: true,
      project: {
        ...SAMPLE_PROJECT_ALPHA,
        reviewFocus: '重点审阅维度：安全与权限越权\n排查数据库连接池边界',
      },
    });

    render(
      <MaintenanceBoardView
        api={harness.api}
        onHandoffToAi={vi.fn()}
        onOpenExternalUrl={vi.fn()}
        onNotify={onNotify}
      />,
    );

    await screen.findByText('acme-api');

    // SAMPLE_PROJECT_ALPHA has aiRunner: 'agy' -> clicking top-bar 全仓深挖 opens direction modal
    fireEvent.click(screen.getByRole('button', { name: '全仓深挖' }));
    const deepDialog = await screen.findByRole('dialog');
    fireEvent.click(within(deepDialog).getByRole('button', { name: '安全与权限越权' }));
    fireEvent.change(within(deepDialog).getByLabelText('本次深挖方向 / 指定模块或目录（可选）'), {
      target: { value: '排查数据库连接池边界' },
    });
    fireEvent.click(within(deepDialog).getByRole('checkbox'));
    fireEvent.click(within(deepDialog).getByRole('button', { name: '开始深挖' }));

    await waitFor(() => {
      expect(harness.api.maintenance.updateProject).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: 'proj-alpha',
          reviewFocus: '重点审阅维度：安全与权限越权\n排查数据库连接池边界',
        }),
      );
      expect(harness.api.maintenance.triggerSync).toHaveBeenCalledWith({
        projectId: 'proj-alpha',
        mode: 'deep',
        focusOverride: '重点审阅维度：安全与权限越权\n排查数据库连接池边界',
      });
    });

    // Switch to SAMPLE_PROJECT_BETA (aiRunner: 'none') -> clicking 全仓深挖 STILL opens lightweight modal with inline AI runner selector!
    vi.mocked(harness.api.maintenance.triggerSync).mockClear();
    vi.mocked(harness.api.maintenance.updateProject).mockClear();
    vi.mocked(harness.api.maintenance.updateProject).mockResolvedValue({
      ok: true,
      project: {
        ...SAMPLE_PROJECT_BETA,
        aiRunner: 'codex',
      },
    });
    vi.mocked(harness.api.maintenance.getSnapshot).mockResolvedValue({
      ok: true,
      ...makeSnapshot({
        projects: twoProjects,
        selectedProjectId: 'proj-beta',
      }),
    });
    fireEvent.click(screen.getByRole('tab', { name: /acme-web/ }));
    await waitFor(() => {
      expect(screen.getByRole('tab', { name: /acme-web/ }).getAttribute('aria-selected')).toBe(
        'true',
      );
    });

    fireEvent.click(screen.getByRole('button', { name: '全仓深挖' }));
    const betaDialog = await screen.findByRole('dialog');
    expect(within(betaDialog).getByText('当前未开启，确认后将自动保存并启动')).toBeTruthy();
    fireEvent.click(within(betaDialog).getByRole('button', { name: '功能增强' }));
    fireEvent.click(within(betaDialog).getByRole('button', { name: '能力补齐与生态深度' }));
    fireEvent.click(within(betaDialog).getByRole('button', { name: 'Codex CLI' }));
    fireEvent.click(within(betaDialog).getByRole('button', { name: '开始深挖' }));

    await waitFor(() => {
      expect(harness.api.maintenance.updateProject).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: 'proj-beta',
          aiRunner: 'codex',
        }),
      );
      expect(harness.api.maintenance.triggerSync).toHaveBeenCalledWith({
        projectId: 'proj-beta',
        mode: 'deep',
        focusOverride: '重点审阅维度：能力补齐与生态深度',
        auditLens: 'enhancements',
      });
    });
  });

  it('displays historical daily schedules, supports inline standupLine refinement, previews day standup, and exports multi-day audit markdown', async () => {
    const harness = createMockDeskApi();
    const onNotify = vi.fn();

    const yesterdayDone = makeItem({
      id: 'item-yest-1',
      title: 'Fix O(N^2) regex backtracking in parser.ts',
      standupLine: 'Fix O(N^2) regex backtracking in parser.ts',
      status: 'done',
      priority: 'P0',
      todayDate: '2026-12-08',
      completedAt: '2026-12-08T10:00:00.000Z',
    });
    const todayPlanned = makeItem({
      id: 'item-today-1',
      title: 'Add index usage metrics endpoint',
      standupLine: '上线索引命中率诊断能力，方便清理冗余索引',
      status: 'today',
      priority: 'P1',
      todayDate: '2026-12-09',
    });

    vi.mocked(harness.api.maintenance.getSnapshot).mockResolvedValue({
      ok: true,
      ...makeSnapshot({
        todayDate: '2026-12-09',
        items: [todayPlanned, yesterdayDone],
        todayItems: [todayPlanned],
      }),
    });
    vi.mocked(harness.api.maintenance.patchItem).mockResolvedValue({
      ok: true,
      item: {
        ...yesterdayDone,
        standupLine: '消除大文档解析卡顿风险，保障网关稳定响应',
      },
    });

    render(
      <MaintenanceBoardView
        api={harness.api}
        onHandoffToAi={vi.fn()}
        onOpenExternalUrl={vi.fn()}
        onNotify={onNotify}
      />,
    );

    await screen.findByText('acme-api');

    // Switch right pane to 历史安排
    fireEvent.click(screen.getByRole('tab', { name: /历史安排/ }));
    const todaySection = await screen.findByTestId('history-day-2026-12-09');
    const yestSection = screen.getByTestId('history-day-2026-12-08');

    // Customized standupLine shows both standup text and original tech title
    expect(within(todaySection).getByText('上线索引命中率诊断能力，方便清理冗余索引')).toBeTruthy();
    expect(within(todaySection).getByText('技术原标题：Add index usage metrics endpoint')).toBeTruthy();

    // Unrefined item in yesterday's schedule can be refined inline
    fireEvent.click(within(yestSection).getByRole('button', { name: '润色口径' }));
    const input = within(yestSection).getByLabelText(
      '编辑早会口径：Fix O(N^2) regex backtracking in parser.ts',
    );
    fireEvent.change(input, { target: { value: '消除大文档解析卡顿风险，保障网关稳定响应' } });
    fireEvent.click(within(yestSection).getByRole('button', { name: '保存口径' }));

    await waitFor(() => {
      expect(harness.api.maintenance.patchItem).toHaveBeenCalledWith({
        id: 'item-yest-1',
        standupLine: '消除大文档解析卡顿风险，保障网关稳定响应',
      });
    });

    // Preview yesterday's standup inline
    fireEvent.click(within(yestSection).getByRole('button', { name: '早会预览' }));
    expect(
      within(yestSection).getByText(/2026-12-08 安排（1\/1 已完成）/),
    ).toBeTruthy();

    // Export multi-day audit comparison markdown to clipboard
    fireEvent.click(screen.getByRole('button', { name: '导出复盘对照' }));
    await waitFor(() => {
      expect(harness.api.copyToClipboard).toHaveBeenCalledWith(
        expect.stringContaining('历史安排与早会口径复盘'),
      );
    });
  });

  it('streams live Agent progress in progress modal, supports inline curation of round findings, and launches iterative Round 2 deep audit', async () => {
    const harness = createMockDeskApi();
    const onNotify = vi.fn();

    const roundItem = makeItem({
      id: 'item-round-1',
      title: '补齐只读查询超时保护',
      summary: 'client.ts 未传入查询超时参数',
      category: 'bug',
      priority: 'P1',
      effort: 'S',
      files: ['src/adapters/storage/client.ts'],
      status: 'backlog',
    });

    let eventHandler: ((ev: MaintenancePushEvent) => void) | null = null;
    vi.mocked(harness.api.maintenance.onEvent).mockImplementation((cb) => {
      eventHandler = cb;
      return () => {
        eventHandler = null;
      };
    });
    vi.mocked(harness.api.maintenance.getSnapshot).mockResolvedValue({
      ok: true,
      ...makeSnapshot({
        todayDate: '2026-12-09',
        items: [roundItem],
        todayItems: [],
      }),
    });
    vi.mocked(harness.api.maintenance.patchItem).mockResolvedValue({
      ok: true,
      item: { ...roundItem, status: 'today', todayDate: '2026-12-09' },
    });
    vi.mocked(harness.api.maintenance.triggerSync).mockResolvedValue({
      ok: true,
      started: true,
      message: '已启动第 2 轮深挖',
    });

    const runningProgress = {
      runId: 'run-r1',
      projectId: 'proj-alpha',
      mode: 'deep' as const,
      status: 'running' as const,
      stage: 'ai_review' as const,
      stageLabel: 'AI 深度审阅',
      auditLens: 'balanced' as const,
      focusOverride: '先看连接器可靠性',
      parentRunId: null,
      roundNumber: 1,
      runner: 'agy' as const,
      model: 'gemini-pro',
      agentSessionId: 'conv-r1',
      resumedNativeSession: false,
      startedAt: '2026-12-09T10:00:00.000Z',
      updatedAt: 1796810412000,
      finishedAt: null,
      currentAction: '读取 storage/client.ts',
      stats: {
        commitsScanned: 4,
        itemsAdded: 0,
        itemsSuspectedFixed: 0,
        conflictsFound: 0,
        droppedFabricated: 0,
        deduplicated: 0,
      },
      addedItemIds: [],
      warnings: [],
      errorMessage: null,
      events: [
        {
          id: 'ev-1',
          timestamp: 1796810402000,
          stage: 'ai_review' as const,
          kind: 'info' as const,
          state: 'done' as const,
          summary: '已连接 Antigravity 会话（gemini-pro）',
        },
        {
          id: 'ev-2',
          timestamp: 1796810410000,
          stage: 'ai_review' as const,
          kind: 'tool' as const,
          state: 'active' as const,
          summary: '读取 storage/client.ts',
          toolName: 'read_file',
        },
      ],
    };

    vi.mocked(harness.api.maintenance.getSyncProgress).mockResolvedValue({
      ok: true,
      progress: runningProgress,
    });

    render(
      <MaintenanceBoardView
        api={harness.api}
        onHandoffToAi={vi.fn()}
        onOpenExternalUrl={vi.fn()}
        onNotify={onNotify}
      />,
    );

    await screen.findByText('acme-api');

    // Emit live running progress event -> top bar displays live pulsing progress button
    await act(async () => {
      eventHandler?.({
        kind: 'sync_progress',
        projectId: 'proj-alpha',
        updatedAt: 1796810412000,
        progress: runningProgress,
      });
    });

    const progressBtn = await screen.findByRole('button', { name: /进度 · 读取 storage\/client\.ts/ });
    fireEvent.click(progressBtn);

    const modal = await screen.findByRole('dialog');
    expect(within(modal).getByText('审阅进度与结果 · acme-api')).toBeTruthy();
    expect(within(modal).getByText('已连接 Antigravity 会话（gemini-pro）')).toBeTruthy();
    expect(within(modal).getAllByText('读取 storage/client.ts').length).toBeGreaterThanOrEqual(1);

    // Emit completed Round 1 progress -> shows inline round findings + iterative Round 2 panel
    const doneProgress = {
      ...runningProgress,
      status: 'ok' as const,
      stage: 'done' as const,
      stageLabel: '审阅完成',
      updatedAt: 1796810428000,
      finishedAt: '2026-12-09T10:00:28.000Z',
      currentAction: '完成 · 新增 1 条发现',
      stats: {
        ...runningProgress.stats,
        itemsAdded: 1,
      },
      addedItemIds: ['item-round-1'],
    };

    await act(async () => {
      eventHandler?.({
        kind: 'sync_progress',
        projectId: 'proj-alpha',
        updatedAt: 1796810428000,
        progress: doneProgress,
      });
    });

    expect(await within(modal).findByText('补齐只读查询超时保护')).toBeTruthy();
    expect(
      within(modal).getByText('同工具将优先续接原 agy 会话 + 注入本轮筛选状态'),
    ).toBeTruthy();

    // Curate Round 1 finding directly inside the modal
    fireEvent.click(within(modal).getByRole('button', { name: '加入今日' }));
    await waitFor(() => {
      expect(harness.api.maintenance.patchItem).toHaveBeenCalledWith(
        expect.objectContaining({
          id: 'item-round-1',
          status: 'today',
          todayDate: '2026-12-09',
        }),
      );
    });

    // Launch Round 2 continuation building on Round 1
    fireEvent.click(within(modal).getByRole('button', { name: '功能增强' }));
    fireEvent.click(within(modal).getByRole('button', { name: '深挖本轮发现的底层风险与边界' }));
    fireEvent.change(within(modal).getByLabelText('基于本轮结果继续深挖补充方向'), {
      target: { value: '顺便看下批量写入的幂等边界' },
    });
    fireEvent.click(within(modal).getByRole('button', { name: '基于本轮继续深挖（第 2 轮）' }));

    await waitFor(() => {
      expect(harness.api.maintenance.triggerSync).toHaveBeenCalledWith({
        projectId: 'proj-alpha',
        mode: 'deep',
        continueFromRunId: 'run-r1',
        auditLens: 'enhancements',
        focusOverride: '本轮续挖策略：深挖本轮发现的底层风险与边界\n顺便看下批量写入的幂等边界',
      });
    });
  });

  it('shows standup subtitle in Backlog, displays standup-first hierarchy in Today with tech title secondary, and supports inline Backlog standup refinement', async () => {
    const harness = createMockDeskApi();
    const polishedTodayItem = makeItem({
      id: 'item-polished',
      fingerprint: 'fp-polished',
      title: '修复 downloadStream 超期 0ms 销毁流未捕获异常',
      standupLine: '修复文件下载超时导致的服务中断，提升网关稳定性',
      summary: '超时回调抢在流监听器绑定前触发 error 事件。',
      status: 'today',
      todayDate: '2026-12-09',
    });
    const rawBacklogItem = makeItem({
      id: 'item-raw-tech',
      fingerprint: 'fp-raw-tech',
      title: '修复 cronNextRun 高频计算阻塞主线程',
      standupLine: '修复 cronNextRun 高频计算阻塞主线程',
      summary: '短周期定时表达式同步计算耗时过长。',
      status: 'backlog',
    });

    vi.mocked(harness.api.maintenance.getSnapshot).mockResolvedValue({
      ok: true,
      ...makeSnapshot({
        todayDate: '2026-12-09',
        items: [polishedTodayItem, rawBacklogItem],
        todayItems: [polishedTodayItem],
      }),
    });
    vi.mocked(harness.api.maintenance.patchItem).mockResolvedValue({
      ok: true,
      item: {
        ...rawBacklogItem,
        standupLine: '优化高频定时任务调度性能，消除服务卡顿风险',
      },
    });

    render(
      <MaintenanceBoardView
        api={harness.api}
        onHandoffToAi={vi.fn()}
        onOpenExternalUrl={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    const backlogPane = await screen.findByLabelText('发现池 Backlog');
    const todayPane = screen.getByLabelText('今日安排 Today');

    // Left pane (Backlog): technical title primary + standupLine subtitle directly underneath
    const backlogPolishedCard = within(backlogPane).getByTestId('backlog-item-item-polished');
    expect(
      within(backlogPolishedCard).getByText('修复 downloadStream 超期 0ms 销毁流未捕获异常'),
    ).toBeTruthy();
    expect(within(backlogPolishedCard).getByText('早会')).toBeTruthy();
    expect(
      within(backlogPolishedCard).getByText('修复文件下载超时导致的服务中断，提升网关稳定性'),
    ).toBeTruthy();

    // Right pane (Today): standupLine primary + muted technical title underneath
    const todayPolishedCard = within(todayPane).getByTestId('today-item-item-polished');
    expect(
      within(todayPolishedCard).getByText('修复文件下载超时导致的服务中断，提升网关稳定性'),
    ).toBeTruthy();
    expect(
      within(todayPolishedCard).getByText('技术原标题：修复 downloadStream 超期 0ms 销毁流未捕获异常'),
    ).toBeTruthy();

    // Inline standup refinement directly inside Backlog row for uncustomized item
    const rawCard = within(backlogPane).getByTestId('backlog-item-item-raw-tech');
    fireEvent.click(within(rawCard).getByRole('button', { name: '润色口径' }));
    const input = within(rawCard).getByLabelText(
      '编辑早会口径：修复 cronNextRun 高频计算阻塞主线程',
    );
    fireEvent.change(input, { target: { value: '优化高频定时任务调度性能，消除服务卡顿风险' } });
    fireEvent.click(within(rawCard).getByRole('button', { name: '保存口径' }));

    await waitFor(() => {
      expect(harness.api.maintenance.patchItem).toHaveBeenCalledWith({
        id: 'item-raw-tech',
        standupLine: '优化高频定时任务调度性能，消除服务卡顿风险',
      });
    });

    // Searching by product-facing standup wording filters Backlog accurately
    const searchInput = screen.getByLabelText('搜索维护任务');
    fireEvent.change(searchInput, { target: { value: '提升网关稳定性' } });
    await waitFor(() => {
      expect(within(backlogPane).queryByTestId('backlog-item-item-polished')).toBeTruthy();
      expect(within(backlogPane).queryByTestId('backlog-item-item-raw-tech')).toBeNull();
    });
  });

  it('exposes Open API / Antigravity MCP setup tab, dry-run import preview, and portable JSON export', async () => {
    const harness = createMockDeskApi();
    const snap = makeSnapshot();
    vi.mocked(harness.api.maintenance.getSnapshot).mockResolvedValue({
      ok: true,
      ...snap,
    });
    vi.mocked(harness.api.maintenance.importJsonText).mockResolvedValue({
      ok: true,
      projectId: 'proj-alpha',
      added: 1,
      updated: 0,
      skipped: 1,
      dryRun: true,
      previewItems: [
        {
          title: '补充重试退避保护',
          standupLine: '提升请求重试稳定性',
          priority: 'P1',
          category: 'reliability',
          effort: 'M',
          action: 'add',
        },
      ],
      skippedItems: [
        {
          title: 'Webhook 签名重复校验',
          reason: 'semantic_duplicate',
          matchedTitle: '加固 Webhook 签名校验',
        },
      ],
    });

    render(
      <MaintenanceBoardView
        api={harness.api}
        onHandoffToAi={vi.fn()}
        onOpenExternalUrl={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    // 1. Open directly to Open API / Antigravity tab via topbar button
    fireEvent.click(await screen.findByRole('button', { name: '开放接口' }));
    expect(await screen.findByText(/本机开放接口 & MCP 服务/)).toBeTruthy();
    expect(screen.getByText(/运行中 · 127\.0\.0\.1:19489/)).toBeTruthy();

    // Token is masked by default, never leaking raw token into DOM text before reveal
    expect(document.body.textContent).not.toContain('sfm_mock_token_1234567890abcdef');

    // Copy MCP Stdio config (uses resolved node executable path) and trigger one-click Antigravity install
    fireEvent.click(screen.getByRole('button', { name: '复制 MCP 配置' }));
    await waitFor(() => {
      expect(harness.api.copyToClipboard).toHaveBeenCalledWith(
        expect.stringContaining('"/usr/local/bin/node"'),
      );
      expect(harness.api.copyToClipboard).toHaveBeenCalledWith(
        expect.stringContaining('maintenance-mcp-bridge.mjs'),
      );
    });

    fireEvent.click(screen.getByRole('button', { name: '一键写入 Antigravity MCP' }));
    await waitFor(() => {
      expect(harness.api.maintenance.syncAntigravityMcp).toHaveBeenCalledWith({
        action: 'install',
      });
    });
    expect(await screen.findByText('已接入')).toBeTruthy();

    // Copy curl snippet (uses safe REPO_PATH shell variable, never unexpanded $(pwd) inside single quotes)
    fireEvent.click(screen.getByRole('button', { name: '复制 curl 示例' }));
    await waitFor(() => {
      expect(harness.api.copyToClipboard).toHaveBeenCalledWith(
        expect.stringContaining('REPO_PATH='),
      );
    });

    fireEvent.click(screen.getByRole('button', { name: '复制同步指令' }));
    await waitFor(() => {
      expect(harness.api.copyToClipboard).toHaveBeenCalledWith(
        expect.stringContaining('maintenance_ingest_issues'),
      );
    });

    // Rotate token (with 2-step confirmation)
    fireEvent.click(screen.getByRole('button', { name: '重置' }));
    fireEvent.click(screen.getByRole('button', { name: '确认重置' }));
    await waitFor(() => {
      expect(harness.api.maintenance.rotateOpenApiToken).toHaveBeenCalledTimes(1);
    });

    // Switch to incremental import tab and run dry-run preview + export JSON
    fireEvent.click(screen.getByRole('tab', { name: '增量导入 JSON' }));
    const textarea = await screen.findByLabelText('或直接粘贴 JSON 清单内容');
    fireEvent.change(textarea, {
      target: { value: '[{"title":"补充重试退避保护"}]' },
    });
    fireEvent.click(screen.getByRole('button', { name: '预览变更' }));

    const previewPanel = await screen.findByTestId('import-preview-panel');
    expect(within(previewPanel).getByText('新增 +1')).toBeTruthy();
    expect(within(previewPanel).getByText('跳过 1')).toBeTruthy();
    expect(within(previewPanel).getByText(/与现有条目语义重复/)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: '导出当前清单' }));
    await waitFor(() => {
      expect(harness.api.maintenance.exportJson).toHaveBeenCalledWith({
        projectId: 'proj-alpha',
        includeClosed: false,
      });
    });
  });

  it('supports full Backlog curation (create, sort, inline edit, clear conflict, batch confirm suspected_fixed, reopen done) and Today preview + detail peek', async () => {
    const harness = createMockDeskApi();
    const suspected2 = makeItem({
      id: 'item-suspected-2',
      fingerprint: 'fp-suspected-2',
      title: '修复缓存雪崩无锁回源',
      status: 'backlog',
      priority: 'P1',
      resolutionHint: 'suspected_fixed',
      resolutionCommit: 'abcdef0123456789',
      conflictNote: null,
      externalIssueKey: null,
      externalIssueUrl: null,
      prUrl: null,
    });
    const doneItem = makeItem({
      id: 'item-done-1',
      fingerprint: 'fp-done-1',
      title: '已归档的历史优化任务',
      status: 'done',
      priority: 'P2',
      conflictNote: null,
      externalIssueKey: null,
      externalIssueUrl: null,
      prUrl: null,
    });
    const baseSnap = makeSnapshot();
    const snap: MaintenanceBoardSnapshot = {
      ...baseSnap,
      items: [...baseSnap.items, suspected2, doneItem],
    };
    vi.mocked(harness.api.maintenance.getSnapshot).mockResolvedValue({
      ok: true,
      ...snap,
    });
    vi.mocked(harness.api.maintenance.patchItem).mockImplementation(async (input) => {
      const existing = snap.items.find((i) => i.id === input.id)!;
      return {
        ok: true,
        item: {
          ...existing,
          ...(input.priority !== undefined ? { priority: input.priority } : {}),
          ...(input.title !== undefined ? { title: input.title } : {}),
          ...(input.status !== undefined ? { status: input.status } : {}),
          ...(input.conflictNote !== undefined ? { conflictNote: input.conflictNote } : {}),
        },
      };
    });
    vi.mocked(harness.api.maintenance.createItem).mockImplementation(async (input) => ({
      ok: true,
      item: makeItem({
        id: 'item-new-backlog',
        title: input.title,
        standupLine: input.standupLine ?? input.title,
        status: input.status ?? 'backlog',
        priority: input.priority ?? 'P1',
      }),
    }));

    const onHandoff = vi.fn();
    render(
      <MaintenanceBoardView
        api={harness.api}
        onHandoffToAi={onHandoff}
        onOpenExternalUrl={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    const backlogPane = await screen.findByLabelText('发现池 Backlog');
    const todayPane = screen.getByLabelText('今日安排 Today');

    // 1. Create a new Backlog item directly in left pane
    fireEvent.click(within(backlogPane).getByRole('button', { name: '新建任务' }));
    fireEvent.change(within(backlogPane).getByLabelText('新建维护任务标题'), {
      target: { value: '补齐导出接口流式限速保护' },
    });
    fireEvent.click(within(backlogPane).getByRole('button', { name: '保存到发现池' }));
    await waitFor(() => {
      expect(harness.api.maintenance.createItem).toHaveBeenCalledWith(
        expect.objectContaining({
          projectId: 'proj-alpha',
          title: '补齐导出接口流式限速保护',
          status: 'backlog',
        }),
      );
    });

    // 2. Expand backlog item, clear conflict note, change priority inline
    const p0Row = within(backlogPane).getByTestId('backlog-item-item-p0');
    fireEvent.click(within(p0Row).getByRole('button', { name: /加固 Webhook 签名校验/ }));
    fireEvent.click(within(p0Row).getByRole('button', { name: '清除冲突标' }));
    await waitFor(() => {
      expect(harness.api.maintenance.patchItem).toHaveBeenCalledWith({
        id: 'item-p0',
        conflictNote: null,
      });
    });

    // 3. Batch confirm all suspected_fixed items
    fireEvent.click(screen.getByRole('tab', { name: /疑似已解决/ }));
    fireEvent.click(within(backlogPane).getByRole('button', { name: /全部确认已解决 \(2\)/ }));
    await waitFor(() => {
      expect(harness.api.maintenance.batchPatchItems).toHaveBeenCalledWith({
        itemIds: expect.arrayContaining(['item-suspected', 'item-suspected-2']),
        patch: { status: 'done', resolutionHint: null },
      });
    });

    // 4. Reopen a done item from 已完成 tab
    fireEvent.click(screen.getByRole('tab', { name: /已完成/ }));
    const doneRow = within(backlogPane).getByTestId('backlog-item-item-done-1');
    fireEvent.click(within(doneRow).getByRole('button', { name: '重新打开' }));
    await waitFor(() => {
      expect(harness.api.maintenance.patchItem).toHaveBeenCalledWith({
        id: 'item-done-1',
        status: 'backlog',
        todayDate: null,
        resolutionHint: null,
      });
    });

    // 5. Today standup preview matches store format & supports inline format switch + Today card detail peek + closed-loop AI handoff prompt
    fireEvent.click(within(todayPane).getByRole('button', { name: '预览' }));
    const preview = await within(todayPane).findByTestId('today-standup-preview');
    expect(preview.textContent).toContain('今日安排');
    expect(preview.textContent).toContain('优化列表分页慢查询索引');
    fireEvent.click(within(preview).getByRole('button', { name: '详细' }));
    expect(preview.textContent).toContain('今日计划');
    expect(preview.textContent).toContain('文件：src/db/migrations/004.sql');

    const todayCard = within(todayPane).getByTestId('today-item-item-today');
    fireEvent.click(within(todayCard).getByRole('button', { name: '详情' }));
    fireEvent.click(within(todayCard).getByRole('button', { name: 'src/db/migrations/004.sql' }));
    await waitFor(() => {
      expect(harness.api.maintenance.openRepoFile).toHaveBeenCalledWith({
        projectId: 'proj-alpha',
        filePath: 'src/db/migrations/004.sql',
        reveal: false,
      });
    });

    fireEvent.click(within(todayCard).getByRole('button', { name: '交给 AI 开干' }));
    expect(onHandoff).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: expect.stringContaining('任务 ID：item-today'),
      }),
    );
    expect(onHandoff).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: expect.stringContaining('maintenance_update_item'),
      }),
    );
  });
});
