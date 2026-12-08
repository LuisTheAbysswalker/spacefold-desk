import { z } from 'zod';
import { IPC_CHANNELS } from '../../shared/ipc-channels';
import type {
  ActionResult,
  TailscaleDaemonInfo,
  TailscalePingResult,
  TailscaleState,
} from '../../shared/types';
import type { MainServiceContainer } from '../bootstrap';
import { handleTrustedIpc } from './origin-guard';

const NonEmptyStringSchema = z.string().trim().min(1).max(256);
const BooleanSchema = z.boolean();

export function registerTailscaleIpc(container: MainServiceContainer): void {
  handleTrustedIpc(IPC_CHANNELS.TAILSCALE_GET_STATUS, async (): Promise<TailscaleState> => {
    if (!container.tailscaleService) return { status: 'error', message: 'Tailscale 服务未初始化' };
    return container.tailscaleService.getStatus();
  });

  handleTrustedIpc(IPC_CHANNELS.TAILSCALE_GET_DAEMON_INFO, async (): Promise<TailscaleDaemonInfo> => {
    if (!container.tailscaleService) {
      return {
        activeEngine: 'none',
        binaryBuilt: false,
        launchDaemonInstalled: false,
        launchDaemonRunning: false,
        systemTailscaleDetected: false,
        socketPath: null,
      };
    }
    return container.tailscaleService.getDaemonInfo();
  });

  handleTrustedIpc(
    IPC_CHANNELS.TAILSCALE_PING_PEER,
    async (_ev, rawIp: unknown): Promise<TailscalePingResult> => {
      const parsed = NonEmptyStringSchema.safeParse(rawIp);
      if (!parsed.success) {
        return { status: 'error', ip: '', message: 'IP 参数无效' };
      }
      if (!container.tailscaleService) {
        return { status: 'error', ip: parsed.data, message: 'Tailscale 服务未初始化' };
      }
      return container.tailscaleService.pingPeer(parsed.data);
    },
  );

  handleTrustedIpc(IPC_CHANNELS.TAILSCALE_INSTALL_DAEMON, async (): Promise<ActionResult> => {
    if (!container.tailscaleService) return { ok: false, message: 'Tailscale 服务未初始化' };
    return container.tailscaleService.installEmbeddedDaemon();
  });

  handleTrustedIpc(IPC_CHANNELS.TAILSCALE_UNINSTALL_DAEMON, async (): Promise<ActionResult> => {
    if (!container.tailscaleService) return { ok: false, message: 'Tailscale 服务未初始化' };
    return container.tailscaleService.uninstallEmbeddedDaemon();
  });

  handleTrustedIpc(
    IPC_CHANNELS.TAILSCALE_START_LOGIN,
    async (): Promise<{ ok: true; authUrl?: string } | { ok: false; message: string }> => {
      if (!container.tailscaleService) return { ok: false, message: 'Tailscale 服务未初始化' };
      return container.tailscaleService.startLogin();
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.TAILSCALE_SET_CONNECTED,
    async (_ev, rawConnected: unknown): Promise<ActionResult> => {
      const parsed = BooleanSchema.safeParse(rawConnected);
      if (!parsed.success) return { ok: false, message: '连接开关参数无效' };
      if (!container.tailscaleService) return { ok: false, message: 'Tailscale 服务未初始化' };
      return container.tailscaleService.setConnected(parsed.data);
    },
  );
}
