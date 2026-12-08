import { dialog, shell } from 'electron';
import { open, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { IPC_CHANNELS } from '../../shared/ipc-channels';
import {
  LOCAL_IM_MAX_ATTACHMENT_BYTES,
  LocalImActionInputSchema,
  LocalImConfigUpdateInputSchema,
  LocalImCreateChatInputSchema,
  LocalImCreateTopicInputSchema,
  LocalImFolderSchema,
  LocalImGetChannelFeedInputSchema,
  LocalImGetMessagesInputSchema,
  LocalImGetSessionInputSchema,
  LocalImIdSchema,
  LocalImMarkReadInputSchema,
  LocalImPatchChatInputSchema,
  LocalImPatchTopicInputSchema,
  LocalImProjectPathSchema,
  LocalImRunChannelActionInputSchema,
  LocalImSaveDraftInputSchema,
  LocalImSearchInputSchema,
  LocalImSendMessageInputSchema,
  LocalImUploadAttachmentInputSchema,
  type ActionResult,
  type LocalImActionResponseData,
  type LocalImAttachment,
  type LocalImAttachmentDataResult,
  type LocalImChannelActionResponseData,
  type LocalImChannelFeed,
  type LocalImCreateChatData,
  type LocalImCreateTopicData,
  type LocalImDeleteChatData,
  type LocalImFilePreviewResult,
  type LocalImGetMessagesData,
  type LocalImGetSessionData,
  type LocalImListChatsData,
  type LocalImListTopicsData,
  type LocalImMarkReadData,
  type LocalImPatchChatData,
  type LocalImPatchTopicData,
  type LocalImPickAttachmentsResult,
  type LocalImPickProjectDirResult,
  type LocalImResult,
  type LocalImSaveDraftData,
  type LocalImSearchData,
  type LocalImSendMessageData,
  type LocalImServiceActionResult,
  type LocalImServiceLogsResult,
  type LocalImServiceStatus,
  type LocalImStatus,
  type LocalImSyncResponse,
  type LocalImUploadAttachmentData,
} from '../../shared/types';
import type { MainServiceContainer } from '../bootstrap';
import { handleTrustedIpc } from './origin-guard';

const MAX_LOCAL_FILE_PREVIEW_BYTES = 256 * 1024;

const NonNegIntSchema = z.number().int().nonnegative();
const FilePathInputSchema = z
  .string()
  .trim()
  .min(1, '文件路径不能为空')
  .max(2048, '文件路径过长')
  .refine((v) => !/[\0\r\n]/.test(v), '文件路径包含非法控制字符');

const SENSITIVE_DIR_SEGMENTS = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  'keychains',
]);

const SENSITIVE_FILE_RE =
  /(?:^\.env(?:\..+)?$|^\.netrc$|^\.npmrc$|^\.pypirc$|id_rsa|id_ed25519|id_ecdsa|credentials|secret|token|private.*key|\.(?:pem|key|p12|pfx|keystore|jks)$)/i;

function isPathInsideRoot(candidate: string, root: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function isSensitiveLocalPath(homeReal: string, targetReal: string): boolean {
  const rel = relative(homeReal, targetReal);
  const segments = rel.split(sep).filter(Boolean);
  for (const seg of segments) {
    if (SENSITIVE_DIR_SEGMENTS.has(seg.toLowerCase())) {
      return true;
    }
  }
  const base = basename(targetReal);
  if (SENSITIVE_FILE_RE.test(base)) {
    return true;
  }
  return false;
}

function normalizeUserLocalFilePath(rawInput: string, homeReal: string): string | null {
  let candidate = rawInput.trim();
  // Strip optional `#L10-L20` or `:10:2` suffix from file chips
  const hashIdx = candidate.indexOf('#');
  if (hashIdx !== -1) {
    candidate = candidate.slice(0, hashIdx);
  }
  if (candidate.startsWith('file://')) {
    try {
      candidate = fileURLToPath(candidate);
    } catch {
      return null;
    }
  }
  // Strip trailing `:line` or `:line:col` suffix after `file://` decoding
  candidate = candidate.replace(/:\d+(?::\d+)?$/, '');
  if (candidate === '~') {
    return homeReal;
  }
  if (candidate.startsWith('~/')) {
    return join(homeReal, candidate.slice(2));
  }
  if (!isAbsolute(candidate)) {
    return null;
  }
  return resolve(candidate);
}

function guessLanguageFromExt(filePath: string): string {
  const ext = extname(filePath).toLowerCase().replace(/^\./, '');
  switch (ext) {
    case 'ts':
    case 'tsx':
      return 'typescript';
    case 'js':
    case 'jsx':
    case 'mjs':
    case 'cjs':
      return 'javascript';
    case 'md':
    case 'markdown':
      return 'markdown';
    case 'json':
    case 'jsonc':
      return 'json';
    case 'py':
      return 'python';
    case 'rs':
      return 'rust';
    case 'go':
      return 'go';
    case 'sh':
    case 'zsh':
    case 'bash':
      return 'bash';
    case 'yml':
    case 'yaml':
      return 'yaml';
    case 'sql':
      return 'sql';
    case 'css':
    case 'scss':
      return 'css';
    case 'html':
    case 'htm':
      return 'html';
    case 'dart':
      return 'dart';
    case 'swift':
      return 'swift';
    default:
      return 'text';
  }
}

function guessMimeFromExt(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  switch (ext) {
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.webp':
      return 'image/webp';
    case '.gif':
      return 'image/gif';
    case '.svg':
      return 'image/svg+xml';
    case '.pdf':
      return 'application/pdf';
    case '.md':
      return 'text/markdown';
    case '.txt':
    case '.log':
      return 'text/plain';
    case '.json':
      return 'application/json';
    case '.csv':
      return 'text/csv';
    case '.mp3':
      return 'audio/mpeg';
    case '.wav':
      return 'audio/wav';
    case '.mp4':
      return 'video/mp4';
    default:
      return 'application/octet-stream';
  }
}

function requireBridge(container: MainServiceContainer) {
  const bridge = container.localImBridge;
  if (!bridge) {
    return null;
  }
  return bridge;
}

export function registerLocalImIpc(container: MainServiceContainer): void {
  handleTrustedIpc(IPC_CHANNELS.IM_GET_STATUS, async (): Promise<LocalImStatus> => {
    const bridge = requireBridge(container);
    if (!bridge) {
      return {
        connected: false,
        enabled: false,
        url: 'http://127.0.0.1:3890',
        hasToken: false,
        latestPts: 0,
        unreadTotal: 0,
        activeRunsCount: 0,
        error: 'Agent IM 桥接服务尚未初始化',
      };
    }
    return bridge.refreshStatus();
  });

  handleTrustedIpc(IPC_CHANNELS.IM_RECONNECT, async (): Promise<LocalImStatus> => {
    const bridge = requireBridge(container);
    if (!bridge) {
      return {
        connected: false,
        enabled: false,
        url: 'http://127.0.0.1:3890',
        hasToken: false,
        latestPts: 0,
        unreadTotal: 0,
        activeRunsCount: 0,
        error: 'Agent IM 桥接服务尚未初始化',
      };
    }
    return bridge.reconnect();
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
      const bridge = requireBridge(container);
      if (!bridge) {
        return { ok: false, message: 'Agent IM 桥接服务尚未初始化', statusCode: 503 };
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

  handleTrustedIpc(
    IPC_CHANNELS.IM_START_SERVICE,
    async (): Promise<LocalImServiceActionResult> => {
      const launcher = container.localImLauncher;
      if (!launcher) {
        return { ok: false, message: 'Agent IM 启动管理器尚未初始化' };
      }
      return launcher.startService();
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.IM_STOP_SERVICE,
    async (): Promise<LocalImServiceActionResult> => {
      const launcher = container.localImLauncher;
      if (!launcher) {
        return { ok: false, message: 'Agent IM 启动管理器尚未初始化' };
      }
      return launcher.stopService();
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.IM_RESTART_SERVICE,
    async (): Promise<LocalImServiceActionResult> => {
      const launcher = container.localImLauncher;
      if (!launcher) {
        return { ok: false, message: 'Agent IM 启动管理器尚未初始化' };
      }
      return launcher.restartService();
    },
  );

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

  handleTrustedIpc(
    IPC_CHANNELS.IM_SYNC,
    async (_ev, rawSincePts: unknown): Promise<LocalImResult<LocalImSyncResponse>> => {
      const parsed = NonNegIntSchema.safeParse(rawSincePts);
      if (!parsed.success) {
        return { ok: false, message: 'sincePts 参数无效', statusCode: 400 };
      }
      const bridge = requireBridge(container);
      if (!bridge) {
        return { ok: false, message: 'Agent IM 桥接服务尚未初始化', statusCode: 503 };
      }
      return bridge.sync(parsed.data);
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.IM_LIST_CHATS,
    async (_ev, rawFolder?: unknown): Promise<LocalImResult<LocalImListChatsData>> => {
      const folder = rawFolder === undefined ? 'all' : rawFolder;
      const parsed = LocalImFolderSchema.safeParse(folder);
      if (!parsed.success) {
        return { ok: false, message: '分组参数无效', statusCode: 400 };
      }
      const bridge = requireBridge(container);
      if (!bridge) {
        return { ok: false, message: 'Agent IM 桥接服务尚未初始化', statusCode: 503 };
      }
      return bridge.listChats(parsed.data);
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.IM_CREATE_CHAT,
    async (_ev, rawInput: unknown): Promise<LocalImResult<LocalImCreateChatData>> => {
      const parsed = LocalImCreateChatInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: parsed.error.issues[0]?.message ?? '创建会话参数无效',
          statusCode: 400,
        };
      }
      const bridge = requireBridge(container);
      if (!bridge) {
        return { ok: false, message: 'Agent IM 桥接服务尚未初始化', statusCode: 503 };
      }
      return bridge.createChat(parsed.data);
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.IM_PATCH_CHAT,
    async (_ev, rawInput: unknown): Promise<LocalImResult<LocalImPatchChatData>> => {
      const parsed = LocalImPatchChatInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: parsed.error.issues[0]?.message ?? '更新会话参数无效',
          statusCode: 400,
        };
      }
      const bridge = requireBridge(container);
      if (!bridge) {
        return { ok: false, message: 'Agent IM 桥接服务尚未初始化', statusCode: 503 };
      }
      return bridge.patchChat(parsed.data);
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.IM_DELETE_CHAT,
    async (_ev, rawChatId: unknown): Promise<LocalImResult<LocalImDeleteChatData>> => {
      const parsed = LocalImIdSchema.safeParse(rawChatId);
      if (!parsed.success) {
        return { ok: false, message: '会话 ID 无效', statusCode: 400 };
      }
      const bridge = requireBridge(container);
      if (!bridge) {
        return { ok: false, message: 'Agent IM 桥接服务尚未初始化', statusCode: 503 };
      }
      return bridge.deleteChat(parsed.data);
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.IM_LIST_TOPICS,
    async (_ev, rawChatId: unknown): Promise<LocalImResult<LocalImListTopicsData>> => {
      const parsed = LocalImIdSchema.safeParse(rawChatId);
      if (!parsed.success) {
        return { ok: false, message: '会话 ID 无效', statusCode: 400 };
      }
      const bridge = requireBridge(container);
      if (!bridge) {
        return { ok: false, message: 'Agent IM 桥接服务尚未初始化', statusCode: 503 };
      }
      return bridge.listTopics(parsed.data);
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.IM_CREATE_TOPIC,
    async (_ev, rawInput: unknown): Promise<LocalImResult<LocalImCreateTopicData>> => {
      const parsed = LocalImCreateTopicInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: parsed.error.issues[0]?.message ?? '创建专题参数无效',
          statusCode: 400,
        };
      }
      const bridge = requireBridge(container);
      if (!bridge) {
        return { ok: false, message: 'Agent IM 桥接服务尚未初始化', statusCode: 503 };
      }
      return bridge.createTopic(parsed.data);
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.IM_PATCH_TOPIC,
    async (_ev, rawInput: unknown): Promise<LocalImResult<LocalImPatchTopicData>> => {
      const parsed = LocalImPatchTopicInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: parsed.error.issues[0]?.message ?? '更新专题参数无效',
          statusCode: 400,
        };
      }
      const bridge = requireBridge(container);
      if (!bridge) {
        return { ok: false, message: 'Agent IM 桥接服务尚未初始化', statusCode: 503 };
      }
      return bridge.patchTopic(parsed.data);
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.IM_GET_SESSION,
    async (_ev, rawInput: unknown): Promise<LocalImResult<LocalImGetSessionData>> => {
      const parsed = LocalImGetSessionInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: parsed.error.issues[0]?.message ?? '会话状态参数无效',
          statusCode: 400,
        };
      }
      const bridge = requireBridge(container);
      if (!bridge) {
        return { ok: false, message: 'Agent IM 桥接服务尚未初始化', statusCode: 503 };
      }
      return bridge.getSession(parsed.data);
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.IM_GET_MESSAGES,
    async (_ev, rawInput: unknown): Promise<LocalImResult<LocalImGetMessagesData>> => {
      const parsed = LocalImGetMessagesInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: parsed.error.issues[0]?.message ?? '获取消息参数无效',
          statusCode: 400,
        };
      }
      const bridge = requireBridge(container);
      if (!bridge) {
        return { ok: false, message: 'Agent IM 桥接服务尚未初始化', statusCode: 503 };
      }
      return bridge.getMessages(parsed.data);
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.IM_SEND_MESSAGE,
    async (_ev, rawInput: unknown): Promise<LocalImResult<LocalImSendMessageData>> => {
      const parsed = LocalImSendMessageInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: parsed.error.issues[0]?.message ?? '发送消息参数无效',
          statusCode: 400,
        };
      }
      const bridge = requireBridge(container);
      if (!bridge) {
        return { ok: false, message: 'Agent IM 桥接服务尚未初始化', statusCode: 503 };
      }
      return bridge.sendMessage(parsed.data);
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.IM_SEND_ACTION,
    async (_ev, rawInput: unknown): Promise<LocalImResult<LocalImActionResponseData>> => {
      const parsed = LocalImActionInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: parsed.error.issues[0]?.message ?? '操作参数无效',
          statusCode: 400,
        };
      }
      const bridge = requireBridge(container);
      if (!bridge) {
        return { ok: false, message: 'Agent IM 桥接服务尚未初始化', statusCode: 503 };
      }
      return bridge.sendAction(parsed.data);
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.IM_MARK_READ,
    async (_ev, rawInput: unknown): Promise<LocalImResult<LocalImMarkReadData>> => {
      const parsed = LocalImMarkReadInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: parsed.error.issues[0]?.message ?? '已读参数无效',
          statusCode: 400,
        };
      }
      const bridge = requireBridge(container);
      if (!bridge) {
        return { ok: false, message: 'Agent IM 桥接服务尚未初始化', statusCode: 503 };
      }
      return bridge.markRead(parsed.data);
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.IM_SAVE_DRAFT,
    async (_ev, rawInput: unknown): Promise<LocalImResult<LocalImSaveDraftData>> => {
      const parsed = LocalImSaveDraftInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: parsed.error.issues[0]?.message ?? '草稿参数无效',
          statusCode: 400,
        };
      }
      const bridge = requireBridge(container);
      if (!bridge) {
        return { ok: false, message: 'Agent IM 桥接服务尚未初始化', statusCode: 503 };
      }
      return bridge.saveDraft(parsed.data);
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.IM_UPLOAD_ATTACHMENT,
    async (_ev, rawInput: unknown): Promise<LocalImResult<LocalImUploadAttachmentData>> => {
      const parsed = LocalImUploadAttachmentInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: parsed.error.issues[0]?.message ?? '上传附件参数无效',
          statusCode: 400,
        };
      }
      const bridge = requireBridge(container);
      if (!bridge) {
        return { ok: false, message: 'Agent IM 桥接服务尚未初始化', statusCode: 503 };
      }
      return bridge.uploadAttachment(parsed.data);
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.IM_PICK_AND_UPLOAD_ATTACHMENTS,
    async (): Promise<LocalImPickAttachmentsResult> => {
      const bridge = requireBridge(container);
      if (!bridge) {
        return { canceled: false, attachments: [], errors: ['Agent IM 桥接服务尚未初始化'] };
      }
      const dialogOptions: Electron.OpenDialogOptions = {
        title: '选择要附加的文件或图片',
        buttonLabel: '添加附件',
        properties: ['openFile', 'multiSelections'],
      };
      const mainWindow = container.windowTray.getMainWindow();
      const picked = mainWindow
        ? await dialog.showOpenDialog(mainWindow, dialogOptions)
        : await dialog.showOpenDialog(dialogOptions);

      if (picked.canceled || picked.filePaths.length === 0) {
        return { canceled: true };
      }

      const attachments: LocalImAttachment[] = [];
      const errors: string[] = [];

      for (const filePath of picked.filePaths.slice(0, 10)) {
        try {
          const info = await stat(filePath);
          if (!info.isFile()) {
            errors.push(`${basename(filePath)}: 非常规文件`);
            continue;
          }
          if (info.size === 0) {
            errors.push(`${basename(filePath)}: 文件为空`);
            continue;
          }
          if (info.size > LOCAL_IM_MAX_ATTACHMENT_BYTES) {
            errors.push(`${basename(filePath)}: 超过 16 MiB 大小限制`);
            continue;
          }
          const fh = await open(filePath, 'r');
          let buf: Buffer;
          try {
            buf = await fh.readFile();
          } finally {
            await fh.close();
          }
          const uploaded = await bridge.uploadAttachmentBuffer({
            name: basename(filePath),
            mimeType: guessMimeFromExt(filePath),
            buffer: buf,
          });
          if (uploaded.ok) {
            attachments.push(uploaded.attachment);
          } else {
            errors.push(`${basename(filePath)}: ${uploaded.message}`);
          }
        } catch {
          errors.push(`${basename(filePath)}: 读取文件失败`);
        }
      }

      return {
        canceled: false,
        attachments,
        ...(errors.length > 0 ? { errors } : {}),
      };
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.IM_GET_ATTACHMENT_DATA,
    async (_ev, rawAttachmentId: unknown): Promise<LocalImAttachmentDataResult> => {
      const parsed = LocalImIdSchema.safeParse(rawAttachmentId);
      if (!parsed.success) {
        return { ok: false, message: '附件 ID 无效', statusCode: 400 };
      }
      const bridge = requireBridge(container);
      if (!bridge) {
        return { ok: false, message: 'Agent IM 桥接服务尚未初始化', statusCode: 503 };
      }
      const downloaded = await bridge.downloadAttachment(parsed.data);
      if (!downloaded.ok) {
        return downloaded;
      }
      const dataUrl = `data:${downloaded.mimeType};base64,${downloaded.bytes.toString('base64')}`;
      return {
        ok: true,
        dataUrl,
        mimeType: downloaded.mimeType,
        name: downloaded.name,
        sizeBytes: downloaded.sizeBytes,
      };
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.IM_SEARCH,
    async (_ev, rawInput: unknown): Promise<LocalImResult<LocalImSearchData>> => {
      const parsed = LocalImSearchInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: parsed.error.issues[0]?.message ?? '搜索参数无效',
          statusCode: 400,
        };
      }
      const bridge = requireBridge(container);
      if (!bridge) {
        return { ok: false, message: 'Agent IM 桥接服务尚未初始化', statusCode: 503 };
      }
      return bridge.search(parsed.data);
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.IM_GET_CHANNEL_FEED,
    async (
      _ev,
      rawInput: unknown,
    ): Promise<LocalImResult<{ readonly feed: LocalImChannelFeed }>> => {
      const parsed = LocalImGetChannelFeedInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: parsed.error.issues[0]?.message ?? '频道参数无效',
          statusCode: 400,
        };
      }
      const bridge = requireBridge(container);
      if (!bridge) {
        return { ok: false, message: 'Agent IM 桥接服务尚未初始化', statusCode: 503 };
      }
      return bridge.getChannelFeed(parsed.data);
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.IM_RUN_CHANNEL_ACTION,
    async (
      _ev,
      rawInput: unknown,
    ): Promise<LocalImResult<LocalImChannelActionResponseData>> => {
      const parsed = LocalImRunChannelActionInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: parsed.error.issues[0]?.message ?? '频道操作参数无效',
          statusCode: 400,
        };
      }
      const bridge = requireBridge(container);
      if (!bridge) {
        return { ok: false, message: 'Agent IM 桥接服务尚未初始化', statusCode: 503 };
      }
      return bridge.runChannelAction(parsed.data);
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.IM_READ_LOCAL_FILE_PREVIEW,
    async (_ev, rawFilePath: unknown): Promise<LocalImFilePreviewResult> => {
      const parsed = FilePathInputSchema.safeParse(rawFilePath);
      if (!parsed.success) {
        return { ok: false, message: parsed.error.issues[0]?.message ?? '文件路径无效' };
      }
      let homeReal: string;
      try {
        homeReal = await realpath(homedir());
      } catch {
        return { ok: false, message: '无法访问用户主目录' };
      }
      const normalized = normalizeUserLocalFilePath(parsed.data, homeReal);
      if (!normalized || !isPathInsideRoot(normalized, homeReal)) {
        return { ok: false, message: '仅允许预览主目录 (~) 内的本地文件' };
      }
      let targetReal: string;
      try {
        targetReal = await realpath(normalized);
      } catch {
        return { ok: false, message: '文件不存在或无法访问' };
      }
      if (!isPathInsideRoot(targetReal, homeReal)) {
        return { ok: false, message: '目标路径超出主目录 (~) 范围' };
      }
      if (isSensitiveLocalPath(homeReal, targetReal)) {
        return { ok: false, message: '出于安全策略，不支持预览密钥、环境变量或敏感凭证文件' };
      }
      let info;
      try {
        info = await stat(targetReal);
      } catch {
        return { ok: false, message: '无法读取文件信息' };
      }
      if (!info.isFile()) {
        return { ok: false, message: '目标不是常规文件' };
      }

      const toRead = Math.min(info.size, MAX_LOCAL_FILE_PREVIEW_BYTES);
      const buffer = Buffer.alloc(toRead);
      let bytesRead = 0;
      try {
        const fh = await open(targetReal, 'r');
        try {
          if (toRead > 0) {
            const readRes = await fh.read(buffer, 0, toRead, 0);
            bytesRead = readRes.bytesRead;
          }
        } finally {
          await fh.close();
        }
      } catch {
        return { ok: false, message: '无法读取本地文件内容（权限不足或文件已变更）' };
      }
      const slice = buffer.subarray(0, bytesRead);
      if (slice.includes(0)) {
        return { ok: false, message: '二进制文件不支持文本预览，可在 Finder 中查看' };
      }

      return {
        ok: true,
        path: targetReal,
        name: basename(targetReal),
        language: guessLanguageFromExt(targetReal),
        content: slice.toString('utf8'),
        truncated: info.size > MAX_LOCAL_FILE_PREVIEW_BYTES,
        sizeBytes: info.size,
      };
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.IM_REVEAL_LOCAL_FILE,
    async (_ev, rawFilePath: unknown): Promise<ActionResult> => {
      const parsed = FilePathInputSchema.safeParse(rawFilePath);
      if (!parsed.success) {
        return { ok: false, message: parsed.error.issues[0]?.message ?? '文件路径无效' };
      }
      let homeReal: string;
      try {
        homeReal = await realpath(homedir());
      } catch {
        return { ok: false, message: '无法访问用户主目录' };
      }
      const normalized = normalizeUserLocalFilePath(parsed.data, homeReal);
      if (!normalized || !isPathInsideRoot(normalized, homeReal)) {
        return { ok: false, message: '仅允许定位主目录 (~) 内的本地文件' };
      }
      let targetReal: string;
      try {
        targetReal = await realpath(normalized);
      } catch {
        return { ok: false, message: '文件不存在或已被移除' };
      }
      if (!isPathInsideRoot(targetReal, homeReal)) {
        return { ok: false, message: '目标路径超出主目录 (~) 范围' };
      }
      let info;
      try {
        info = await stat(targetReal);
      } catch {
        return { ok: false, message: '无法读取文件状态' };
      }
      if (!info.isFile() && !info.isDirectory()) {
        return { ok: false, message: '目标不是常规文件或目录' };
      }
      shell.showItemInFolder(targetReal);
      return { ok: true };
    },
  );
}
