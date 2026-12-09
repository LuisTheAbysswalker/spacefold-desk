import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, readFileSync } from 'node:fs';
import { chmod, mkdir, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, join, sep } from 'node:path';
import { z } from 'zod';
import {
  MobileDropItemSchema,
  type MobileDropDirection,
  type MobileDropItem,
  type MobileDropKind,
} from '../../shared/types';
import { validateExternalUrl } from './net-validation';

export const MAX_DROP_ITEMS = 50;
export const MAX_DROP_FILE_BYTES = 100 * 1024 * 1024; // 100 MB
export const MAX_DROP_TEXT_BYTES = 256 * 1024; // 256 KB

const INDEX_FILENAME = 'index.json';
const STAGING_FILES_SUBDIR = 'files';
const SAFE_DROP_ID_RE = /^[A-Za-z0-9_-]{4,80}$/;

const StoredDropIndexSchema = z.object({
  version: z.literal(1),
  items: z.array(MobileDropItemSchema),
});

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.log': 'text/plain; charset=utf-8',
  '.zip': 'application/zip',
  '.gz': 'application/gzip',
  '.tar': 'application/x-tar',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.apk': 'application/vnd.android.package-archive',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

const EXT_BY_MIME: Readonly<Record<string, string>> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'image/heic': '.heic',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'application/json': '.json',
  'application/zip': '.zip',
  'video/mp4': '.mp4',
};

function isEnoent(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    Reflect.get(error, 'code') === 'ENOENT'
  );
}

function normalizeMime(rawMime: string | undefined): string | undefined {
  if (!rawMime) return undefined;
  const base = rawMime.split(';')[0]?.trim().toLowerCase() ?? '';
  if (!base || !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(base)) {
    return undefined;
  }
  return base;
}

export function detectDropMime(fileName: string, rawContentType?: string): string {
  const normalizedHeader = normalizeMime(rawContentType);
  if (normalizedHeader && normalizedHeader !== 'application/octet-stream') {
    return normalizedHeader;
  }
  const ext = extname(fileName).toLowerCase();
  const byExt = MIME_BY_EXT[ext];
  if (byExt) {
    return byExt.split(';')[0] ?? byExt;
  }
  return normalizedHeader ?? 'application/octet-stream';
}

export function isImageMime(mime: string): boolean {
  return mime.toLowerCase().startsWith('image/');
}

export function isLikelyHttpUrl(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0 || /\s/.test(trimmed)) {
    return false;
  }
  if (!/^https?:\/\//i.test(trimmed)) {
    return false;
  }
  return validateExternalUrl(trimmed).ok;
}

/**
 * Sanitizes an untrusted filename to prevent path traversal, control characters,
 * hidden dotfile names, or excessive path lengths while preserving readable Unicode names.
 */
export function sanitizeDropFileName(
  rawName: string | undefined,
  fallbackMime?: string,
  nowMs: number = Date.now(),
): string {
  let decoded = (rawName ?? '').trim();
  if (decoded.length > 0) {
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      // Keep original string if not valid percent-encoding
    }
  }

  // Strip any directory components (both POSIX and Windows separators)
  const normalizedSep = decoded.replace(/\\/g, '/');
  let leaf = basename(normalizedSep);

  // Remove control characters, NUL, path/header unsafe characters
  leaf = leaf
    .replace(/[\0-\x1f\x7f]/g, '')
    .replace(/[/:*?"<>|]/g, '_')
    .replace(/\.\.+/g, '.')
    .replace(/^\.+/, '')
    .trim();

  if (leaf.length === 0 || leaf === '.' || leaf === '..') {
    const normalized = normalizeMime(fallbackMime);
    const fallbackExt = (normalized ? EXT_BY_MIME[normalized] : undefined) ?? '.bin';
    return `drop-${nowMs}${fallbackExt}`;
  }

  // Enforce bounded length while keeping extension intact
  const maxLen = 120;
  if (leaf.length > maxLen) {
    const ext = extname(leaf).slice(0, 16);
    const stem = leaf.slice(0, Math.max(1, maxLen - ext.length));
    leaf = `${stem}${ext}`;
  }

  // Add extension if missing and MIME gives a clear hint
  if (!extname(leaf)) {
    const normalized = normalizeMime(fallbackMime);
    const hintExt = normalized ? EXT_BY_MIME[normalized] : undefined;
    if (hintExt) {
      leaf = `${leaf}${hintExt}`;
    }
  }

  return leaf;
}

/**
 * Builds an RFC 5987 Content-Disposition header value immune to header injection.
 */
export function buildContentDisposition(fileName: string): string {
  const safeName = sanitizeDropFileName(fileName);
  const asciiFallback = safeName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\;]/g, '_') || 'download';
  const encoded = encodeURIComponent(safeName).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

export function defaultMobileDownloadsDir(): string {
  return join(homedir(), 'Downloads', 'Spacefold');
}

export function defaultMobileDropStorageDir(userDataPath: string): string {
  return join(userDataPath, 'mobile-drops');
}

function summarizeTextTitle(text: string, kind: 'text' | 'url'): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  if (kind === 'url') {
    try {
      const parsed = new URL(compact);
      const pathPart = parsed.pathname === '/' ? '' : parsed.pathname;
      const summary = `${parsed.host}${pathPart}`;
      return summary.length > 80 ? `${summary.slice(0, 77)}...` : summary;
    } catch {
      // Fallback below
    }
  }
  if (compact.length <= 64) {
    return compact || '文本内容';
  }
  return `${compact.slice(0, 61)}...`;
}

export type DropFileOperationResult =
  | { readonly ok: true; readonly item: MobileDropItem }
  | { readonly ok: false; readonly status: number; readonly error: string; readonly message: string };

export type DropDownloadResolveResult =
  | {
      readonly ok: true;
      readonly item: MobileDropItem;
      readonly filePath: string;
      readonly size: number;
      readonly mime: string;
      readonly fileName: string;
    }
  | { readonly ok: false; readonly status: number; readonly error: string; readonly message: string };

export type DropRevealResolveResult =
  | { readonly ok: true; readonly filePath: string }
  | { readonly ok: false; readonly message: string };

export interface MobileDropStoreOptions {
  readonly storageDir: string;
  readonly downloadsDir?: string;
  readonly maxItems?: number;
  readonly maxFileBytes?: number;
  readonly now?: () => number;
}

class DropPayloadTooLargeError extends Error {
  constructor(maxBytes: number) {
    const mb = Math.round(maxBytes / (1024 * 1024));
    super(`文件大小超过 ${mb} MB 上限`);
    this.name = 'DropPayloadTooLargeError';
  }
}

class DropEmptyFileError extends Error {
  constructor() {
    super('文件内容为空');
    this.name = 'DropEmptyFileError';
  }
}

/**
 * Manages bidirectional PC <-> Mobile Drop history and file storage.
 * - Staging dir (`<storageDir>/files`) holds Mac-to-mobile staged files and `<storageDir>/index.json`.
 * - Downloads dir (`~/Downloads/Spacefold`) holds mobile-to-Mac inbound files.
 * - Enforces 100 MB streaming caps, SHA-256 checksums, realpath containment guards,
 *   atomic JSON persistence, and automatic 50-item eviction of old staged files.
 */
export class MobileDropStore {
  private readonly storageDir: string;
  private readonly stagingFilesDir: string;
  private readonly indexFilePath: string;
  private readonly downloadsDir: string;
  private readonly maxItems: number;
  private readonly maxFileBytes: number;
  private readonly now: () => number;

  private items: MobileDropItem[] = [];
  private mutationQueue: Promise<void> = Promise.resolve();

  constructor(options: MobileDropStoreOptions) {
    this.storageDir = options.storageDir;
    this.stagingFilesDir = join(options.storageDir, STAGING_FILES_SUBDIR);
    this.indexFilePath = join(options.storageDir, INDEX_FILENAME);
    this.downloadsDir = options.downloadsDir ?? defaultMobileDownloadsDir();
    this.maxItems = options.maxItems ?? MAX_DROP_ITEMS;
    this.maxFileBytes = options.maxFileBytes ?? MAX_DROP_FILE_BYTES;
    this.now = options.now ?? (() => Date.now());

    this.loadIndexSync();
  }

  get stagedDir(): string {
    return this.stagingFilesDir;
  }

  get inboundDownloadsDir(): string {
    return this.downloadsDir;
  }

  async drainWrites(): Promise<void> {
    await this.mutationQueue.catch(() => undefined);
  }

  listItems(): MobileDropItem[] {
    return this.items.map((item) => ({ ...item }));
  }

  getItem(id: string): MobileDropItem | null {
    if (!SAFE_DROP_ID_RE.test(id)) {
      return null;
    }
    const found = this.items.find((item) => item.id === id);
    return found ? { ...found } : null;
  }

  async createTextDrop(params: {
    readonly direction: MobileDropDirection;
    readonly text: string;
    readonly kind?: 'text' | 'url';
    readonly title?: string;
  }): Promise<DropFileOperationResult> {
    const trimmed = params.text.trim();
    if (trimmed.length === 0) {
      return {
        ok: false,
        status: 400,
        error: 'empty_text',
        message: '发送内容不能为空',
      };
    }
    const byteLength = Buffer.byteLength(trimmed, 'utf8');
    if (byteLength > MAX_DROP_TEXT_BYTES) {
      return {
        ok: false,
        status: 413,
        error: 'payload_too_large',
        message: '文本内容超过 256 KB 上限',
      };
    }

    const kind: 'text' | 'url' =
      params.kind === 'url' || (params.kind === undefined && isLikelyHttpUrl(trimmed))
        ? 'url'
        : 'text';

    if (kind === 'url' && !validateExternalUrl(trimmed).ok) {
      return {
        ok: false,
        status: 400,
        error: 'invalid_url',
        message: '链接格式无效或包含不允许的协议',
      };
    }

    const item: MobileDropItem = {
      id: randomUUID(),
      direction: params.direction,
      kind,
      title: params.title?.trim() || summarizeTextTitle(trimmed, kind),
      text: trimmed,
      size: byteLength,
      createdAt: this.now(),
    };

    await this.enqueueMutation(async () => {
      await this.insertAndPruneLocked(item);
    });

    return { ok: true, item };
  }

  /**
   * Streams an incoming mobile file directly to `downloadsDir` (`~/Downloads/Spacefold/`),
   * enforces `maxFileBytes` (default 100 MB), computes SHA-256, deduplicates filename collisions,
   * and verifies `realpath` containment inside `downloadsDir`.
   */
  async saveInboundMobileFileStream(
    readable: AsyncIterable<Buffer | Uint8Array | string>,
    options: {
      readonly rawFileName?: string;
      readonly contentType?: string;
      readonly declaredLength?: number;
    },
  ): Promise<DropFileOperationResult> {
    if (
      options.declaredLength !== undefined &&
      Number.isFinite(options.declaredLength) &&
      options.declaredLength > this.maxFileBytes
    ) {
      return {
        ok: false,
        status: 413,
        error: 'payload_too_large',
        message: `文件大小超过 ${Math.round(this.maxFileBytes / (1024 * 1024))} MB 上限`,
      };
    }

    await mkdir(this.downloadsDir, { recursive: true });
    let realDownloadsDir: string;
    try {
      realDownloadsDir = await realpath(this.downloadsDir);
    } catch {
      return {
        ok: false,
        status: 500,
        error: 'downloads_dir_unavailable',
        message: '无法访问本地下载目录',
      };
    }

    const nowMs = this.now();
    const safeBaseName = sanitizeDropFileName(options.rawFileName, options.contentType, nowMs);
    const mime = detectDropMime(safeBaseName, options.contentType);
    const tmpPath = join(
      realDownloadsDir,
      `.spacefold-tmp-${process.pid}-${randomBytes(8).toString('hex')}`,
    );

    let size = 0;
    let sha256 = '';
    try {
      const result = await this.writeStreamWithLimit(readable, tmpPath, this.maxFileBytes);
      size = result.size;
      sha256 = result.sha256;
    } catch (err: unknown) {
      await unlink(tmpPath).catch(() => undefined);
      if (err instanceof DropPayloadTooLargeError) {
        return {
          ok: false,
          status: 413,
          error: 'payload_too_large',
          message: err.message,
        };
      }
      if (err instanceof DropEmptyFileError) {
        return {
          ok: false,
          status: 400,
          error: 'empty_file',
          message: err.message,
        };
      }
      return {
        ok: false,
        status: 500,
        error: 'file_write_failed',
        message: err instanceof Error ? `保存文件失败: ${err.message}` : '保存文件失败',
      };
    }

    let createdItem: MobileDropItem | null = null;
    let renamedTargetPath: string | null = null;
    try {
      await this.enqueueMutation(async () => {
        const { targetPath, finalName } = await this.allocateUniquePath(
          realDownloadsDir,
          safeBaseName,
        );
        await rename(tmpPath, targetPath);
        renamedTargetPath = targetPath;
        const realTargetPath = await realpath(targetPath);
        renamedTargetPath = realTargetPath;
        if (!this.isStrictlyInsideDir(realTargetPath, realDownloadsDir)) {
          await unlink(realTargetPath).catch(() => undefined);
          renamedTargetPath = null;
          throw new Error('目标路径越界');
        }

        const kind: MobileDropKind = isImageMime(mime) ? 'image' : 'file';
        const item: MobileDropItem = {
          id: randomUUID(),
          direction: 'mobile_to_mac',
          kind,
          title: finalName,
          fileName: finalName,
          mime,
          size,
          sha256,
          savedPath: realTargetPath,
          createdAt: this.now(),
        };
        await this.insertAndPruneLocked(item);
        createdItem = item;
      });
    } catch (err: unknown) {
      await unlink(tmpPath).catch(() => undefined);
      if (renamedTargetPath) {
        await unlink(renamedTargetPath).catch(() => undefined);
      }
      return {
        ok: false,
        status: 500,
        error: 'file_commit_failed',
        message: err instanceof Error ? `落盘文件失败: ${err.message}` : '落盘文件失败',
      };
    }

    if (!createdItem) {
      return {
        ok: false,
        status: 500,
        error: 'file_commit_failed',
        message: '保存文件失败',
      };
    }
    return { ok: true, item: createdItem };
  }

  /**
   * Stages a local Mac file into `<storageDir>/files/` for download by paired mobile devices.
   */
  async stageLocalFileForMobile(sourceFilePath: string): Promise<DropFileOperationResult> {
    const trimmedPath = sourceFilePath.trim();
    if (trimmedPath.length === 0 || /[\0\r\n]/.test(trimmedPath)) {
      return {
        ok: false,
        status: 400,
        error: 'invalid_path',
        message: '文件路径无效',
      };
    }

    let realSourcePath: string;
    let sourceStat;
    try {
      realSourcePath = await realpath(trimmedPath);
      sourceStat = await stat(realSourcePath);
    } catch {
      return {
        ok: false,
        status: 404,
        error: 'file_not_found',
        message: '文件不存在或无法读取',
      };
    }

    if (!sourceStat.isFile()) {
      return {
        ok: false,
        status: 400,
        error: 'not_a_file',
        message: '仅支持发送单个常规文件（不支持文件夹）',
      };
    }
    if (sourceStat.size === 0) {
      return {
        ok: false,
        status: 400,
        error: 'empty_file',
        message: '不支持发送空文件',
      };
    }
    if (sourceStat.size > this.maxFileBytes) {
      return {
        ok: false,
        status: 413,
        error: 'payload_too_large',
        message: `文件大小超过 ${Math.round(this.maxFileBytes / (1024 * 1024))} MB 上限`,
      };
    }

    const nowMs = this.now();
    const safeFileName = sanitizeDropFileName(basename(realSourcePath), undefined, nowMs);
    const mime = detectDropMime(safeFileName);
    const id = randomUUID();

    await mkdir(this.stagingFilesDir, { recursive: true });
    const realStagingDir = await realpath(this.stagingFilesDir);
    const tmpPath = join(
      realStagingDir,
      `.spacefold-tmp-${process.pid}-${randomBytes(8).toString('hex')}`,
    );
    const stagedTargetPath = join(realStagingDir, `${id}-${safeFileName}`);

    let size = 0;
    let sha256 = '';
    try {
      const readStream = createReadStream(realSourcePath);
      const written = await this.writeStreamWithLimit(readStream, tmpPath, this.maxFileBytes);
      size = written.size;
      sha256 = written.sha256;
      await chmod(tmpPath, 0o600);
      await rename(tmpPath, stagedTargetPath);
      const realStagedPath = await realpath(stagedTargetPath);
      if (!this.isStrictlyInsideDir(realStagedPath, realStagingDir)) {
        await unlink(realStagedPath).catch(() => undefined);
        return {
          ok: false,
          status: 403,
          error: 'path_outside_root',
          message: '拒绝写入受限目录之外',
        };
      }

      const kind: MobileDropKind = isImageMime(mime) ? 'image' : 'file';
      const item: MobileDropItem = {
        id,
        direction: 'mac_to_mobile',
        kind,
        title: safeFileName,
        fileName: safeFileName,
        mime,
        size,
        sha256,
        savedPath: realStagedPath,
        createdAt: this.now(),
      };

      await this.enqueueMutation(async () => {
        await this.insertAndPruneLocked(item);
      });
      return { ok: true, item };
    } catch (err: unknown) {
      await unlink(tmpPath).catch(() => undefined);
      await unlink(stagedTargetPath).catch(() => undefined);
      if (err instanceof DropPayloadTooLargeError) {
        return {
          ok: false,
          status: 413,
          error: 'payload_too_large',
          message: err.message,
        };
      }
      return {
        ok: false,
        status: 500,
        error: 'stage_failed',
        message: err instanceof Error ? `暂存文件失败: ${err.message}` : '暂存文件失败',
      };
    }
  }

  /**
   * Stages an in-memory image buffer (e.g. PNG from Electron clipboard) for mobile download.
   */
  async stageBufferForMobile(params: {
    readonly buffer: Buffer;
    readonly fileName: string;
    readonly mime: string;
    readonly title?: string;
  }): Promise<DropFileOperationResult> {
    if (params.buffer.length === 0) {
      return {
        ok: false,
        status: 400,
        error: 'empty_file',
        message: '文件内容为空',
      };
    }
    if (params.buffer.length > this.maxFileBytes) {
      return {
        ok: false,
        status: 413,
        error: 'payload_too_large',
        message: `文件大小超过 ${Math.round(this.maxFileBytes / (1024 * 1024))} MB 上限`,
      };
    }

    const nowMs = this.now();
    const safeFileName = sanitizeDropFileName(params.fileName, params.mime, nowMs);
    const mime = detectDropMime(safeFileName, params.mime);
    const id = randomUUID();
    const sha256 = createHash('sha256').update(params.buffer).digest('hex');

    await mkdir(this.stagingFilesDir, { recursive: true });
    const realStagingDir = await realpath(this.stagingFilesDir);
    const tmpPath = join(
      realStagingDir,
      `.spacefold-tmp-${process.pid}-${randomBytes(8).toString('hex')}`,
    );
    const stagedTargetPath = join(realStagingDir, `${id}-${safeFileName}`);

    try {
      await writeFile(tmpPath, params.buffer, { mode: 0o600 });
      await chmod(tmpPath, 0o600);
      await rename(tmpPath, stagedTargetPath);
      const realStagedPath = await realpath(stagedTargetPath);
      if (!this.isStrictlyInsideDir(realStagedPath, realStagingDir)) {
        await unlink(realStagedPath).catch(() => undefined);
        return {
          ok: false,
          status: 403,
          error: 'path_outside_root',
          message: '拒绝写入受限目录之外',
        };
      }

      const kind: MobileDropKind = isImageMime(mime) ? 'image' : 'file';
      const item: MobileDropItem = {
        id,
        direction: 'mac_to_mobile',
        kind,
        title: params.title?.trim() || safeFileName,
        fileName: safeFileName,
        mime,
        size: params.buffer.length,
        sha256,
        savedPath: realStagedPath,
        createdAt: this.now(),
      };

      await this.enqueueMutation(async () => {
        await this.insertAndPruneLocked(item);
      });
      return { ok: true, item };
    } catch (err: unknown) {
      await unlink(tmpPath).catch(() => undefined);
      await unlink(stagedTargetPath).catch(() => undefined);
      return {
        ok: false,
        status: 500,
        error: 'stage_failed',
        message: err instanceof Error ? `暂存文件失败: ${err.message}` : '暂存文件失败',
      };
    }
  }

  /**
   * Resolves a drop's backing file for HTTP streaming download with strict `realpath`
   * containment verification (mirrors `mobile-update-store.ts`).
   */
  async resolveFileForDownload(id: string): Promise<DropDownloadResolveResult> {
    if (!SAFE_DROP_ID_RE.test(id)) {
      return {
        ok: false,
        status: 400,
        error: 'invalid_id',
        message: '无效的记录 ID',
      };
    }
    const item = this.items.find((candidate) => candidate.id === id);
    if (!item) {
      return {
        ok: false,
        status: 404,
        error: 'not_found',
        message: '随手传记录不存在',
      };
    }
    if (!item.savedPath) {
      return {
        ok: false,
        status: 404,
        error: 'no_file',
        message: '该记录不含可下载文件',
      };
    }

    const validated = await this.verifyManagedFilePath(item.savedPath);
    if (!validated.ok) {
      return validated;
    }

    const fileName = item.fileName ?? basename(validated.realPath);
    const mime = item.mime ?? detectDropMime(fileName);
    return {
      ok: true,
      item: { ...item },
      filePath: validated.realPath,
      size: validated.size,
      mime,
      fileName,
    };
  }

  /**
   * Resolves a drop's backing file for Finder reveal (`shell.showItemInFolder`),
   * ensuring the path strictly resolves inside managed staging or downloads roots.
   */
  async resolveFileForReveal(id: string): Promise<DropRevealResolveResult> {
    const resolved = await this.resolveFileForDownload(id);
    if (!resolved.ok) {
      return { ok: false, message: resolved.message };
    }
    return { ok: true, filePath: resolved.filePath };
  }

  /**
   * Deletes a drop record and removes its local staged file (inside `<storageDir>/files/`)
   * if present. Never deletes files outside the managed staging directory.
   */
  async deleteDrop(id: string): Promise<{ readonly deleted: boolean }> {
    if (!SAFE_DROP_ID_RE.test(id)) {
      return { deleted: false };
    }
    let deleted = false;
    await this.enqueueMutation(async () => {
      const idx = this.items.findIndex((item) => item.id === id);
      if (idx === -1) {
        return;
      }
      const previousItems = [...this.items];
      const [removed] = this.items.splice(idx, 1);
      try {
        await this.persistIndexLocked();
      } catch (err) {
        this.items = previousItems;
        throw err;
      }
      deleted = true;
      if (removed?.savedPath) {
        await this.unlinkIfStagedFile(removed.savedPath);
      }
    });
    return { deleted };
  }

  private async insertAndPruneLocked(item: MobileDropItem): Promise<void> {
    const previousItems = [...this.items];
    this.items.unshift(item);
    const evicted: MobileDropItem[] = [];
    while (this.items.length > this.maxItems) {
      const oldest = this.items.pop();
      if (oldest) {
        evicted.push(oldest);
      }
    }
    try {
      await this.persistIndexLocked();
    } catch (err) {
      this.items = previousItems;
      throw err;
    }
    for (const oldItem of evicted) {
      if (oldItem.savedPath) {
        await this.unlinkIfStagedFile(oldItem.savedPath);
      }
    }
  }

  private async unlinkIfStagedFile(candidatePath: string): Promise<void> {
    try {
      const realStagingDir = await realpath(this.stagingFilesDir);
      const realTarget = await realpath(candidatePath);
      if (!this.isStrictlyInsideDir(realTarget, realStagingDir)) {
        return;
      }
      await unlink(realTarget);
    } catch {
      // Ignore already-deleted or inaccessible staged files
    }
  }

  private async verifyManagedFilePath(
    candidatePath: string,
  ): Promise<
    | { readonly ok: true; readonly realPath: string; readonly size: number }
    | { readonly ok: false; readonly status: number; readonly error: string; readonly message: string }
  > {
    const allowedRoots: string[] = [];
    for (const root of [this.stagingFilesDir, this.downloadsDir]) {
      try {
        allowedRoots.push(await realpath(root));
      } catch {
        // Directory may not exist yet
      }
    }
    if (allowedRoots.length === 0) {
      return {
        ok: false,
        status: 404,
        error: 'file_missing',
        message: '本地文件目录不存在',
      };
    }

    let realFilePath: string;
    try {
      realFilePath = await realpath(candidatePath);
    } catch (err: unknown) {
      if (isEnoent(err)) {
        return {
          ok: false,
          status: 404,
          error: 'file_missing',
          message: '本地文件已被移动或删除',
        };
      }
      return {
        ok: false,
        status: 500,
        error: 'file_resolve_failed',
        message: '解析文件路径失败',
      };
    }

    const insideAllowed = allowedRoots.some((root) => this.isStrictlyInsideDir(realFilePath, root));
    if (!insideAllowed) {
      return {
        ok: false,
        status: 403,
        error: 'path_outside_root',
        message: '拒绝访问受限目录之外的文件',
      };
    }

    let fileStat;
    try {
      fileStat = await stat(realFilePath);
    } catch {
      return {
        ok: false,
        status: 404,
        error: 'file_missing',
        message: '文件不可读取',
      };
    }

    if (!fileStat.isFile()) {
      return {
        ok: false,
        status: 403,
        error: 'not_a_file',
        message: '目标路径不是常规文件',
      };
    }

    return { ok: true, realPath: realFilePath, size: fileStat.size };
  }

  private isStrictlyInsideDir(realTarget: string, realRoot: string): boolean {
    const prefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
    return realTarget.startsWith(prefix);
  }

  private async allocateUniquePath(
    realDir: string,
    fileName: string,
  ): Promise<{ readonly targetPath: string; readonly finalName: string }> {
    const ext = extname(fileName);
    const stem = ext.length > 0 ? fileName.slice(0, -ext.length) : fileName;

    for (let attempt = 0; attempt < 1000; attempt += 1) {
      const candidateName = attempt === 0 ? fileName : `${stem} (${attempt})${ext}`;
      const candidatePath = join(realDir, candidateName);
      try {
        await stat(candidatePath);
        // Exists; try next suffix
      } catch (err: unknown) {
        if (isEnoent(err)) {
          return { targetPath: candidatePath, finalName: candidateName };
        }
        throw err;
      }
    }

    const fallbackName = `${stem}-${randomBytes(4).toString('hex')}${ext}`;
    return {
      targetPath: join(realDir, fallbackName),
      finalName: fallbackName,
    };
  }

  private async writeStreamWithLimit(
    readable: AsyncIterable<Buffer | Uint8Array | string>,
    destPath: string,
    maxBytes: number,
  ): Promise<{ readonly size: number; readonly sha256: string }> {
    const hash = createHash('sha256');
    const writeStream = createWriteStream(destPath, { mode: 0o600 });
    let totalBytes = 0;
    let streamError: Error | null = null;
    let pendingReject: ((err: Error) => void) | null = null;

    // Permanent error listener attached immediately after creation so async ENOSPC/EACCES
    // errors never escape as uncaught exceptions and crash the Electron main process.
    const onStreamError = (err: Error): void => {
      if (!streamError) {
        streamError = err;
      }
      if (pendingReject) {
        const reject = pendingReject;
        pendingReject = null;
        reject(err);
      }
    };
    writeStream.on('error', onStreamError);

    const closeWriteStream = (): Promise<void> =>
      new Promise((resolve, reject) => {
        if (streamError) {
          reject(streamError);
          return;
        }
        if (writeStream.destroyed || writeStream.writableFinished) {
          resolve();
          return;
        }
        let settled = false;
        const finishOk = (): void => {
          if (settled) return;
          settled = true;
          pendingReject = null;
          writeStream.off('close', onCloseUnexpected);
          if (streamError) {
            reject(streamError);
          } else {
            resolve();
          }
        };
        const finishErr = (err: Error): void => {
          if (settled) return;
          settled = true;
          pendingReject = null;
          writeStream.off('close', onCloseUnexpected);
          reject(err);
        };
        const onCloseUnexpected = (): void => {
          finishErr(streamError ?? new Error('文件写入流意外关闭'));
        };
        pendingReject = finishErr;
        writeStream.once('close', onCloseUnexpected);
        writeStream.end(() => {
          finishOk();
        });
      });

    const writeChunk = (buf: Buffer): Promise<void> =>
      new Promise((resolve, reject) => {
        if (streamError) {
          reject(streamError);
          return;
        }
        if (writeStream.destroyed || !writeStream.writable || writeStream.writableEnded) {
          reject(streamError ?? new Error('文件写入流不可写'));
          return;
        }
        if (writeStream.write(buf)) {
          if (streamError) {
            reject(streamError);
          } else {
            resolve();
          }
          return;
        }
        let settled = false;
        const cleanup = (): void => {
          writeStream.off('drain', onDrain);
          writeStream.off('close', onCloseUnexpected);
          if (pendingReject === onErr) {
            pendingReject = null;
          }
        };
        const onDrain = (): void => {
          if (settled) return;
          settled = true;
          cleanup();
          if (streamError) {
            reject(streamError);
          } else {
            resolve();
          }
        };
        const onErr = (err: Error): void => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        };
        const onCloseUnexpected = (): void => {
          onErr(streamError ?? new Error('文件写入流意外关闭'));
        };
        pendingReject = onErr;
        writeStream.once('drain', onDrain);
        writeStream.once('close', onCloseUnexpected);
      });

    try {
      for await (const rawChunk of readable) {
        if (streamError) {
          throw streamError;
        }
        const buf = Buffer.isBuffer(rawChunk)
          ? rawChunk
          : typeof rawChunk === 'string'
            ? Buffer.from(rawChunk, 'utf8')
            : Buffer.from(rawChunk);
        totalBytes += buf.length;
        if (totalBytes > maxBytes) {
          throw new DropPayloadTooLargeError(maxBytes);
        }
        if (buf.length > 0) {
          hash.update(buf);
          await writeChunk(buf);
        }
      }

      if (streamError) {
        throw streamError;
      }
      if (totalBytes === 0) {
        throw new DropEmptyFileError();
      }

      await closeWriteStream();
      return {
        size: totalBytes,
        sha256: hash.digest('hex'),
      };
    } catch (err) {
      pendingReject = null;
      writeStream.destroy();
      throw err;
    }
  }

  private loadIndexSync(): void {
    try {
      const raw = readFileSync(this.indexFilePath, 'utf8');
      const parsedJson: unknown = JSON.parse(raw);
      const parsed = StoredDropIndexSchema.safeParse(parsedJson);
      if (!parsed.success) {
        this.items = [];
        return;
      }
      this.items = parsed.data.items
        .sort((a, b) => b.createdAt - a.createdAt)
        .slice(0, this.maxItems);
    } catch {
      this.items = [];
    }
  }

  private async persistIndexLocked(): Promise<void> {
    await mkdir(dirname(this.indexFilePath), { recursive: true });
    const tmpPath = `${this.indexFilePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
    const payload = `${JSON.stringify({ version: 1, items: this.items }, null, 2)}\n`;
    try {
      await writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
      await chmod(tmpPath, 0o600);
      await rename(tmpPath, this.indexFilePath);
    } catch (err) {
      await unlink(tmpPath).catch(() => undefined);
      throw err;
    }
  }

  private enqueueMutation(task: () => Promise<void>): Promise<void> {
    const run = this.mutationQueue.then(task, task);
    this.mutationQueue = run.catch(() => undefined);
    return run;
  }
}
