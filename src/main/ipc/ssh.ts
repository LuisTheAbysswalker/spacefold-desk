import { z } from 'zod';
import { IPC_CHANNELS } from '../../shared/ipc-channels';
import {
  OpenPortInputSchema,
  SshInputSchema,
  SshResizeInputSchema,
  SshStartInputSchema,
  type ActionResult,
  type ActiveTunnel,
  type OpenPortResult,
} from '../../shared/types';
import type { MainServiceContainer } from '../bootstrap';
import { handleTrustedIpc } from './origin-guard';

const NonEmptyStringSchema = z.string().trim().min(1).max(256);

export function registerSshAndTunnelIpc(container: MainServiceContainer): void {
  // ---- Port forwards & tunnels ----
  handleTrustedIpc(IPC_CHANNELS.TUNNELS_LIST, async (): Promise<ActiveTunnel[]> => {
    return container.tunnelManager?.listActiveTunnels() ?? [];
  });

  handleTrustedIpc(
    IPC_CHANNELS.TUNNELS_OPEN,
    async (_ev, rawInput: unknown): Promise<OpenPortResult> => {
      const parsed = OpenPortInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: `端口配置无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
        };
      }
      if (!container.tunnelManager) return { ok: false, message: '隧道管理器未初始化' };
      return container.tunnelManager.openPortOrTunnel(parsed.data);
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.TUNNELS_CLOSE,
    async (_ev, rawId: unknown): Promise<ActionResult> => {
      const parsed = NonEmptyStringSchema.safeParse(rawId);
      if (!parsed.success) return { ok: false, message: '隧道 ID 无效' };
      if (!container.tunnelManager) return { ok: false, message: '隧道管理器未初始化' };
      return container.tunnelManager.closeTunnel(parsed.data);
    },
  );

  // ---- Embedded SSH PTY ----
  handleTrustedIpc(IPC_CHANNELS.SSH_START, async (_ev, rawInput: unknown): Promise<ActionResult> => {
    const parsed = SshStartInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        message: `SSH 启动参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      };
    }
    if (!container.sshPtyManager) return { ok: false, message: 'SSH PTY 管理器未初始化' };
    return container.sshPtyManager.startSession(parsed.data);
  });

  handleTrustedIpc(IPC_CHANNELS.SSH_WRITE, async (_ev, rawInput: unknown): Promise<ActionResult> => {
    const parsed = SshInputSchema.safeParse(rawInput);
    if (!parsed.success) return { ok: false, message: 'SSH 输入参数无效' };
    if (!container.sshPtyManager) return { ok: false, message: 'SSH PTY 管理器未初始化' };
    return container.sshPtyManager.writeInput(parsed.data);
  });

  handleTrustedIpc(IPC_CHANNELS.SSH_RESIZE, async (_ev, rawInput: unknown): Promise<ActionResult> => {
    const parsed = SshResizeInputSchema.safeParse(rawInput);
    if (!parsed.success) return { ok: false, message: 'SSH 窗口尺寸无效' };
    if (!container.sshPtyManager) return { ok: false, message: 'SSH PTY 管理器未初始化' };
    return container.sshPtyManager.resizeSession(parsed.data);
  });

  handleTrustedIpc(IPC_CHANNELS.SSH_CLOSE, async (_ev, rawId: unknown): Promise<ActionResult> => {
    const parsed = NonEmptyStringSchema.safeParse(rawId);
    if (!parsed.success) return { ok: false, message: '会话 ID 无效' };
    if (!container.sshPtyManager) return { ok: false, message: 'SSH PTY 管理器未初始化' };
    return container.sshPtyManager.closeSession(parsed.data);
  });
}
