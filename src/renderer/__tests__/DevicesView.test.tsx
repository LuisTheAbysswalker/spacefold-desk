// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TailscaleState } from '../../shared/types';
import {
  DevicesView,
  type DevicesViewProps,
} from '../features/devices/DevicesView';
import {
  SAMPLE_DAEMON_INFO,
  SAMPLE_PEERS,
  SAMPLE_PREFERENCES,
  SAMPLE_RUSTDESK_EMBEDDED,
  SAMPLE_SELF_PEER,
  SAMPLE_TAILSCALE_READY,
} from './mockApi';

afterEach(() => {
  cleanup();
});

function buildProps(overrides: Partial<DevicesViewProps> = {}): DevicesViewProps {
  return {
    tailscaleState: SAMPLE_TAILSCALE_READY,
    daemonInfo: SAMPLE_DAEMON_INFO,
    rustDeskStatus: SAMPLE_RUSTDESK_EMBEDDED,
    preferences: SAMPLE_PREFERENCES,
    activeTunnels: [],
    pingMap: {},
    refreshing: false,
    pingingAll: false,
    busyDaemonAction: false,
    onRefresh: vi.fn(async () => undefined),
    onPingPeer: vi.fn(async () => undefined),
    onPingAll: vi.fn(async () => undefined),
    onCopyIp: vi.fn(async () => undefined),
    onLaunchRustDesk: vi.fn(async () => undefined),
    onOpenSsh: vi.fn(),
    onSavePeerConfig: vi.fn(async () => undefined),
    onUpsertPortPreset: vi.fn(async () => undefined),
    onDeletePortPreset: vi.fn(async () => undefined),
    onOpenPort: vi.fn(async () => undefined),
    onCloseTunnel: vi.fn(async () => undefined),
    onOpenExternalUrl: vi.fn(async () => undefined),
    onStartLogin: vi.fn(async () => undefined),
    onInstallEmbeddedDaemon: vi.fn(async () => undefined),
    onConnectTailscale: vi.fn(async () => undefined),
    onOpenSettings: vi.fn(),
    ...overrides,
  };
}

describe('DevicesView', () => {
  it('renders loading (with SpacefoldOrb), not_installed, needs_login, stopped, error, and empty states with actions', () => {
    const installFn = vi.fn(async () => undefined);
    const loginFn = vi.fn(async () => undefined);
    const connectFn = vi.fn(async () => undefined);
    const refreshFn = vi.fn(async () => undefined);

    const { rerender, container } = render(
      <DevicesView {...buildProps({ tailscaleState: { status: 'loading' } })} />,
    );
    expect(screen.getByText('正在扫描 Tailnet 设备星图…')).toBeInTheDocument();
    expect(container.querySelector('[data-orb-mode]')).toBeInTheDocument();

    rerender(
      <DevicesView
        {...buildProps({
          tailscaleState: { status: 'not_installed', message: '未找到 tailscaled' },
          onInstallEmbeddedDaemon: installFn,
        })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /一键安装 Spacefold 内置守护/ }));
    expect(installFn).toHaveBeenCalledTimes(1);

    rerender(
      <DevicesView
        {...buildProps({
          tailscaleState: {
            status: 'needs_login',
            engine: 'embedded-daemon',
            authUrl: 'https://login.tailscale.com/a/test',
            message: '请登录 Tailnet',
          },
          onStartLogin: loginFn,
        })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /立即 OAuth 登录/ }));
    expect(loginFn).toHaveBeenCalledTimes(1);

    rerender(
      <DevicesView
        {...buildProps({
          tailscaleState: {
            status: 'stopped',
            engine: 'system',
            backendState: 'Stopped',
            message: '已停止',
          },
          onConnectTailscale: connectFn,
        })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /一键启动连接/ }));
    expect(connectFn).toHaveBeenCalledTimes(1);

    rerender(
      <DevicesView
        {...buildProps({
          tailscaleState: { status: 'error', message: 'IPC 超时' },
          onRefresh: refreshFn,
        })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: /重试连接/ }));
    expect(refreshFn).toHaveBeenCalledTimes(1);

    const emptyReady: TailscaleState = {
      status: 'ready',
      engine: 'embedded-daemon',
      backendState: 'Running',
      tailnetName: 'spacefold.ts.net',
      magicDnsSuffix: 'tailnet.ts.net',
      self: SAMPLE_SELF_PEER,
      peers: [],
      updatedAt: Date.now(),
    };
    rerender(<DevicesView {...buildProps({ tailscaleState: emptyReady })} />);
    expect(screen.getByText('Tailnet 中尚无其他远程设备')).toBeInTheDocument();
  });

  it('renders telemetry bar with :21118 RustDesk status, live latency pills, desktop launch, SSH trigger, and modals', async () => {
    const onLaunchRustDesk = vi.fn(async () => undefined);
    const onOpenSsh = vi.fn();
    const onSavePeerConfig = vi.fn(async () => undefined);
    const onOpenPort = vi.fn(async () => undefined);
    const onCloseTunnel = vi.fn(async () => undefined);

    render(
      <DevicesView
        {...buildProps({
          pingMap: {
            '100.64.0.20': {
              state: 'result',
              data: {
                status: 'ok',
                ip: '100.64.0.20',
                latencyMs: 12,
                direct: true,
                endpoint: '192.168.1.20:41641',
                derpRegion: '',
              },
            },
          },
          activeTunnels: [
            {
              id: 'tun-1',
              peerIp: '100.64.0.20',
              remotePort: 3000,
              localPort: 13000,
              title: 'Web App',
              status: 'running',
            },
          ],
          onLaunchRustDesk,
          onOpenSsh,
          onSavePeerConfig,
          onOpenPort,
          onCloseTunnel,
        })}
      />,
    );

    expect(screen.getByText('Spacefold 内置守护')).toBeInTheDocument();
    expect(screen.getByText('内置远控在线 · :21118')).toBeInTheDocument();
    expect(screen.getByText('12ms · 直连')).toBeInTheDocument();

    // Launch RustDesk on online peer
    const connectButtons = screen.getAllByRole('button', { name: '连接桌面' });
    expect(connectButtons[0]).toBeEnabled();
    expect(connectButtons[1]).toBeDisabled(); // offline peer
    fireEvent.click(connectButtons[0]!);
    await waitFor(() => {
      expect(onLaunchRustDesk).toHaveBeenCalledWith(SAMPLE_PEERS[0]);
    });

    // Open SSH on online peer
    const sshButtons = screen.getAllByRole('button', { name: 'SSH 终端' });
    fireEvent.click(sshButtons[0]!);
    expect(onOpenSsh).toHaveBeenCalledWith(SAMPLE_PEERS[0]);

    // Open PeerConfigModal and save alias + sshUser
    const configButtons = screen.getAllByRole('button', { name: '设备配置' });
    fireEvent.click(configButtons[0]!);
    fireEvent.change(screen.getByLabelText('自定义别名'), { target: { value: '生产构建机' } });
    fireEvent.change(screen.getByLabelText('默认 SSH 用户名'), { target: { value: 'ubuntu' } });
    fireEvent.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => {
      expect(onSavePeerConfig).toHaveBeenCalledWith({
        peerIp: '100.64.0.20',
        alias: '生产构建机',
        sshUser: 'ubuntu',
      });
    });

    // Open PortForwardModal and close active tunnel
    const portButtons = screen.getAllByRole('button', { name: '端口映射' });
    fireEvent.click(portButtons[0]!);
    expect(screen.getByText('端口映射与本地隧道')).toBeInTheDocument();
    expect(screen.getByText(/127\.0\.0\.1:13000/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    await waitFor(() => {
      expect(onCloseTunnel).toHaveBeenCalledWith('tun-1');
    });
  });

  it('handles PortForwardModal validation, preset CRUD, tunnel creation errors, and errored active tunnels', async () => {
    const onOpenPort = vi.fn(async () => undefined);
    const onUpsertPortPreset = vi.fn(async () => undefined);
    const onDeletePortPreset = vi.fn(async () => undefined);
    const onCloseTunnel = vi.fn(async () => undefined);
    const onOpenExternalUrl = vi.fn(async () => undefined);

    render(
      <DevicesView
        {...buildProps({
          preferences: {
            ...SAMPLE_PREFERENCES,
            peerConfigs: {
              '100.64.0.20': { alias: 'Dev Node', sshUser: 'ops' },
            },
            portPresets: [
              {
                id: 'preset-grafana',
                peerIp: '100.64.0.20',
                title: 'Grafana',
                port: 3001,
                path: '/dash',
                https: false,
                viaSsh: true,
              },
            ],
          },
          activeTunnels: [
            {
              id: 'tun-err',
              peerIp: '100.64.0.20',
              remotePort: 5432,
              localPort: 15432,
              title: 'Postgres Tunnel',
              status: 'error',
              error: 'SSH 进程意外退出 (exit 255)',
            },
          ],
          onOpenPort,
          onUpsertPortPreset,
          onDeletePortPreset,
          onCloseTunnel,
          onOpenExternalUrl,
        })}
      />,
    );

    const portButtons = screen.getAllByRole('button', { name: '端口映射' });
    const firstPortBtn = portButtons[0];
    if (!firstPortBtn) {
      throw new Error('Expected port forward button');
    }
    fireEvent.click(firstPortBtn);

    // Errored active tunnel renders status pill + error reason, hides 浏览, allows 关闭
    expect(screen.getByText('异常')).toBeInTheDocument();
    expect(screen.getByText('SSH 进程意外退出 (exit 255)')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '浏览' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    await waitFor(() => {
      expect(onCloseTunnel).toHaveBeenCalledWith('tun-err');
    });

    // Launch saved SSH preset & delete saved preset
    fireEvent.click(screen.getByRole('button', { name: '建隧道' }));
    await waitFor(() => {
      expect(onOpenPort).toHaveBeenCalledWith({
        peerIp: '100.64.0.20',
        port: 3001,
        path: '/dash',
        https: false,
        viaSsh: true,
        sshUser: 'ops',
        title: 'Grafana',
      });
    });

    fireEvent.click(screen.getByRole('button', { name: '删除预设 Grafana' }));
    expect(onDeletePortPreset).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '确认删除预设 Grafana' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(onDeletePortPreset).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '删除预设 Grafana' }));
    fireEvent.click(screen.getByRole('button', { name: '确认删除预设 Grafana' }));
    await waitFor(() => {
      expect(onDeletePortPreset).toHaveBeenCalledWith('preset-grafana');
    });

    // Invalid port blocks submission and renders inline alert
    fireEvent.change(screen.getByLabelText('端口'), { target: { value: '70000' } });
    fireEvent.click(screen.getByRole('button', { name: '直接打开' }));
    expect(screen.getByRole('alert')).toHaveTextContent('端口号必须在 1 - 65535 之间');
    expect(onOpenPort).toHaveBeenCalledTimes(1);

    // Quick launch tunnel creation failure surfaces error alert and recovers button state
    onOpenPort.mockRejectedValueOnce(new Error('SSH 隧道建立超时'));
    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'Internal API' } });
    fireEvent.change(screen.getByLabelText('端口'), { target: { value: '8443' } });
    fireEvent.change(screen.getByLabelText('路径（可选）'), { target: { value: '/health' } });
    fireEvent.click(screen.getByLabelText('使用 HTTPS'));
    fireEvent.click(screen.getByLabelText('通过本地 SSH 隧道穿透（访问远端 localhost）'));
    fireEvent.click(screen.getByRole('button', { name: '直接打开' }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('SSH 隧道建立超时');
    });
    expect(screen.getByRole('button', { name: '直接打开' })).toBeEnabled();

    // Saving preset failure renders alert; retry succeeds and clears title/path
    onUpsertPortPreset.mockRejectedValueOnce(new Error('磁盘写入失败'));
    fireEvent.click(screen.getByRole('button', { name: '保存为预设' }));
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('磁盘写入失败');
    });

    fireEvent.click(screen.getByRole('button', { name: '保存为预设' }));
    await waitFor(() => {
      expect(onUpsertPortPreset).toHaveBeenCalledTimes(2);
    });
    const titleInput = screen.getByLabelText('名称');
    if (!(titleInput instanceof HTMLInputElement)) {
      throw new Error('Expected title input element');
    }
    expect(titleInput.value).toBe('');
  });

  it('catches PortForwardModal preset launch, tunnel close, and delete errors and notifies crimson', async () => {
    const onOpenPort = vi.fn(async () => {
      throw new Error('端口预设打开失败');
    });
    const onCloseTunnel = vi.fn(async () => {
      throw new Error('关闭隧道进程失败');
    });
    const onDeletePortPreset = vi.fn(async () => {
      throw new Error('删除预设写入失败');
    });
    const onNotify = vi.fn();

    render(
      <DevicesView
        {...buildProps({
          preferences: {
            ...SAMPLE_PREFERENCES,
            portPresets: [
              {
                id: 'preset-api',
                peerIp: '100.64.0.20',
                title: 'API',
                port: 8080,
                path: '',
                https: false,
                viaSsh: true,
              },
            ],
          },
          activeTunnels: [
            {
              id: 'tun-fail',
              peerIp: '100.64.0.20',
              remotePort: 8080,
              localPort: 18080,
              title: 'API Tunnel',
              status: 'running',
            },
          ],
          onOpenPort,
          onCloseTunnel,
          onDeletePortPreset,
          onNotify,
        })}
      />,
    );

    const portButtons = screen.getAllByRole('button', { name: '端口映射' });
    fireEvent.click(portButtons[0]!);

    fireEvent.click(screen.getByRole('button', { name: '建隧道' }));
    await waitFor(() => {
      expect(onNotify).toHaveBeenCalledWith('端口预设打开失败', 'crimson');
      expect(screen.getByRole('alert')).toHaveTextContent('端口预设打开失败');
    });

    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    await waitFor(() => {
      expect(onNotify).toHaveBeenCalledWith('关闭隧道进程失败', 'crimson');
      expect(screen.getByRole('alert')).toHaveTextContent('关闭隧道进程失败');
    });

    fireEvent.click(screen.getByRole('button', { name: '删除预设 API' }));
    fireEvent.click(screen.getByRole('button', { name: '确认删除预设 API' }));
    await waitFor(() => {
      expect(onNotify).toHaveBeenCalledWith('删除预设写入失败', 'crimson');
      expect(screen.getByRole('alert')).toHaveTextContent('删除预设写入失败');
    });
  });

  it('handles PeerConfigModal initial values, trimming, save failure alert, retry, and cancel', async () => {
    const onSavePeerConfig = vi
      .fn<DevicesViewProps['onSavePeerConfig']>()
      .mockRejectedValueOnce(new Error('IPC 持久化失败'))
      .mockResolvedValueOnce(undefined);

    render(
      <DevicesView
        {...buildProps({
          preferences: {
            ...SAMPLE_PREFERENCES,
            peerConfigs: {
              '100.64.0.20': { alias: '旧别名', sshUser: 'root' },
            },
          },
          onSavePeerConfig,
        })}
      />,
    );

    const configButtons = screen.getAllByRole('button', { name: '设备配置' });
    const firstConfigBtn = configButtons[0];
    if (!firstConfigBtn) {
      throw new Error('Expected device config button');
    }
    fireEvent.click(firstConfigBtn);

    const aliasInput = screen.getByLabelText('自定义别名');
    const sshUserInput = screen.getByLabelText('默认 SSH 用户名');
    if (!(aliasInput instanceof HTMLInputElement) || !(sshUserInput instanceof HTMLInputElement)) {
      throw new Error('Expected PeerConfigModal inputs');
    }
    expect(aliasInput.value).toBe('旧别名');
    expect(sshUserInput.value).toBe('root');

    // Edit with surrounding whitespace and trigger failed save -> modal stays open with alert
    fireEvent.change(aliasInput, { target: { value: '  编译节点 A  ' } });
    fireEvent.change(sshUserInput, { target: { value: '  deploy  ' } });
    fireEvent.click(screen.getByRole('button', { name: '保存配置' }));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('IPC 持久化失败');
    });
    expect(onSavePeerConfig).toHaveBeenCalledWith({
      peerIp: '100.64.0.20',
      alias: '编译节点 A',
      sshUser: 'deploy',
    });
    expect(screen.getByRole('dialog', { name: '设备配置' })).toBeInTheDocument();

    // Retry succeeds and closes modal
    fireEvent.click(screen.getByRole('button', { name: '保存配置' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '设备配置' })).not.toBeInTheDocument();
    });
    expect(onSavePeerConfig).toHaveBeenCalledTimes(2);

    // Reopen and cancel closes without saving
    fireEvent.click(firstConfigBtn);
    expect(screen.getByRole('dialog', { name: '设备配置' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog', { name: '设备配置' })).not.toBeInTheDocument();
    expect(onSavePeerConfig).toHaveBeenCalledTimes(2);
  });

  it('preserves https/path on active tunnel browse URL and splits submittingAction spinners in PortForwardModal', async () => {
    const deferred: { resolve: (() => void) | null } = { resolve: null };
    const onOpenPort = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          deferred.resolve = resolve;
        }),
    );
    const onOpenExternalUrl = vi.fn(async () => undefined);

    render(
      <DevicesView
        {...buildProps({
          activeTunnels: [
            {
              id: 'tun-https',
              peerIp: '100.64.0.20',
              remotePort: 8443,
              localPort: 18443,
              title: 'HTTPS Dashboard',
              https: true,
              path: '/admin/metrics',
              status: 'running',
            },
          ],
          onOpenPort,
          onOpenExternalUrl,
        })}
      />,
    );

    const portButtons = screen.getAllByRole('button', { name: '端口映射' });
    fireEvent.click(portButtons[0]!);

    // Active tunnel preserves https scheme and path when opening in browser
    fireEvent.click(screen.getByRole('button', { name: '浏览' }));
    await waitFor(() => {
      expect(onOpenExternalUrl).toHaveBeenCalledWith('https://127.0.0.1:18443/admin/metrics');
    });

    // Clicking 直接打开 only marks 直接打开 busy, not 保存为预设
    const quickOpenBtn = screen.getByRole('button', { name: '直接打开' });
    const savePresetBtn = screen.getByRole('button', { name: '保存为预设' });
    fireEvent.click(quickOpenBtn);

    expect(quickOpenBtn).toHaveAttribute('aria-busy', 'true');
    expect(savePresetBtn).not.toHaveAttribute('aria-busy', 'true');
    expect(savePresetBtn).toBeDisabled();

    deferred.resolve?.();
    await waitFor(() => {
      expect(quickOpenBtn).not.toHaveAttribute('aria-busy', 'true');
      expect(savePresetBtn).toBeEnabled();
    });
  });
});
