import { dialog, shell } from 'electron';
import { open, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { IPC_CHANNELS } from '../../shared/ipc-channels';
import {
  LOCAL_IM_MAX_ATTACHMENT_BYTES,
  type ActionResult,
  type LocalImAttachment,
  type LocalImFilePreviewResult,
  type LocalImPickAttachmentsResult,
} from '../../shared/types';
import type { MainServiceContainer } from '../bootstrap';
import { handleTrustedIpc } from './origin-guard';

const MAX_LOCAL_FILE_PREVIEW_BYTES = 256 * 1024;
const MAX_PICKED_ATTACHMENTS = 10;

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

const EXT_TO_LANGUAGE: Readonly<Record<string, string>> = {
  ts: 'typescript',
  tsx: 'typescript',
  js: 'javascript',
  jsx: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  md: 'markdown',
  markdown: 'markdown',
  json: 'json',
  jsonc: 'json',
  py: 'python',
  rs: 'rust',
  go: 'go',
  sh: 'bash',
  zsh: 'bash',
  bash: 'bash',
  yml: 'yaml',
  yaml: 'yaml',
  sql: 'sql',
  css: 'css',
  scss: 'css',
  html: 'html',
  htm: 'html',
  dart: 'dart',
  swift: 'swift',
};

const EXT_TO_MIME: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
  '.md': 'text/markdown',
  '.txt': 'text/plain',
  '.log': 'text/plain',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.mp4': 'video/mp4',
};

export function isPathInsideRoot(candidate: string, root: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function isSensitiveLocalPath(homeReal: string, targetReal: string): boolean {
  const rel = relative(homeReal, targetReal);
  const segments = rel.split(sep).filter(Boolean);
  for (const seg of segments) {
    if (SENSITIVE_DIR_SEGMENTS.has(seg.toLowerCase())) {
      return true;
    }
  }
  return SENSITIVE_FILE_RE.test(basename(targetReal));
}

export function normalizeUserLocalFilePath(rawInput: string, homeReal: string): string | null {
  let candidate = rawInput.trim();
  // Strip optional `#L10-L20` suffix from file chips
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

export function guessLanguageFromExt(filePath: string): string {
  const ext = extname(filePath).toLowerCase().replace(/^\./, '');
  return EXT_TO_LANGUAGE[ext] ?? 'text';
}

export function guessMimeFromExt(filePath: string): string {
  const ext = extname(filePath).toLowerCase();
  return EXT_TO_MIME[ext] ?? 'application/octet-stream';
}

async function resolveHomeContainedPath(
  rawFilePath: unknown,
  outsideHomeMessage: string,
  missingMessage: string,
): Promise<
  | { readonly ok: true; readonly homeReal: string; readonly targetReal: string }
  | { readonly ok: false; readonly message: string }
> {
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
    return { ok: false, message: outsideHomeMessage };
  }
  let targetReal: string;
  try {
    targetReal = await realpath(normalized);
  } catch {
    return { ok: false, message: missingMessage };
  }
  if (!isPathInsideRoot(targetReal, homeReal)) {
    return { ok: false, message: '目标路径超出主目录 (~) 范围' };
  }
  return { ok: true, homeReal, targetReal };
}

export function registerLocalImFileIpc(container: MainServiceContainer): void {
  handleTrustedIpc(
    IPC_CHANNELS.IM_PICK_AND_UPLOAD_ATTACHMENTS,
    async (): Promise<LocalImPickAttachmentsResult> => {
      const bridge = container.localImBridge;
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

      for (const filePath of picked.filePaths.slice(0, MAX_PICKED_ATTACHMENTS)) {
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
    IPC_CHANNELS.IM_READ_LOCAL_FILE_PREVIEW,
    async (_ev, rawFilePath: unknown): Promise<LocalImFilePreviewResult> => {
      const resolved = await resolveHomeContainedPath(
        rawFilePath,
        '仅允许预览主目录 (~) 内的本地文件',
        '文件不存在或无法访问',
      );
      if (!resolved.ok) {
        return resolved;
      }
      if (isSensitiveLocalPath(resolved.homeReal, resolved.targetReal)) {
        return { ok: false, message: '出于安全策略，不支持预览密钥、环境变量或敏感凭证文件' };
      }
      let info;
      try {
        info = await stat(resolved.targetReal);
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
        const fh = await open(resolved.targetReal, 'r');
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
        path: resolved.targetReal,
        name: basename(resolved.targetReal),
        language: guessLanguageFromExt(resolved.targetReal),
        content: slice.toString('utf8'),
        truncated: info.size > MAX_LOCAL_FILE_PREVIEW_BYTES,
        sizeBytes: info.size,
      };
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.IM_REVEAL_LOCAL_FILE,
    async (_ev, rawFilePath: unknown): Promise<ActionResult> => {
      const resolved = await resolveHomeContainedPath(
        rawFilePath,
        '仅允许定位主目录 (~) 内的本地文件',
        '文件不存在或已被移除',
      );
      if (!resolved.ok) {
        return resolved;
      }
      let info;
      try {
        info = await stat(resolved.targetReal);
      } catch {
        return { ok: false, message: '无法读取文件状态' };
      }
      if (!info.isFile() && !info.isDirectory()) {
        return { ok: false, message: '目标不是常规文件或目录' };
      }
      shell.showItemInFolder(resolved.targetReal);
      return { ok: true };
    },
  );
}
