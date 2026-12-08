// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  MobileCompanionStatus,
  MobileDropActionResult,
  MobileDropItem,
  MobileDropListResult,
} from '../../shared/types';
import { App } from '../App';
import { MobileBridgePopover } from '../features/bridge/MobileBridgePopover';
import { createMockDeskApi } from './mockApi';

const PAIRED_ONLINE_STATUS: MobileCompanionStatus = {
  enabled: true,
  running: true,
  bindHost: '100.64.0.1',
  port: 19488,
  macName: 'macbook-pro',
  error: null,
  pairedDevices: [
    {
      id: 'dev-1',
      name: 'Pixel 9 Pro',
      createdAt: 1_733_000_000_000,
      lastUsedAt: 1_733_000_100_000,
    },
  ],
  activePairing: null,
  connectedClients: 1,
};

const DISABLED_STATUS: MobileCompanionStatus = {
  enabled: false,
  running: false,
  bindHost: null,
  port: 19488,
  macName: 'macbook-pro',
  error: null,
  pairedDevices: [],
  activePairing: null,
  connectedClients: 0,
};

const UNPAIRED_STATUS: MobileCompanionStatus = {
  ...PAIRED_ONLINE_STATUS,
  pairedDevices: [],
  connectedClients: 0,
};

const SAMPLE_DROPS: readonly MobileDropItem[] = [
  {
    id: 'drop-from-phone-file',
    direction: 'mobile_to_mac',
    kind: 'file',
    title: 'invoice-2026.pdf',
    fileName: 'invoice-2026.pdf',
    mime: 'application/pdf',
    size: 245_760,
    savedPath: '/tmp/Spacefold/invoice-2026.pdf',
    createdAt: 1_733_500_020_000,
  },
  {
    id: 'drop-from-mac-url',
    direction: 'mac_to_mobile',
    kind: 'url',
    title: 'https://tailscale.com/kb',
    text: 'https://tailscale.com/kb',
    createdAt: 1_733_500_010_000,
  },
];

function createDeferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
} {
  let resolveFn: ((value: T) => void) | null = null;
  const promise = new Promise<T>((resolve) => {
    resolveFn = resolve;
  });
  return {
    promise,
    resolve: (value: T) => {
      resolveFn?.(value);
    },
  };
}

afterEach(() => {
  cleanup();
  delete window.spacefoldDesk;
  window.localStorage.clear();
  document.documentElement.classList.add('dark');
});

describe('MobileBridgePopover', () => {
  it('renders disabled & unpaired companion states and navigates to settings', async () => {
    const harness = createMockDeskApi();
    const onRefreshCompanionStatus = vi.fn(async () => {});
    const onOpenCompanionSettings = vi.fn();
    const onNotify = vi.fn();

    const { rerender } = render(
      <MobileBridgePopover
        api={harness.api}
        companionStatus={null}
        onRefreshCompanionStatus={onRefreshCompanionStatus}
        onOpenCompanionSettings={onOpenCompanionSettings}
        onNotify={onNotify}
      />,
    );

    const trigger = screen.getByRole('button', { name: /传手机/ });
    fireEvent.click(trigger);

    expect(screen.getByText('正在检测移动端伴侣状态…')).toBeInTheDocument();
    expect(onRefreshCompanionStatus).toHaveBeenCalledTimes(1);

    rerender(
      <MobileBridgePopover
        api={harness.api}
        companionStatus={DISABLED_STATUS}
        onRefreshCompanionStatus={onRefreshCompanionStatus}
        onOpenCompanionSettings={onOpenCompanionSettings}
        onNotify={onNotify}
      />,
    );
    expect(screen.getByText('移动端伴侣服务未开启')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '前往开启伴侣服务' }));
    expect(onOpenCompanionSettings).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('mobile-bridge-popover')).not.toBeInTheDocument();

    rerender(
      <MobileBridgePopover
        api={harness.api}
        companionStatus={UNPAIRED_STATUS}
        onRefreshCompanionStatus={onRefreshCompanionStatus}
        onOpenCompanionSettings={onOpenCompanionSettings}
        onNotify={onNotify}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /传手机/ }));
    expect(screen.getByText('尚未配对手机设备')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '前往配对手机' }));
    expect(onOpenCompanionSettings).toHaveBeenCalledTimes(2);
  });

  it('supports Escape and outside-click dismissal via useDismissableLayer', async () => {
    const harness = createMockDeskApi();
    render(
      <div>
        <button type="button">外部区域</button>
        <MobileBridgePopover
          api={harness.api}
          companionStatus={PAIRED_ONLINE_STATUS}
          onRefreshCompanionStatus={vi.fn(async () => {})}
          onOpenCompanionSettings={vi.fn()}
          onNotify={vi.fn()}
        />
      </div>,
    );

    const trigger = screen.getByRole('button', { name: /传手机/ });
    fireEvent.click(trigger);
    await waitFor(() => {
      expect(screen.getByTestId('mobile-bridge-popover')).toBeInTheDocument();
    });

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('mobile-bridge-popover')).not.toBeInTheDocument();
    expect(document.activeElement).toBe(trigger);

    fireEvent.click(trigger);
    await waitFor(() => {
      expect(screen.getByTestId('mobile-bridge-popover')).toBeInTheDocument();
    });

    fireEvent.mouseDown(screen.getByRole('button', { name: '外部区域' }));
    expect(screen.queryByTestId('mobile-bridge-popover')).not.toBeInTheDocument();
  });

  it('handles loading, error retry, and empty history states cleanly', async () => {
    const firstLoad = createDeferred<MobileDropListResult>();
    let callCount = 0;
    const harness = createMockDeskApi({
      listMobileDrops: vi.fn(() => {
        callCount += 1;
        if (callCount === 1) {
          return firstLoad.promise;
        }
        return Promise.resolve({ ok: true as const, items: [] });
      }),
    });

    render(
      <MobileBridgePopover
        api={harness.api}
        companionStatus={PAIRED_ONLINE_STATUS}
        onRefreshCompanionStatus={vi.fn(async () => {})}
        onOpenCompanionSettings={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /传手机/ }));
    expect(screen.getByText('正在加载收发记录…')).toBeInTheDocument();

    act(() => {
      firstLoad.resolve({ ok: false, message: '暂存目录不可读' });
    });

    await waitFor(() => {
      expect(screen.getByText('加载收发记录失败')).toBeInTheDocument();
      expect(screen.getByText('暂存目录不可读')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await waitFor(() => {
      expect(screen.getByText('暂无随手传记录')).toBeInTheDocument();
    });
  });

  it('supports drag-drop files via webUtils, file picker, clipboard send with double-click lock, and text/URL send', async () => {
    const clipboardDeferred = createDeferred<MobileDropActionResult>();
    const onNotify = vi.fn();
    const harness = createMockDeskApi({
      listMobileDrops: vi.fn(async () => ({ ok: true as const, items: [] })),
      sendMobileDropClipboard: vi.fn(() => clipboardDeferred.promise),
      pickAndSendMobileDropFiles: vi.fn(async () => ({
        ok: true as const,
        items: [
          {
            id: 'picked-1',
            direction: 'mac_to_mobile' as const,
            kind: 'image' as const,
            title: 'mockup.png',
            fileName: 'mockup.png',
            size: 18_432,
            savedPath: '/tmp/mockup.png',
            createdAt: 1_733_600_000_000,
          },
        ],
        failed: [],
      })),
    });

    render(
      <MobileBridgePopover
        api={harness.api}
        companionStatus={PAIRED_ONLINE_STATUS}
        onRefreshCompanionStatus={vi.fn(async () => {})}
        onOpenCompanionSettings={vi.fn()}
        onNotify={onNotify}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /传手机/ }));
    await waitFor(() => {
      expect(screen.getByText('暂无随手传记录')).toBeInTheDocument();
    });
    expect(screen.getByTestId('mobile-bridge-shortcut-hint')).toHaveTextContent('⌘⇧D');

    // 1. Send current clipboard with double-click lock
    const clipBtn = screen.getByRole('button', { name: '发当前剪贴板' });
    fireEvent.click(clipBtn);
    fireEvent.click(clipBtn);
    expect(harness.api.sendMobileDropClipboard).toHaveBeenCalledTimes(1);
    expect(clipBtn).toBeDisabled();

    act(() => {
      clipboardDeferred.resolve({
        ok: true,
        item: {
          id: 'clip-img-1',
          direction: 'mac_to_mobile',
          kind: 'image',
          title: '剪贴板截图.png',
          fileName: '剪贴板截图.png',
          size: 4096,
          createdAt: 1_733_600_010_000,
        },
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('mobile-drop-row-clip-img-1')).toBeInTheDocument();
    });
    expect(onNotify).toHaveBeenCalledWith('已发送当前剪贴板图片至手机', 'emerald');

    // 2. Drag and drop file via getPathForDroppedFile
    const dropzone = screen.getByTestId('mobile-bridge-dropzone');
    const fakeFile = new File(['hello'], 'report.pdf', { type: 'application/pdf' });
    fireEvent.dragEnter(dropzone);
    expect(screen.getByText('松开鼠标立即发送到手机')).toBeInTheDocument();

    fireEvent.drop(dropzone, {
      dataTransfer: {
        files: [fakeFile],
        getData: () => '',
      },
    });

    await waitFor(() => {
      expect(harness.api.getPathForDroppedFile).toHaveBeenCalledWith(fakeFile);
      expect(harness.api.sendMobileDropFiles).toHaveBeenCalledWith({
        filePaths: ['/tmp/report.pdf'],
      });
      expect(screen.getByText('report.pdf')).toBeInTheDocument();
    });

    // 3. Pick and send files button
    fireEvent.click(screen.getByRole('button', { name: '选择文件' }));
    await waitFor(() => {
      expect(harness.api.pickAndSendMobileDropFiles).toHaveBeenCalledTimes(1);
      expect(screen.getByText('mockup.png')).toBeInTheDocument();
    });

    // 4. Send URL text via Enter key
    const textarea = screen.getByRole('textbox', { name: '发送文本或链接到手机' });
    fireEvent.change(textarea, { target: { value: 'https://spacefold.dev/docs' } });
    expect(screen.getByText(/已识别为链接/)).toBeInTheDocument();
    fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: false });

    await waitFor(() => {
      expect(harness.api.sendMobileDropText).toHaveBeenCalledWith({
        text: 'https://spacefold.dev/docs',
        kind: 'url',
      });
    });
    expect(textarea).toHaveValue('');
  });

  it('supports copy, open URL, reveal in Finder, and delete actions on history items', async () => {
    const onNotify = vi.fn();
    const harness = createMockDeskApi({
      listMobileDrops: vi.fn(async () => ({
        ok: true as const,
        items: [...SAMPLE_DROPS],
      })),
    });

    render(
      <MobileBridgePopover
        api={harness.api}
        companionStatus={PAIRED_ONLINE_STATUS}
        onRefreshCompanionStatus={vi.fn(async () => {})}
        onOpenCompanionSettings={vi.fn()}
        onNotify={onNotify}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /传手机/ }));
    await waitFor(() => {
      expect(screen.getByTestId('mobile-drop-row-drop-from-phone-file')).toBeInTheDocument();
    });

    const phoneRow = screen.getByTestId('mobile-drop-row-drop-from-phone-file');
    const macRow = screen.getByTestId('mobile-drop-row-drop-from-mac-url');

    expect(within(phoneRow).getByText('手机 → Mac')).toBeInTheDocument();
    expect(within(macRow).getByText('Mac → 手机')).toBeInTheDocument();

    // Reveal file in Finder
    fireEvent.click(within(phoneRow).getByRole('button', { name: /在 Finder 中显示/ }));
    await waitFor(() => {
      expect(harness.api.revealMobileDropFile).toHaveBeenCalledWith('drop-from-phone-file');
    });

    // Copy & open URL
    fireEvent.click(within(macRow).getByRole('button', { name: /复制/ }));
    await waitFor(() => {
      expect(harness.api.copyToClipboard).toHaveBeenCalledWith('https://tailscale.com/kb');
    });

    fireEvent.click(within(macRow).getByRole('button', { name: /打开链接/ }));
    await waitFor(() => {
      expect(harness.api.openExternalUrl).toHaveBeenCalledWith('https://tailscale.com/kb');
    });

    // Delete item
    fireEvent.click(within(macRow).getByRole('button', { name: /删除记录/ }));
    await waitFor(() => {
      expect(harness.api.deleteMobileDrop).toHaveBeenCalledWith('drop-from-mac-url');
      expect(screen.queryByTestId('mobile-drop-row-drop-from-mac-url')).not.toBeInTheDocument();
    });
  });

  it('tracks unread badge, shows light toast, and updates live list on onMobileBridgeEvent', async () => {
    const onNotify = vi.fn();
    const harness = createMockDeskApi({
      listMobileDrops: vi.fn(async () => ({
        ok: true as const,
        items: [],
      })),
    });

    render(
      <MobileBridgePopover
        api={harness.api}
        companionStatus={PAIRED_ONLINE_STATUS}
        onRefreshCompanionStatus={vi.fn(async () => {})}
        onOpenCompanionSettings={vi.fn()}
        onNotify={onNotify}
      />,
    );

    // Online dot visible before unread items arrive
    expect(screen.getByTestId('mobile-bridge-status-dot')).toBeInTheDocument();

    // Phone sends a file while popover is closed -> unread badge + toast with Finder action
    act(() => {
      harness.emitMobileBridgeEvent({
        type: 'drop_created',
        item: {
          id: 'live-phone-1',
          direction: 'mobile_to_mac',
          kind: 'file',
          title: 'photo.jpg',
          fileName: 'photo.jpg',
          size: 512_000,
          savedPath: '/tmp/Spacefold/photo.jpg',
          createdAt: 1_733_700_000_000,
        },
      });
    });

    expect(screen.getByTestId('mobile-bridge-unread-badge')).toHaveTextContent('1');
    expect(onNotify).toHaveBeenCalledWith(
      '收到手机文件：photo.jpg',
      'emerald',
      expect.objectContaining({
        action: expect.objectContaining({ label: '在 Finder 显示' }),
      }),
    );

    // Open popover -> clears unread badge
    fireEvent.click(screen.getByRole('button', { name: /传手机/ }));
    await waitFor(() => {
      expect(screen.queryByTestId('mobile-bridge-unread-badge')).not.toBeInTheDocument();
      expect(screen.getByText('暂无随手传记录')).toBeInTheDocument();
    });

    // While open, receive another drop_created -> appears immediately without unread badge
    act(() => {
      harness.emitMobileBridgeEvent({
        type: 'drop_created',
        item: {
          id: 'live-phone-2',
          direction: 'mobile_to_mac',
          kind: 'text',
          title: '会议纪要链接',
          text: '会议纪要链接',
          createdAt: 1_733_700_010_000,
        },
      });
    });

    expect(screen.getByTestId('mobile-drop-row-live-phone-2')).toBeInTheDocument();
    expect(screen.queryByTestId('mobile-bridge-unread-badge')).not.toBeInTheDocument();

    // Receive drop_deleted -> removes immediately
    act(() => {
      harness.emitMobileBridgeEvent({
        type: 'drop_deleted',
        id: 'live-phone-2',
      });
    });

    expect(screen.queryByTestId('mobile-drop-row-live-phone-2')).not.toBeInTheDocument();
  });

  it('integrates into App topbar and jumps directly to Settings -> Mobile Companion when disabled', async () => {
    const harness = createMockDeskApi();
    window.spacefoldDesk = harness.api;

    render(<App />);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: /传手机/ })).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: /传手机/ }));
    await waitFor(() => {
      expect(screen.getByText('移动端伴侣服务未开启')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '前往开启伴侣服务' }));
    await waitFor(() => {
      expect(screen.getByRole('tablist', { name: '系统设置模块' })).toBeInTheDocument();
      expect(screen.getByRole('tab', { name: /手机联机/ })).toHaveAttribute('aria-selected', 'true');
      expect(screen.getByText('手机联机（Spacefold Mobile）')).toBeInTheDocument();
      expect(screen.queryByText('AGY 写作助手模型与思考深度')).not.toBeInTheDocument();
    });
  });

  it('guards Escape dismissal against Chinese IME composition (isComposing / keyCode 229)', async () => {
    const harness = createMockDeskApi();
    render(
      <MobileBridgePopover
        api={harness.api}
        companionStatus={PAIRED_ONLINE_STATUS}
        onRefreshCompanionStatus={vi.fn(async () => {})}
        onOpenCompanionSettings={vi.fn()}
        onNotify={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: /传手机/ }));
    await waitFor(() => {
      expect(screen.getByTestId('mobile-bridge-popover')).toBeInTheDocument();
    });

    const composingEsc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true });
    Object.defineProperty(composingEsc, 'isComposing', { value: true });
    fireEvent(document, composingEsc);
    expect(screen.getByTestId('mobile-bridge-popover')).toBeInTheDocument();

    const ime229Esc = new KeyboardEvent('keydown', {
      key: 'Escape',
      keyCode: 229,
      bubbles: true,
    });
    fireEvent(document, ime229Esc);
    expect(screen.getByTestId('mobile-bridge-popover')).toBeInTheDocument();

    // Non-composing Escape still closes cleanly
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('mobile-bridge-popover')).not.toBeInTheDocument();
  });

  it('silently collapses AGY section when empty, renders live Mobile AGY active sessions with approve/deny/cancel actions, and constrains height', async () => {
    const onNotify = vi.fn();
    let currentSessions = [
      {
        sessionId: 'agy-sess-1',
        title: '修复部署脚本',
        cwd: '/workspace/app',
        workspaceName: 'spacefold-desk',
        updatedAt: Date.now(),
        status: 'waiting_permission' as 'waiting_permission' | 'running' | 'idle',
        modelId: 'gemini-4-hydrogen',
        modeId: 'default',
        pendingPermissionCount: 1,
        pendingPermissions: [
          {
            permissionId: 'perm-1',
            sessionId: 'agy-sess-1',
            toolCallId: 'tc-1',
            toolName: 'run_command',
            toolKind: 'execute',
            title: '执行构建命令',
            commandPreview: 'pnpm test && pnpm build',
            options: [
              { optionId: 'allow_once', name: '允许本次', kind: 'allow_once' },
              { optionId: 'deny', name: '拒绝', kind: 'reject_once' },
            ],
            createdAt: Date.now(),
          },
        ],
        alwaysAllowInSession: false,
        lastError: null,
      },
    ];
    const harness = createMockDeskApi({
      listAgySessions: vi.fn(async () => currentSessions),
      respondAgyPermission: vi.fn(async (input) => {
        currentSessions = currentSessions.map((s) =>
          s.sessionId === input.sessionId
            ? {
                ...s,
                status: 'running',
                pendingPermissionCount: 0,
                pendingPermissions: [],
              }
            : s,
        );
        return { ok: true as const };
      }),
      cancelAgySession: vi.fn(async (sessionId) => {
        currentSessions = currentSessions.map((s) =>
          s.sessionId === sessionId
            ? {
                ...s,
                status: 'idle',
                pendingPermissionCount: 0,
                pendingPermissions: [],
              }
            : s,
        );
        return { ok: true as const };
      }),
    });

    render(
      <MobileBridgePopover
        api={harness.api}
        companionStatus={PAIRED_ONLINE_STATUS}
        onRefreshCompanionStatus={vi.fn(async () => {})}
        onOpenCompanionSettings={vi.fn()}
        onNotify={onNotify}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('mobile-bridge-agy-badge')).toHaveTextContent('1');
    });

    fireEvent.click(screen.getByRole('button', { name: /传手机/ }));
    const popover = await screen.findByTestId('mobile-bridge-popover');
    expect(popover.className).toContain('max-h-[calc(100vh-64px)]');

    const agySection = screen.getByTestId('mobile-agy-active-section');
    expect(within(agySection).getByText('移动端 AGY 活跃会话')).toBeInTheDocument();
    expect(within(agySection).getByText('修复部署脚本')).toBeInTheDocument();
    expect(within(agySection).getByText('pnpm test && pnpm build')).toBeInTheDocument();

    // One-click approve once
    fireEvent.click(within(agySection).getByRole('button', { name: '允许本次' }));
    await waitFor(() => {
      expect(harness.api.respondAgyPermission).toHaveBeenCalledWith({
        sessionId: 'agy-sess-1',
        permissionId: 'perm-1',
        decision: 'allow_once',
      });
    });

    // Live permission request arrives via onAgyEvent -> supports 本会话始终允许 & 拒绝 & 中止
    act(() => {
      harness.emitAgyEvent({
        type: 'agy_permission_requested',
        sessionId: 'agy-sess-1',
        sessionTitle: '修复部署脚本',
        permission: {
          permissionId: 'perm-2',
          sessionId: 'agy-sess-1',
          toolCallId: 'tc-2',
          toolName: 'edit_file',
          toolKind: 'edit',
          title: '修改配置文件',
          commandPreview: 'edit config.json',
          options: [],
          createdAt: Date.now(),
        },
        waitingPermissionCount: 1,
      });
    });

    expect(screen.getByTestId('mobile-agy-perm-perm-2')).toBeInTheDocument();
    fireEvent.click(
      within(screen.getByTestId('mobile-agy-perm-perm-2')).getByRole('button', {
        name: '本会话始终允许',
      }),
    );
    await waitFor(() => {
      expect(harness.api.respondAgyPermission).toHaveBeenCalledWith({
        sessionId: 'agy-sess-1',
        permissionId: 'perm-2',
        decision: 'allow_session',
      });
    });

    // Cancel active AGY session
    fireEvent.click(within(agySection).getByRole('button', { name: /中止 AGY 会话/ }));
    await waitFor(() => {
      expect(harness.api.cancelAgySession).toHaveBeenCalledWith('agy-sess-1');
    });

    // Turn finished -> session transitions to idle and AGY section silently collapses
    act(() => {
      harness.emitAgyEvent({
        type: 'agy_turn_finished',
        sessionId: 'agy-sess-1',
        sessionTitle: '修复部署脚本',
        messageId: null,
        stopReason: 'cancelled',
        error: null,
        previewText: '',
        usage: null,
        activeCount: 0,
        waitingPermissionCount: 0,
        finishedAt: Date.now(),
      });
    });

    expect(screen.queryByTestId('mobile-agy-active-section')).not.toBeInTheDocument();
  });

  it('subscribes App shell to companion_status_changed, preferences_updated, tunnels_updated, and onAgyEvent', async () => {
    const harness = createMockDeskApi();
    window.spacefoldDesk = harness.api;

    render(<App />);
    await waitFor(() => {
      expect(screen.getByText('dev-box')).toBeInTheDocument();
    });

    const initialPrefsCalls = vi.mocked(harness.api.getPreferences).mock.calls.length;
    const initialTunnelCalls = vi.mocked(harness.api.listActiveTunnels).mock.calls.length;
    const initialCompanionCalls = vi.mocked(harness.api.getMobileCompanionStatus).mock.calls.length;
    const initialMacSystemCalls = vi.mocked(harness.api.getMacSystemStatus).mock.calls.length;

    act(() => {
      harness.emitMobileBridgeEvent({
        type: 'companion_status_changed',
        connectedClients: 2,
        running: true,
      });
      harness.emitMobileBridgeEvent({ type: 'preferences_updated' });
      harness.emitMobileBridgeEvent({ type: 'tunnels_updated' });
      harness.emitAgyEvent({
        type: 'agy_permission_requested',
        sessionId: 'agy-live-1',
        sessionTitle: '移动端构建任务',
        permission: {
          permissionId: 'perm-live-1',
          sessionId: 'agy-live-1',
          toolCallId: 'tc-live-1',
          toolName: 'run_command',
          toolKind: 'execute',
          title: '运行测试',
          commandPreview: 'pnpm test',
          options: [],
          createdAt: Date.now(),
        },
        waitingPermissionCount: 1,
      });
    });

    await waitFor(() => {
      expect(vi.mocked(harness.api.getMobileCompanionStatus).mock.calls.length).toBeGreaterThan(
        initialCompanionCalls,
      );
      expect(vi.mocked(harness.api.getPreferences).mock.calls.length).toBeGreaterThan(
        initialPrefsCalls,
      );
      expect(vi.mocked(harness.api.getMacSystemStatus).mock.calls.length).toBeGreaterThan(
        initialMacSystemCalls,
      );
      expect(vi.mocked(harness.api.listActiveTunnels).mock.calls.length).toBeGreaterThan(
        initialTunnelCalls,
      );
      expect(screen.getByText(/移动端 AGY 待审批/)).toBeInTheDocument();
    });
  });
});
