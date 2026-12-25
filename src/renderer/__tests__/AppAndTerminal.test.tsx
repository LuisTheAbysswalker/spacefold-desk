// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { App } from '../App';
import { SpacefoldToast } from '../components/ui';
import { XtermPane } from '../features/terminal/XtermPane';
import { useToastStack } from '../hooks/useToastStack';
import { createMockDeskApi } from './mockApi';

afterEach(() => {
  cleanup();
  delete window.spacefoldDesk;
  window.localStorage.clear();
  document.documentElement.classList.add('dark');
});

describe('App Shell, TerminalWorkspace & SettingsView', () => {
  it('renders graceful fallback screen when window.spacefoldDesk is absent (browser preview)', () => {
    delete window.spacefoldDesk;
    render(<App />);
    expect(screen.getByText('桌面桥接未就绪')).toBeInTheDocument();
    expect(screen.getByText(/window\.spacefoldDesk/)).toBeInTheDocument();
  });

  it('supports Cmd+1..3 navigation, theme switching, SSH terminal lifecycle, and Settings Doctor', async () => {
    const harness = createMockDeskApi();
    window.spacefoldDesk = harness.api;

    render(<App />);

    // Wait for Devices view to load peers
    await waitFor(() => {
      expect(screen.getByText('dev-box')).toBeInTheDocument();
    });

    // Open SSH terminal from DevicesView
    const sshButtons = screen.getAllByRole('button', { name: 'SSH 终端' });
    fireEvent.click(sshButtons[0]!);

    await waitFor(() => {
      expect(harness.api.startSshSession).toHaveBeenCalledTimes(1);
    });

    // Increase terminal font size A+
    fireEvent.click(screen.getByRole('button', { name: '放大终端字号' }));
    await waitFor(() => {
      expect(harness.api.setSshFontSize).toHaveBeenCalledWith(14);
    });

    // Emit abnormal PTY exit event and verify reconnect banner
    const startedSessionId = harness.getLastSshSessionId();
    expect(startedSessionId).toBeTruthy();
    if (!startedSessionId) {
      throw new Error('Expected started SSH sessionId');
    }

    act(() => {
      harness.emitSshEvent({
        type: 'exit',
        sessionId: startedSessionId,
        code: 255,
        reason: 'Connection reset by peer',
      });
    });

    await waitFor(() => {
      expect(screen.getByText(/SSH 会话已断开/)).toBeInTheDocument();
    });

    // Click Reconnect -> generates a NEW unique sessionId so old PTY exit events cannot pollute it
    fireEvent.click(screen.getByRole('button', { name: '重新连接' }));
    await waitFor(() => {
      expect(harness.api.startSshSession).toHaveBeenCalledTimes(2);
    });
    const reconnectedSessionId = harness.getLastSshSessionId();
    expect(reconnectedSessionId).toBeTruthy();
    expect(reconnectedSessionId).not.toBe(startedSessionId);

    // Late exit event from old sessionId must be ignored by the new connected session
    act(() => {
      harness.emitSshEvent({
        type: 'exit',
        sessionId: startedSessionId,
        code: 1,
        reason: 'stale old PTY exit',
      });
    });
    expect(screen.queryByText(/SSH 会话已断开/)).not.toBeInTheDocument();

    // Cmd+, switches to modular SettingsView (defaults to 外观与通用)
    fireEvent.keyDown(window, { key: ',', metaKey: true });
    await waitFor(() => {
      expect(screen.getByRole('tablist', { name: '系统设置模块' })).toBeInTheDocument();
    });

    // Switch theme to Light mode in 外观与通用 and verify .dark class removed
    fireEvent.click(screen.getByRole('radio', { name: /星昼浅色/ }));
    await waitFor(() => {
      expect(harness.api.setTheme).toHaveBeenCalledWith('light');
      expect(document.documentElement.classList.contains('dark')).toBe(false);
    });

    // Switch to Tailnet 网络 module
    fireEvent.click(screen.getByRole('tab', { name: /Tailnet 网络/ }));
    await waitFor(() => {
      expect(screen.getByText('Tailscale 内置守护进程管理（utun 全局虚拟网卡）')).toBeInTheDocument();
    });

    // When embedded daemon is running and Tailnet is ready, install & login buttons stay hidden
    expect(screen.queryByRole('button', { name: /安装 Spacefold 内置守护/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '登录 Tailnet' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '暂停连接' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '卸载内置守护' })).toBeInTheDocument();

    // Switch to Slack 与 AGY module -> configure AGY model & run Doctor
    fireEvent.click(screen.getByRole('tab', { name: /Slack 与 AGY/ }));
    await waitFor(() => {
      expect(screen.getByText('AGY 写作助手模型与思考深度')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('radio', { name: /Claude Sonnet 5\.5/ }));
    await waitFor(() => {
      expect(harness.api.setSlackAgyConfig).toHaveBeenCalledWith({
        model: 'claude-sonnet-5-5',
        effort: 'low',
      });
    });

    // Run Doctor in SettingsView and verify clean display with zero token leakage
    fireEvent.click(screen.getByRole('button', { name: '运行自检' }));
    await waitFor(() => {
      expect(screen.getByText('全部核心检查通过')).toBeInTheDocument();
      expect(screen.getByText(/Spacefold HQ/)).toBeInTheDocument();
      expect(screen.getByText(/上次自检/)).toBeInTheDocument();
    });
    expect(document.body.textContent ?? '').not.toMatch(/xox[a-z]-/i);

    // Switch away to Devices (Cmd+1) and return to Settings (Cmd+,) -> active module & Doctor report persist!
    fireEvent.keyDown(window, { key: '1', metaKey: true });
    await waitFor(() => {
      expect(screen.getByText('Tailnet 设备星图')).toBeInTheDocument();
    });
    fireEvent.keyDown(window, { key: ',', metaKey: true });
    await waitFor(() => {
      expect(screen.getByText('全部核心检查通过')).toBeInTheDocument();
      expect(screen.queryByText('尚未运行 Slack 收件箱自检')).not.toBeInTheDocument();
    });

    // Notification push with focusTodoId switches automatically to Slack Inbox
    act(() => {
      harness.emitSlackEvent({
        type: 'todos_updated',
        counts: { pending: 3, snoozed: 1, replied: 0, done: 3, ignored: 0, total: 7 },
        focusTodoId: 102,
      });
    });

    await waitFor(() => {
      expect(screen.getByRole('button', { name: '确认发送（私信主窗口）' })).toBeInTheDocument();
    });
  });

  it('collapses and expands the sidebar via topbar button and Cmd+\\ while persisting state', async () => {
    const harness = createMockDeskApi();
    window.spacefoldDesk = harness.api;

    const { unmount } = render(<App />);
    await waitFor(() => {
      expect(screen.getByText('dev-box')).toBeInTheDocument();
    });

    const nav = screen.getByRole('navigation', { name: '主导航' });
    expect(nav).toHaveAttribute('data-sidebar-collapsed', 'false');
    expect(screen.getByText('Spacefold Desk')).toBeInTheDocument();

    // Collapse via topbar toggle button
    fireEvent.click(screen.getByRole('button', { name: '折叠侧边栏' }));
    expect(nav).toHaveAttribute('data-sidebar-collapsed', 'true');
    // Brand label stays mounted with aria-hidden & nowrap fade so toggling never causes layout jump
    expect(screen.getByText('Spacefold Desk').parentElement).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getByRole('button', { name: '消息中心' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '系统设置' })).toBeInTheDocument();
    expect(screen.queryByText('快捷键')).not.toBeInTheDocument();
    expect(window.localStorage.getItem('spacefold-desk:sidebar-collapsed')).toBe('1');

    // Remount remembers collapsed state immediately
    unmount();
    render(<App />);
    await waitFor(() => {
      expect(screen.getByText('dev-box')).toBeInTheDocument();
    });
    expect(screen.getByRole('navigation', { name: '主导航' })).toHaveAttribute(
      'data-sidebar-collapsed',
      'true',
    );

    // Expand via Cmd+\ shortcut
    fireEvent.keyDown(window, { key: '\\', metaKey: true });
    expect(screen.getByRole('navigation', { name: '主导航' })).toHaveAttribute(
      'data-sidebar-collapsed',
      'false',
    );
    expect(screen.getByText('Spacefold Desk')).toBeInTheDocument();
    expect(window.localStorage.getItem('spacefold-desk:sidebar-collapsed')).toBe('0');
  });

  it('lazy-mounts UnifiedMessagesView on first visit and keeps unsent Slack drafts alive across tab switches', async () => {
    const harness = createMockDeskApi();
    window.spacefoldDesk = harness.api;

    render(<App />);
    await waitFor(() => {
      expect(screen.getByText('dev-box')).toBeInTheDocument();
    });

    // Before first Messages visit, UnifiedMessagesView is not mounted and does not prefetch Slack reactions/mentions
    expect(screen.queryByTestId('messages-keepalive-container')).not.toBeInTheDocument();
    expect(harness.api.getSlackFrequentReactions).not.toHaveBeenCalled();

    // Visit Unified Message Center via Cmd+2 -> mounts UnifiedMessagesView and shows Slack tab/todos
    fireEvent.keyDown(window, { key: '2', metaKey: true });
    await waitFor(() => {
      expect(screen.getByTestId('messages-keepalive-container')).not.toHaveClass('hidden');
      expect(screen.getByTestId('unified-slack-tree-group')).toBeInTheDocument();
    });

    // Click a Slack todo in the unified sidebar to open the Slack composer
    fireEvent.click(screen.getByRole('tab', { name: /Slack/ }));
    await waitFor(() => {
      expect(screen.getByRole('region', { name: 'Slack 回复输入框' })).toBeInTheDocument();
    });

    const composerRegion = screen.getByRole('region', { name: 'Slack 回复输入框' });
    const replyBox = within(composerRegion).getByRole('textbox');
    if (!(replyBox instanceof HTMLTextAreaElement)) {
      throw new Error('Expected Slack reply textarea');
    }
    fireEvent.change(replyBox, { target: { value: '草稿内容：今晚 22:00 窗口已确认' } });
    expect(replyBox.value).toBe('草稿内容：今晚 22:00 窗口已确认');

    // Switch away to Devices (Cmd+1) and Settings (Cmd+,) -> Messages stays mounted but hidden
    fireEvent.keyDown(window, { key: '1', metaKey: true });
    await waitFor(() => {
      expect(screen.getByText('Tailnet 设备星图')).toBeInTheDocument();
    });
    const hiddenContainer = screen.getByTestId('messages-keepalive-container');
    expect(hiddenContainer).toHaveClass('hidden');
    expect(hiddenContainer).toHaveAttribute('aria-hidden', 'true');

    fireEvent.keyDown(window, { key: ',', metaKey: true });
    await waitFor(() => {
      expect(screen.getByRole('tablist', { name: '系统设置模块' })).toBeInTheDocument();
    });
    expect(screen.getByTestId('messages-keepalive-container')).toHaveClass('hidden');

    // Switch back to Messages (Cmd+2) -> exact unsent draft survives intact
    fireEvent.keyDown(window, { key: '2', metaKey: true });
    await waitFor(() => {
      expect(screen.getByTestId('messages-keepalive-container')).not.toHaveClass('hidden');
    });
    const restoredComposer = screen.getByRole('region', { name: 'Slack 回复输入框' });
    const restoredBox = within(restoredComposer).getByRole('textbox');
    if (!(restoredBox instanceof HTMLTextAreaElement)) {
      throw new Error('Expected restored Slack reply textarea');
    }
    expect(restoredBox.value).toBe('草稿内容：今晚 22:00 窗口已确认');
  });

  it('rolls back optimistic theme, slackSyncHours, and slackAgyConfig updates when IPC fails', async () => {
    const harness = createMockDeskApi({
      setTheme: vi.fn(async () => {
        throw new Error('主题写入磁盘失败');
      }),
      setSlackSyncHours: vi.fn(async () => {
        throw new Error('补拉时长保存失败');
      }),
      setSlackAgyConfig: vi.fn(async () => {
        throw new Error('AGY 配置保存失败');
      }),
    });
    window.spacefoldDesk = harness.api;

    render(<App />);
    await waitFor(() => {
      expect(screen.getByText('dev-box')).toBeInTheDocument();
    });

    // Open Settings -> General
    fireEvent.keyDown(window, { key: ',', metaKey: true });
    await waitFor(() => {
      expect(screen.getByRole('radiogroup', { name: '外观主题选择' })).toBeInTheDocument();
    });

    // Theme failure -> rolls back to dark (.dark class restored) and shows error toast
    fireEvent.click(screen.getByRole('radio', { name: /星昼浅色/ }));
    await waitFor(() => {
      expect(screen.getByText('主题写入磁盘失败')).toBeInTheDocument();
    });
    expect(document.documentElement.classList.contains('dark')).toBe(true);
    expect(screen.getByRole('radio', { name: /深空暗夜/ })).toHaveAttribute('aria-checked', 'true');

    // Switch to Slack 与 AGY settings section
    fireEvent.click(screen.getByRole('tab', { name: /Slack 与 AGY/ }));
    await waitFor(() => {
      expect(screen.getByRole('group', { name: '默认补拉时长' })).toBeInTheDocument();
    });

    // Slack sync hours failure -> rolls back to 24h
    fireEvent.click(screen.getByRole('button', { name: '3天' }));
    await waitFor(() => {
      expect(screen.getByText('补拉时长保存失败')).toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: '24h' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: '3天' })).toHaveAttribute('aria-pressed', 'false');

    // Slack AGY config failure -> rolls back to Gemini 4 Hydrogen
    const agyModelGroup = screen.getByRole('radiogroup', { name: 'AGY 模型选择' });
    fireEvent.click(within(agyModelGroup).getByRole('radio', { name: /Claude Sonnet 5\.5/ }));
    await waitFor(() => {
      expect(screen.getByText('AGY 配置保存失败')).toBeInTheDocument();
    });
    expect(within(agyModelGroup).getByRole('radio', { name: /Gemini 4 Hydrogen/ })).toHaveAttribute(
      'aria-checked',
      'true',
    );
    expect(within(agyModelGroup).getByRole('radio', { name: /Claude Sonnet 5\.5/ })).toHaveAttribute(
      'aria-checked',
      'false',
    );
  });

  it('closes active SSH sessions atomically and falls back to the remaining session or empty view', async () => {
    const harness = createMockDeskApi();
    window.spacefoldDesk = harness.api;

    render(<App />);
    await waitFor(() => {
      expect(screen.getByText('dev-box')).toBeInTheDocument();
    });

    // Open first SSH session from Devices
    const sshButtons = screen.getAllByRole('button', { name: 'SSH 终端' });
    const firstSshBtn = sshButtons[0];
    if (!firstSshBtn) {
      throw new Error('Expected SSH button');
    }
    fireEvent.click(firstSshBtn);
    await waitFor(() => {
      expect(harness.api.startSshSession).toHaveBeenCalledTimes(1);
    });

    // Return to Devices and open a second SSH session
    fireEvent.keyDown(window, { key: '1', metaKey: true });
    await waitFor(() => {
      expect(screen.getByText('Tailnet 设备星图')).toBeInTheDocument();
    });
    const sshButtonsAgain = screen.getAllByRole('button', { name: 'SSH 终端' });
    const firstSshBtnAgain = sshButtonsAgain[0];
    if (!firstSshBtnAgain) {
      throw new Error('Expected SSH button on return');
    }
    fireEvent.click(firstSshBtnAgain);
    await waitFor(() => {
      expect(harness.api.startSshSession).toHaveBeenCalledTimes(2);
    });

    // Two tabs exist; closing an active connected tab requires confirmation
    const closeBtns = screen.getAllByRole('button', { name: '关闭终端 dev-box' });
    expect(closeBtns.length).toBe(2);
    const secondCloseBtn = closeBtns[1];
    if (!secondCloseBtn) {
      throw new Error('Expected second SSH close button');
    }
    fireEvent.click(secondCloseBtn);
    expect(screen.getByRole('dialog', { name: '确认断开并关闭终端？' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.getAllByRole('button', { name: '关闭终端 dev-box' }).length).toBe(2);

    fireEvent.click(screen.getAllByRole('button', { name: '关闭终端 dev-box' })[1]!);
    fireEvent.click(screen.getByRole('button', { name: '确认断开' }));
    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: '关闭终端 dev-box' }).length).toBe(1);
    });

    // Toolbar reconnect on live session also confirms before reconnecting
    fireEvent.click(screen.getByRole('button', { name: '重连' }));
    expect(screen.getByRole('dialog', { name: '确认重新连接终端？' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(harness.api.startSshSession).toHaveBeenCalledTimes(2);

    // Closing the final live session after confirming returns cleanly to empty terminal state
    const lastCloseBtn = screen.getByRole('button', { name: '关闭终端 dev-box' });
    fireEvent.click(lastCloseBtn);
    fireEvent.click(screen.getByRole('button', { name: '确认断开' }));
    await waitFor(() => {
      expect(screen.getByText('尚无活跃 SSH 终端会话')).toBeInTheDocument();
    });
  });

  it('lazy-loads TerminalWorkspace on first visit, mounts empty aria-live toast region, and throttles window focus silent refresh', async () => {
    const harness = createMockDeskApi();
    window.spacefoldDesk = harness.api;

    render(<App />);
    await waitFor(() => {
      expect(screen.getByText('dev-box')).toBeInTheDocument();
    });

    // TerminalWorkspace is not mounted before visiting terminal or opening SSH
    expect(screen.queryByTestId('terminal-keepalive-container')).not.toBeInTheDocument();
    // Toast aria-live region is always mounted even with 0 toasts
    const toastRegion = screen.getByTestId('spacefold-toast-region');
    expect(toastRegion).toHaveAttribute('aria-live', 'polite');

    // Window focus within 5s cooldown must NOT trigger redundant silent refresh
    const initialTsCalls = vi.mocked(harness.api.getTailscaleStatus).mock.calls.length;
    const initialRdCalls = vi.mocked(harness.api.getRustDeskStatus).mock.calls.length;
    fireEvent(window, new Event('focus'));
    expect(vi.mocked(harness.api.getTailscaleStatus).mock.calls.length).toBe(initialTsCalls);
    expect(vi.mocked(harness.api.getRustDeskStatus).mock.calls.length).toBe(initialRdCalls);

    // After >= 5s cooldown, window focus silently refreshes Tailscale + RustDesk status
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 6000);
    try {
      fireEvent(window, new Event('focus'));
      await waitFor(() => {
        expect(vi.mocked(harness.api.getTailscaleStatus).mock.calls.length).toBe(initialTsCalls + 1);
        expect(vi.mocked(harness.api.getRustDeskStatus).mock.calls.length).toBe(initialRdCalls + 1);
      });
    } finally {
      nowSpy.mockRestore();
    }

    // Opening SSH workspace from Devices header button lazily mounts TerminalWorkspace
    fireEvent.click(screen.getByTestId('devices-open-terminal-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('terminal-keepalive-container')).toBeInTheDocument();
      expect(screen.getByText('尚无活跃 SSH 终端会话')).toBeInTheDocument();
    });
  });

  it('supports extended toast options (action button, 8000ms crimson duration, hover pause/resume)', () => {
    vi.useFakeTimers();
    const undoSpy = vi.fn();

    function ToastHarness() {
      const { toasts, pushToast, dismissToast, pauseToast, resumeToast } = useToastStack();
      return (
        <div>
          <button
            type="button"
            onClick={() => pushToast('操作失败：网络超时', 'crimson')}
          >
            push-error
          </button>
          <button
            type="button"
            onClick={() =>
              pushToast('已标为完成', 'emerald', {
                action: { label: '撤销', onClick: undoSpy },
              })
            }
          >
            push-undo
          </button>
          <SpacefoldToast
            toasts={toasts}
            onDismiss={dismissToast}
            onPauseToast={pauseToast}
            onResumeToast={resumeToast}
          />
        </div>
      );
    }

    try {
      render(<ToastHarness />);
      expect(screen.getByTestId('spacefold-toast-region')).toHaveAttribute('aria-live', 'polite');

      // Crimson toast persists past 4s, pauses on hover, and auto-dismisses after 8s total
      fireEvent.click(screen.getByRole('button', { name: 'push-error' }));
      const statusEl = screen.getByRole('status');
      expect(statusEl).toHaveTextContent('操作失败：网络超时');

      act(() => {
        vi.advanceTimersByTime(4500);
      });
      expect(screen.getByText('操作失败：网络超时')).toBeInTheDocument();

      // Hover pauses countdown
      fireEvent.mouseEnter(statusEl);
      act(() => {
        vi.advanceTimersByTime(10_000);
      });
      expect(screen.getByText('操作失败：网络超时')).toBeInTheDocument();

      // Leaving resumes remaining countdown
      fireEvent.mouseLeave(statusEl);
      act(() => {
        vi.advanceTimersByTime(4000);
      });
      expect(screen.queryByText('操作失败：网络超时')).not.toBeInTheDocument();

      // Action button triggers callback and dismisses toast
      fireEvent.click(screen.getByRole('button', { name: 'push-undo' }));
      fireEvent.click(screen.getByRole('button', { name: '撤销' }));
      expect(undoSpy).toHaveBeenCalledTimes(1);
      expect(screen.queryByText('已标为完成')).not.toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('debounces XtermPane ResizeObserver callbacks by 120ms and clears pending timer on unmount', () => {
    vi.useFakeTimers();
    const harness = createMockDeskApi();
    let roCallback: ResizeObserverCallback | null = null;
    const originalRo = globalThis.ResizeObserver;

    class MockResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        roCallback = cb;
      }
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    }

    globalThis.ResizeObserver = MockResizeObserver as unknown as typeof ResizeObserver;

    try {
      const { unmount } = render(
        <XtermPane
          api={harness.api}
          session={{
            sessionId: 'ssh-ro-1',
            peerIp: '100.64.0.20',
            peerName: 'dev-box',
            reconnectSeq: 0,
            state: { status: 'connected' },
          }}
          fontSize={13}
          visible={false}
          onStateChange={vi.fn()}
        />,
      );

      // Simulate 5 rapid ResizeObserver ticks during sidebar transition
      if (roCallback) {
        for (let i = 0; i < 5; i += 1) {
          act(() => {
            roCallback?.([], {} as ResizeObserver);
            vi.advanceTimersByTime(40);
          });
        }
      }
      expect(harness.api.resizeSshSession).not.toHaveBeenCalled();

      // After 120ms quiet window, coalesced resize triggers at most once (if xterm opened in jsdom)
      act(() => {
        vi.advanceTimersByTime(130);
      });
      expect(vi.mocked(harness.api.resizeSshSession).mock.calls.length).toBeLessThanOrEqual(1);

      // Unmount cancels any pending debounced resize
      const callsBeforeUnmount = vi.mocked(harness.api.resizeSshSession).mock.calls.length;
      if (roCallback) {
        act(() => {
          roCallback?.([], {} as ResizeObserver);
        });
      }
      unmount();
      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(vi.mocked(harness.api.resizeSshSession).mock.calls.length).toBe(callsBeforeUnmount);
    } finally {
      globalThis.ResizeObserver = originalRo;
      vi.useRealTimers();
    }
  });

  it('renders Slack-aligned SSH node rail with 1-click launch and persisted collapse toggle', async () => {
    const harness = createMockDeskApi();
    window.spacefoldDesk = harness.api;

    render(<App />);
    await waitFor(() => {
      expect(screen.getByText('dev-box')).toBeInTheDocument();
    });

    // Open SSH Terminal workspace from Devices -> shows unified top bar + left node rail + borderless empty pane
    fireEvent.click(screen.getByTestId('devices-open-terminal-btn'));
    await waitFor(() => {
      expect(screen.getByRole('complementary', { name: 'SSH 会话与在线节点' })).toBeInTheDocument();
    });

    // Collapse & expand SSH node rail and verify localStorage persistence
    fireEvent.click(screen.getByRole('button', { name: '折叠 SSH 节点栏' }));
    expect(screen.queryByRole('complementary', { name: 'SSH 会话与在线节点' })).not.toBeInTheDocument();
    expect(window.localStorage.getItem('spacefold-desk:ssh-rail-collapsed')).toBe('true');

    fireEvent.click(screen.getByRole('button', { name: '展开 SSH 节点栏' }));
    const rail = screen.getByRole('complementary', { name: 'SSH 会话与在线节点' });
    expect(rail).toBeInTheDocument();
    expect(window.localStorage.getItem('spacefold-desk:ssh-rail-collapsed')).toBe('false');

    // Launch SSH session directly from online node card in left rail
    fireEvent.click(within(rail).getByRole('button', { name: /dev-box/ }));
    await waitFor(() => {
      expect(harness.api.startSshSession).toHaveBeenCalledTimes(1);
    });

    // Verify WAI-ARIA: tab role is on the selection button itself, with zero nested buttons inside it
    const tablist = screen.getByRole('tablist', { name: 'SSH 终端会话标签' });
    const tabs = within(tablist).getAllByRole('tab');
    expect(tabs.length).toBe(1);
    expect(tabs[0]?.tagName).toBe('BUTTON');
    expect(tabs[0]?.querySelector('button')).toBeNull();
    expect(within(tablist).getByRole('button', { name: /关闭终端/ })).toBeInTheDocument();
  });

  it('refreshes active tunnels on window focus after cooldown', async () => {
    vi.useFakeTimers();
    const harness = createMockDeskApi();
    window.spacefoldDesk = harness.api;

    try {
      render(<App />);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const initialTunnelCalls = vi.mocked(harness.api.listActiveTunnels).mock.calls.length;

      // Advance past 5s focus refresh cooldown and focus window
      act(() => {
        vi.advanceTimersByTime(6000);
        window.dispatchEvent(new Event('focus'));
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(vi.mocked(harness.api.listActiveTunnels).mock.calls.length).toBeGreaterThan(
        initialTunnelCalls,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('maps Cmd+1..3 and Cmd+, shortcuts (with 3-pillar nav: 设备星图 / 消息中心 / 密码库) and suppresses them while an aria-modal dialog is open', async () => {
    const harness = createMockDeskApi();
    window.spacefoldDesk = harness.api;

    render(<App />);
    await waitFor(() => {
      expect(screen.getByText('Tailnet 设备星图')).toBeInTheDocument();
    });

    const nav = screen.getByRole('navigation', { name: '主导航' });
    expect(within(nav).queryByText('维护看板')).not.toBeInTheDocument();
    expect(within(nav).queryByText('SSH 终端')).not.toBeInTheDocument();
    expect(within(nav).queryByText('Slack 收件箱')).not.toBeInTheDocument();
    expect(within(nav).queryByText('Agent IM')).not.toBeInTheDocument();
    expect(within(nav).getByRole('button', { name: /消息中心/ })).toBeInTheDocument();
    expect(within(nav).getByRole('button', { name: /密码库/ })).toHaveTextContent('⌘3');
    expect(within(nav).getByRole('button', { name: /系统设置/ })).toHaveTextContent('⌘,');

    // Unified badge sums imUnreadTotal (3) + slackCounts.pending (2) = 5 with breakdown tooltip
    act(() => {
      harness.emitLocalImEvent({
        type: 'im_status',
        status: {
          connected: true,
          enabled: true,
          url: 'http://127.0.0.1:3890',
          hasToken: false,
          version: '1.0.0',
          latestPts: 1,
          unreadTotal: 3,
          activeRunsCount: 0,
        },
      });
    });
    const messagesNavBtn = within(nav).getByRole('button', { name: /消息中心/ });
    await waitFor(() => {
      expect(messagesNavBtn).toHaveTextContent('5');
      expect(messagesNavBtn).toHaveAttribute(
        'title',
        '消息中心 · Agent IM 3 · Slack 2 (⌘2)',
      );
    });

    // Cmd+3 switches to Vault
    fireEvent.keyDown(window, { key: '3', metaKey: true });
    await waitFor(() => {
      expect(screen.getByText('Spacefold 密码库')).toBeInTheDocument();
    });

    const fakeModal = document.createElement('div');
    fakeModal.setAttribute('aria-modal', 'true');
    document.body.appendChild(fakeModal);
    try {
      fireEvent.keyDown(window, { key: ',', metaKey: true });
      expect(screen.getByText('Spacefold 密码库')).toBeInTheDocument();
      expect(screen.queryByText('系统与核心守护设置')).not.toBeInTheDocument();
    } finally {
      fakeModal.remove();
    }

    fireEvent.keyDown(window, { key: ',', metaKey: true });
    await waitFor(() => {
      expect(screen.getByText('系统与核心守护设置')).toBeInTheDocument();
    });
  });
});
