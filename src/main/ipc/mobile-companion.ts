import { shell } from 'electron';
import { z } from 'zod';
import { IPC_CHANNELS } from '../../shared/ipc-channels';
import {
  AgyRespondPermissionIpcInputSchema,
  MacKeepAwakeInputSchema,
  MobileDropSendFilesInputSchema,
  MobileDropSendTextInputSchema,
  type ActionResult,
  type AgySessionSummary,
  type AgyStatus,
  type MacSystemStatusResult,
  type MobileCompanionStatus,
  type MobileDropActionResult,
  type MobileDropBatchSendResult,
  type MobileDropListResult,
  type MobilePairingResult,
} from '../../shared/types';
import type { MainServiceContainer } from '../bootstrap';
import { handleTrustedIpc } from './origin-guard';

const BooleanInputSchema = z.boolean();
const DeviceIdInputSchema = z.string().trim().min(1).max(128);
const DropIdInputSchema = z.string().trim().min(1).max(80);
const AgySessionIdInputSchema = z.string().trim().min(1).max(128);

function requireMobileCompanionServer(container: MainServiceContainer) {
  const server = container.mobileCompanionServer;
  if (!server) {
    throw new Error('移动端伴侣服务尚未初始化');
  }
  return server;
}

export function registerMobileCompanionIpc(container: MainServiceContainer): void {
  handleTrustedIpc(
    IPC_CHANNELS.MOBILE_COMPANION_GET_STATUS,
    async (): Promise<MobileCompanionStatus> => {
      return requireMobileCompanionServer(container).reconcile();
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MOBILE_COMPANION_SET_ENABLED,
    async (_ev, rawEnabled: unknown): Promise<MobileCompanionStatus> => {
      const parsed = BooleanInputSchema.safeParse(rawEnabled);
      if (!parsed.success) {
        throw new Error('移动端联机开关参数无效');
      }
      const server = requireMobileCompanionServer(container);
      await container.preferencesStore.setMobileCompanionEnabled(parsed.data);
      return server.setEnabled(parsed.data);
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MOBILE_COMPANION_CREATE_PAIRING,
    async (): Promise<MobilePairingResult> => {
      return requireMobileCompanionServer(container).createPairingSession();
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MOBILE_COMPANION_REVOKE_DEVICE,
    async (_ev, rawDeviceId: unknown): Promise<MobileCompanionStatus> => {
      const parsed = DeviceIdInputSchema.safeParse(rawDeviceId);
      if (!parsed.success) {
        throw new Error('设备 ID 参数无效');
      }
      return requireMobileCompanionServer(container).revokeDevice(parsed.data);
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MOBILE_COMPANION_REVOKE_ALL,
    async (): Promise<MobileCompanionStatus> => {
      return requireMobileCompanionServer(container).revokeAllDevices();
    },
  );

  // Mobile Bridge (Bidirectional Drop)
  handleTrustedIpc(
    IPC_CHANNELS.MOBILE_BRIDGE_LIST_DROPS,
    async (): Promise<MobileDropListResult> => {
      const server = container.mobileCompanionServer;
      if (!server) {
        return { ok: false, message: '移动端伴侣服务尚未初始化' };
      }
      return { ok: true, items: server.listDrops() };
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MOBILE_BRIDGE_SEND_TEXT,
    async (_ev, rawInput: unknown): Promise<MobileDropActionResult> => {
      const parsed = MobileDropSendTextInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: parsed.error.issues[0]?.message ?? '发送内容参数无效',
        };
      }
      const server = container.mobileCompanionServer;
      if (!server) {
        return { ok: false, message: '移动端伴侣服务尚未初始化' };
      }
      return server.sendDesktopTextDrop(parsed.data);
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MOBILE_BRIDGE_SEND_CLIPBOARD,
    async (): Promise<MobileDropActionResult> => {
      const server = container.mobileCompanionServer;
      if (!server) {
        return { ok: false, message: '移动端伴侣服务尚未初始化' };
      }
      return server.sendDesktopClipboardDrop();
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MOBILE_BRIDGE_SEND_FILES,
    async (_ev, rawInput: unknown): Promise<MobileDropBatchSendResult> => {
      const parsed = MobileDropSendFilesInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: parsed.error.issues[0]?.message ?? '文件列表参数无效',
        };
      }
      const server = container.mobileCompanionServer;
      if (!server) {
        return { ok: false, message: '移动端伴侣服务尚未初始化' };
      }
      return server.sendDesktopFilesDrop(parsed.data.filePaths);
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MOBILE_BRIDGE_PICK_AND_SEND_FILES,
    async (): Promise<MobileDropBatchSendResult> => {
      return container.pickAndSendMobileDropFiles();
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MOBILE_BRIDGE_DELETE_DROP,
    async (_ev, rawDropId: unknown): Promise<ActionResult> => {
      const parsed = DropIdInputSchema.safeParse(rawDropId);
      if (!parsed.success) {
        return { ok: false, message: '随手传记录 ID 无效' };
      }
      const server = container.mobileCompanionServer;
      if (!server) {
        return { ok: false, message: '移动端伴侣服务尚未初始化' };
      }
      return server.deleteDrop(parsed.data);
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MOBILE_BRIDGE_REVEAL_DROP_FILE,
    async (_ev, rawDropId: unknown): Promise<ActionResult> => {
      const parsed = DropIdInputSchema.safeParse(rawDropId);
      if (!parsed.success) {
        return { ok: false, message: '随手传记录 ID 无效' };
      }
      const server = container.mobileCompanionServer;
      if (!server) {
        return { ok: false, message: '移动端伴侣服务尚未初始化' };
      }
      const resolved = await server.resolveDropFileForReveal(parsed.data);
      if (!resolved.ok) {
        return { ok: false, message: resolved.message };
      }
      shell.showItemInFolder(resolved.filePath);
      return { ok: true };
    },
  );

  // Mac Power & System Control (Battery, Keep-Awake, Wake Display)
  handleTrustedIpc(
    IPC_CHANNELS.MOBILE_BRIDGE_GET_SYSTEM_STATUS,
    async (): Promise<MacSystemStatusResult> => {
      const powerControl = container.macPowerControl;
      if (!powerControl) {
        return { ok: false, message: '电源控制服务尚未初始化' };
      }
      return powerControl.getSystemStatus();
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MOBILE_BRIDGE_SET_KEEP_AWAKE,
    async (_ev, rawInput: unknown): Promise<MacSystemStatusResult> => {
      const parsed = MacKeepAwakeInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: parsed.error.issues[0]?.message ?? '防休眠参数无效',
        };
      }
      const powerControl = container.macPowerControl;
      if (!powerControl) {
        return { ok: false, message: '电源控制服务尚未初始化' };
      }
      return powerControl.setKeepAwake(parsed.data);
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MOBILE_BRIDGE_WAKE_DISPLAY,
    async (): Promise<ActionResult> => {
      const powerControl = container.macPowerControl;
      if (!powerControl) {
        return { ok: false, message: '电源控制服务尚未初始化' };
      }
      return powerControl.wakeDisplay();
    },
  );

  // Antigravity Remote (Desktop monitoring & permission approval)
  handleTrustedIpc(
    IPC_CHANNELS.AGY_GET_STATUS,
    async (): Promise<AgyStatus> => {
      const bridge = container.agyAcpBridge;
      if (!bridge) {
        return {
          available: false,
          version: null,
          activeCount: 0,
          waitingPermissionCount: 0,
          workspaces: [],
          availableModels: [],
          availableModes: [],
        };
      }
      return bridge.getStatus();
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.AGY_LIST_SESSIONS,
    async (): Promise<AgySessionSummary[]> => {
      const bridge = container.agyAcpBridge;
      if (!bridge) {
        return [];
      }
      return bridge.listDesktopMonitorSessions();
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.AGY_CANCEL_SESSION,
    async (_ev, rawSessionId: unknown): Promise<ActionResult> => {
      const parsed = AgySessionIdInputSchema.safeParse(rawSessionId);
      if (!parsed.success) {
        return { ok: false, message: 'AGY 会话 ID 无效' };
      }
      const bridge = container.agyAcpBridge;
      if (!bridge) {
        return { ok: false, message: 'AGY 远程操控服务尚未初始化' };
      }
      const res = await bridge.cancelSession(parsed.data);
      return res.ok ? { ok: true } : { ok: false, message: res.message };
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.AGY_RESPOND_PERMISSION,
    async (_ev, rawInput: unknown): Promise<ActionResult> => {
      const parsed = AgyRespondPermissionIpcInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: parsed.error.issues[0]?.message ?? 'AGY 权限审批参数无效',
        };
      }
      const bridge = container.agyAcpBridge;
      if (!bridge) {
        return { ok: false, message: 'AGY 远程操控服务尚未初始化' };
      }
      const res = await bridge.respondPermission(
        parsed.data.sessionId,
        parsed.data.permissionId,
        parsed.data.decision,
      );
      return res.ok ? { ok: true } : { ok: false, message: res.message };
    },
  );
}
