import { dialog } from 'electron';
import { z } from 'zod';
import { IPC_CHANNELS } from '../../shared/ipc-channels';
import {
  DEFAULT_LOCAL_IM_URL,
  LocalImConfigUpdateInputSchema,
  LocalImProjectPathSchema,
  type LocalImActionInput,
  type LocalImAttachmentDataResult,
  type LocalImCreateChatInput,
  type LocalImCreateTopicInput,
  type LocalImFolder,
  type LocalImGetChannelFeedInput,
  type LocalImGetMessagesInput,
  type LocalImGetSessionInput,
  type LocalImMarkAllReadInput,
  type LocalImMarkReadInput,
  type LocalImPatchChatInput,
  type LocalImPatchTopicInput,
  type LocalImPickProjectDirResult,
  type LocalImResult,
  type LocalImRunChannelActionInput,
  type LocalImSaveDraftInput,
  type LocalImSearchInput,
  type LocalImSendMessageInput,
  type LocalImServiceActionResult,
  type LocalImServiceLogsResult,
  type LocalImServiceStatus,
  type LocalImSlackHandoffInput,
  type LocalImStatus,
  type LocalImUploadAttachmentInput,
} from '../../shared/types';
import type { MainServiceContainer } from '../bootstrap';
import type { LocalImBridgeService } from '../services/local-im-bridge';
import type { LocalImLauncherService } from '../services/local-im-launcher';
import { registerLocalImFileIpc } from './local-im-files';
import { handleTrustedIpc } from './origin-guard';

const NonNegIntSchema = z.number().int().nonnegative();

const BRIDGE_UNAVAILABLE_RESULT = {
  ok: false,
  message: 'Agent IM 桥接服务尚未初始化',
  statusCode: 503,
} as const;

function buildUninitializedBridgeStatus(): LocalImStatus {
  return {
    connected: false,
    enabled: false,
    url: DEFAULT_LOCAL_IM_URL,
    hasToken: false,
    latestPts: 0,
    unreadTotal: 0,
    activeRunsCount: 0,
    error: 'Agent IM 桥接服务尚未初始化',
  };
}

function registerBridgeIpc<T>(
  container: MainServiceContainer,
  channel: string,
  invoke: (bridge: LocalImBridgeService, rawInput: unknown) => Promise<LocalImResult<T>>,
): void {
  handleTrustedIpc(channel, async (_ev, rawInput: unknown): Promise<LocalImResult<T>> => {
    const bridge = container.localImBridge;
    if (!bridge) {
      return BRIDGE_UNAVAILABLE_RESULT;
    }
    return invoke(bridge, rawInput);
  });
}

function registerLauncherActionIpc(
  container: MainServiceContainer,
  channel: string,
  invoke: (launcher: LocalImLauncherService) => Promise<LocalImServiceActionResult>,
): void {
  handleTrustedIpc(channel, async (): Promise<LocalImServiceActionResult> => {
    const launcher = container.localImLauncher;
    if (!launcher) {
      return { ok: false, message: 'Agent IM 启动管理器尚未初始化' };
    }
    return invoke(launcher);
  });
}

export function registerLocalImIpc(container: MainServiceContainer): void {
  // -------------------------------------------------------------------------
  // Bridge Lifecycle & Config
  // -------------------------------------------------------------------------

  handleTrustedIpc(IPC_CHANNELS.IM_GET_STATUS, async (): Promise<LocalImStatus> => {
    const bridge = container.localImBridge;
    return bridge ? bridge.refreshStatus() : buildUninitializedBridgeStatus();
  });

  handleTrustedIpc(IPC_CHANNELS.IM_RECONNECT, async (): Promise<LocalImStatus> => {
    const bridge = container.localImBridge;
    return bridge ? bridge.reconnect() : buildUninitializedBridgeStatus();
  });

  handleTrustedIpc(
    IPC_CHANNELS.IM_UPDATE_CONFIG,
    async (
      _ev,
      rawInput: unknown,
    ): Promise<LocalImResult<{ readonly status: LocalImStatus }>> => {
      const parsed = LocalImConfigUpdateInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: parsed.error.issues[0]?.message ?? 'Agent IM 配置参数无效',
          statusCode: 400,
        };
      }
      const bridge = container.localImBridge;
      if (!bridge) {
        return BRIDGE_UNAVAILABLE_RESULT;
      }

      const { enabled, url, token } = parsed.data;
      try {
        if (enabled !== undefined || url !== undefined) {
          await container.preferencesStore.setLocalImSettings({
            ...(enabled !== undefined ? { enabled } : {}),
            ...(url !== undefined ? { url } : {}),
          });
        }
        if (token !== undefined) {
          await container.preferencesStore.setLocalImToken(token);
        }
      } catch (err: unknown) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : '保存 Agent IM 配置失败',
          statusCode: 400,
        };
      }

      return bridge.applyConfig({
        ...(enabled !== undefined ? { enabled } : {}),
        ...(url !== undefined ? { url } : {}),
        reloadToken: token !== undefined,
      });
    },
  );

  // -------------------------------------------------------------------------
  // Local Daemon Launcher Controls
  // -------------------------------------------------------------------------

  handleTrustedIpc(
    IPC_CHANNELS.IM_GET_SERVICE_STATUS,
    async (): Promise<LocalImServiceStatus> => {
      const launcher = container.localImLauncher;
      if (!launcher) {
        return {
          projectPath: '',
          projectValid: false,
          projectError: 'Agent IM 启动管理器尚未初始化',
          state: 'idle',
          managedByDesk: false,
          externalRunning: false,
          pid: null,
          startedAt: null,
          nodePath: null,
          hasDistBuild: false,
          logPath: null,
          lastError: null,
        };
      }
      return launcher.getStatus();
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.IM_PICK_PROJECT_DIR,
    async (): Promise<LocalImPickProjectDirResult> => {
      const launcher = container.localImLauncher;
      if (!launcher) {
        return { canceled: true };
      }
      const dialogOptions: Electron.OpenDialogOptions = {
        title: '选择 local-im-agent 项目根目录',
        buttonLabel: '选择项目目录',
        properties: ['openDirectory'],
        ...(launcher.getProjectPath() ? { defaultPath: launcher.getProjectPath() } : {}),
      };
      const mainWindow = container.windowTray.getMainWindow();
      const picked = mainWindow
        ? await dialog.showOpenDialog(mainWindow, dialogOptions)
        : await dialog.showOpenDialog(dialogOptions);
      if (picked.canceled || picked.filePaths.length === 0) {
        return { canceled: true };
      }
      const chosenDir = picked.filePaths[0]?.trim() ?? '';
      await container.preferencesStore.setLocalImSettings({ projectPath: chosenDir });
      const service = await launcher.setProjectPath(chosenDir);
      return { canceled: false, service };
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.IM_SET_PROJECT_DIR,
    async (_ev, rawPath: unknown): Promise<LocalImServiceActionResult> => {
      const parsed = LocalImProjectPathSchema.safeParse(rawPath);
      if (!parsed.success) {
        return {
          ok: false,
          message: parsed.error.issues[0]?.message ?? '项目路径无效',
        };
      }
      const launcher = container.localImLauncher;
      if (!launcher) {
        return { ok: false, message: 'Agent IM 启动管理器尚未初始化' };
      }
      const cleaned = parsed.data.trim();
      try {
        await container.preferencesStore.setLocalImSettings({ projectPath: cleaned });
      } catch (err: unknown) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : '保存项目路径失败',
        };
      }
      const service = await launcher.setProjectPath(cleaned);
      return {
        ok: true,
        service,
        message:
          cleaned.length === 0
            ? '已清除本地项目路径'
            : service.projectValid
              ? '项目目录校验通过并已保存'
              : (service.projectError ?? '路径已保存，但目录校验未通过'),
      };
    },
  );

  registerLauncherActionIpc(container, IPC_CHANNELS.IM_START_SERVICE, (l) => l.startService());
  registerLauncherActionIpc(container, IPC_CHANNELS.IM_STOP_SERVICE, (l) => l.stopService());
  registerLauncherActionIpc(container, IPC_CHANNELS.IM_RESTART_SERVICE, (l) => l.restartService());

  handleTrustedIpc(
    IPC_CHANNELS.IM_GET_SERVICE_LOGS,
    async (_ev, rawMaxLines?: unknown): Promise<LocalImServiceLogsResult> => {
      const launcher = container.localImLauncher;
      if (!launcher) {
        return { ok: false, message: 'Agent IM 启动管理器尚未初始化' };
      }
      const maxLines =
        typeof rawMaxLines === 'number' && Number.isInteger(rawMaxLines) && rawMaxLines > 0
          ? Math.min(300, rawMaxLines)
          : 80;
      return launcher.getLogs(maxLines);
    },
  );

  // -------------------------------------------------------------------------
  // Table-Driven Bridge Endpoints (single-pass Zod validation inside bridge)
  // -------------------------------------------------------------------------

  registerBridgeIpc(container, IPC_CHANNELS.IM_SYNC, async (bridge, rawSincePts) => {
    const parsed = NonNegIntSchema.safeParse(rawSincePts);
    if (!parsed.success) {
      return { ok: false, message: 'sincePts 参数无效', statusCode: 400 };
    }
    return bridge.sync(parsed.data);
  });

  registerBridgeIpc(container, IPC_CHANNELS.IM_LIST_CHATS, (bridge, rawFolder) =>
    bridge.listChats((rawFolder === undefined ? 'all' : rawFolder) as LocalImFolder),
  );
  registerBridgeIpc(container, IPC_CHANNELS.IM_CREATE_CHAT, (bridge, raw) =>
    bridge.createChat(raw as LocalImCreateChatInput),
  );
  registerBridgeIpc(container, IPC_CHANNELS.IM_PATCH_CHAT, (bridge, raw) =>
    bridge.patchChat(raw as LocalImPatchChatInput),
  );
  registerBridgeIpc(container, IPC_CHANNELS.IM_DELETE_CHAT, (bridge, raw) =>
    bridge.deleteChat(raw as string),
  );
  registerBridgeIpc(container, IPC_CHANNELS.IM_LIST_TOPICS, (bridge, raw) =>
    bridge.listTopics(raw as string),
  );
  registerBridgeIpc(container, IPC_CHANNELS.IM_CREATE_TOPIC, (bridge, raw) =>
    bridge.createTopic(raw as LocalImCreateTopicInput),
  );
  registerBridgeIpc(container, IPC_CHANNELS.IM_PATCH_TOPIC, (bridge, raw) =>
    bridge.patchTopic(raw as LocalImPatchTopicInput),
  );
  registerBridgeIpc(container, IPC_CHANNELS.IM_GET_SESSION, (bridge, raw) =>
    bridge.getSession(raw as LocalImGetSessionInput),
  );
  registerBridgeIpc(container, IPC_CHANNELS.IM_GET_MESSAGES, (bridge, raw) =>
    bridge.getMessages(raw as LocalImGetMessagesInput),
  );
  registerBridgeIpc(container, IPC_CHANNELS.IM_SEND_MESSAGE, (bridge, raw) =>
    bridge.sendMessage(raw as LocalImSendMessageInput),
  );
  registerBridgeIpc(container, IPC_CHANNELS.IM_SEND_ACTION, (bridge, raw) =>
    bridge.sendAction(raw as LocalImActionInput),
  );
  registerBridgeIpc(container, IPC_CHANNELS.IM_MARK_READ, (bridge, raw) =>
    bridge.markRead(raw as LocalImMarkReadInput),
  );
  registerBridgeIpc(container, IPC_CHANNELS.IM_MARK_ALL_READ, (bridge, raw) =>
    bridge.markAllRead((raw === undefined ? {} : raw) as LocalImMarkAllReadInput),
  );
  registerBridgeIpc(container, IPC_CHANNELS.IM_SAVE_DRAFT, (bridge, raw) =>
    bridge.saveDraft(raw as LocalImSaveDraftInput),
  );
  registerBridgeIpc(container, IPC_CHANNELS.IM_UPLOAD_ATTACHMENT, (bridge, raw) =>
    bridge.uploadAttachment(raw as LocalImUploadAttachmentInput),
  );
  registerBridgeIpc(container, IPC_CHANNELS.IM_SEARCH, (bridge, raw) =>
    bridge.search(raw as LocalImSearchInput),
  );
  registerBridgeIpc(container, IPC_CHANNELS.IM_GET_CHANNEL_FEED, (bridge, raw) =>
    bridge.getChannelFeed(raw as LocalImGetChannelFeedInput),
  );
  registerBridgeIpc(container, IPC_CHANNELS.IM_RUN_CHANNEL_ACTION, (bridge, raw) =>
    bridge.runChannelAction(raw as LocalImRunChannelActionInput),
  );
  registerBridgeIpc(container, IPC_CHANNELS.LOCAL_IM_SLACK_HANDOFF, (bridge, raw) =>
    bridge.handoffSlackTodo(raw as LocalImSlackHandoffInput),
  );
  registerBridgeIpc(container, IPC_CHANNELS.LOCAL_IM_SLACK_MANAGED_CHANNELS, (bridge) =>
    bridge.getManagedSlackChannels(),
  );

  handleTrustedIpc(
    IPC_CHANNELS.IM_GET_ATTACHMENT_DATA,
    async (_ev, rawAttachmentId: unknown): Promise<LocalImAttachmentDataResult> => {
      const bridge = container.localImBridge;
      if (!bridge) {
        return BRIDGE_UNAVAILABLE_RESULT;
      }
      const downloaded = await bridge.downloadAttachment(rawAttachmentId as string);
      if (!downloaded.ok) {
        return downloaded;
      }
      return {
        ok: true,
        dataUrl: `data:${downloaded.mimeType};base64,${downloaded.bytes.toString('base64')}`,
        mimeType: downloaded.mimeType,
        name: downloaded.name,
        sizeBytes: downloaded.sizeBytes,
      };
    },
  );

  // -------------------------------------------------------------------------
  // Local File Preview, Reveal & Picker Attachments
  // -------------------------------------------------------------------------

  registerLocalImFileIpc(container);
}
