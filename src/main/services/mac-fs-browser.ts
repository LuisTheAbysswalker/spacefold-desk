import { existsSync } from 'node:fs';
import { access, open, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import { z } from 'zod';
import type {
  MacFsDirectoryEntry,
  MacFsDirectoryListing,
  MacFsFilePreview,
  MacFsQuickRoot,
} from '../../shared/types';
import {
  isBrainArtifactPath,
  isPathInsideRoot,
  isSensitiveLocalPath,
} from './safe-file-preview';

const MAX_BROWSED_DIRECTORY_ENTRIES = 200;
const MAX_PREVIEW_BYTES = 512 * 1024;
const QUICK_ROOT_SUBDIRS = ['Github', 'Work', 'Projects', 'Desktop', 'Documents'] as const;
const HOME_SKIP_DIRS = new Set(['Library', 'Applications']);
const HOME_NO_GIT_PROBE_DIRS = new Set([
  'Desktop',
  'Documents',
  'Downloads',
  'Pictures',
  'Movies',
  'Music',
  'Library',
  'Applications',
  'Public',
]);

const ArtifactMetadataSidecarSchema = z.object({
  summary: z.string().optional(),
});

function inferPreviewLanguage(fileName: string): string {
  const ext = extname(fileName).toLowerCase();
  switch (ext) {
    case '.md':
    case '.markdown':
    case '.mdx':
      return 'markdown';
    case '.ts':
    case '.tsx':
    case '.mts':
    case '.cts':
      return 'typescript';
    case '.js':
    case '.jsx':
    case '.mjs':
    case '.cjs':
      return 'javascript';
    case '.dart':
      return 'dart';
    case '.kt':
    case '.kts':
      return 'kotlin';
    case '.java':
      return 'java';
    case '.py':
      return 'python';
    case '.json':
    case '.jsonc':
      return 'json';
    case '.yml':
    case '.yaml':
      return 'yaml';
    case '.css':
    case '.scss':
      return 'css';
    case '.html':
    case '.htm':
    case '.xml':
      return 'html';
    case '.sh':
    case '.bash':
    case '.zsh':
      return 'bash';
    case '.sql':
      return 'sql';
    case '.rs':
      return 'rust';
    case '.go':
      return 'go';
    default:
      return 'text';
  }
}

export interface MacFsBrowserServiceOptions {
  readonly homeDir?: string;
  readonly userDataDir?: string;
  readonly fileExists?: (filePath: string) => boolean;
}

export type MacFsResult<T> =
  | ({ readonly ok: true } & T)
  | {
      readonly ok: false;
      readonly status: number;
      readonly error: string;
      readonly message: string;
    };

export interface MacFsBrowserLike {
  listDirectories(
    rawPath?: string,
  ): Promise<MacFsResult<{ readonly listing: MacFsDirectoryListing }>>;
  readFilePreview(
    rawPath: string,
    options?: { readonly startLine?: number; readonly endLine?: number },
  ): Promise<MacFsResult<{ readonly file: MacFsFilePreview }>>;
}

/**
 * Read-only, home-contained macOS filesystem browser & safe text file preview service
 * for Mobile Agent IM (exposed over MobileCompanionServer).
 */
export class MacFsBrowserService implements MacFsBrowserLike {
  private readonly homeDir: string;
  private readonly userDataDir?: string;
  private readonly fileExists: (filePath: string) => boolean;
  private readonly hasCustomFileExists: boolean;

  constructor(options: MacFsBrowserServiceOptions = {}) {
    this.homeDir = options.homeDir ?? homedir();
    this.userDataDir = options.userDataDir;
    this.hasCustomFileExists = options.fileExists !== undefined;
    this.fileExists = options.fileExists ?? existsSync;
  }

  private async pathExistsAsync(candidatePath: string): Promise<boolean> {
    if (this.hasCustomFileExists) {
      return this.fileExists(candidatePath);
    }
    try {
      await access(candidatePath);
      return true;
    } catch {
      return false;
    }
  }

  async listDirectories(
    rawPath?: string,
  ): Promise<MacFsResult<{ readonly listing: MacFsDirectoryListing }>> {
    let homeReal: string;
    try {
      homeReal = await realpath(this.homeDir);
    } catch {
      return {
        ok: false,
        status: 500,
        error: 'home_unavailable',
        message: '无法访问 Mac 主目录',
      };
    }

    const trimmed = (rawPath ?? '').trim();
    if (/[\0\r\n]/.test(trimmed)) {
      return {
        ok: false,
        status: 400,
        error: 'invalid_path',
        message: '目录路径包含非法控制字符',
      };
    }

    let expanded: string;
    if (trimmed.length === 0 || trimmed === '~') {
      expanded = homeReal;
    } else if (trimmed.startsWith('~/')) {
      expanded = join(homeReal, trimmed.slice(2));
    } else {
      expanded = trimmed;
    }

    if (!isAbsolute(expanded)) {
      return {
        ok: false,
        status: 400,
        error: 'invalid_path',
        message: '目录路径必须为绝对路径或以 ~ 开头',
      };
    }

    // Pre-check lexical containment before probing disk to avoid existence oracles outside home
    const lexicalTarget = resolve(expanded);
    const lexicalHome = resolve(this.homeDir);
    if (!isPathInsideRoot(lexicalTarget, homeReal) && !isPathInsideRoot(lexicalTarget, lexicalHome)) {
      return {
        ok: false,
        status: 403,
        error: 'path_outside_home',
        message: '仅允许浏览 Mac 主目录 (~) 内的文件夹',
      };
    }

    let targetReal: string;
    try {
      targetReal = await realpath(expanded);
    } catch {
      return {
        ok: false,
        status: 404,
        error: 'not_found',
        message: '指定的文件夹不存在或无法访问',
      };
    }

    // Re-check canonical containment after symlink resolution (fail closed on symlink escape)
    if (!isPathInsideRoot(targetReal, homeReal)) {
      return {
        ok: false,
        status: 403,
        error: 'path_outside_home',
        message: '目标路径超出 Mac 主目录 (~) 范围',
      };
    }

    let targetStat;
    try {
      targetStat = await stat(targetReal);
    } catch {
      return {
        ok: false,
        status: 404,
        error: 'not_found',
        message: '无法读取目录信息',
      };
    }

    if (!targetStat.isDirectory()) {
      return {
        ok: false,
        status: 400,
        error: 'not_a_directory',
        message: '指定路径不是文件夹',
      };
    }

    const parentCandidate = targetReal === homeReal ? null : dirname(targetReal);
    const parentPath =
      parentCandidate !== null && isPathInsideRoot(parentCandidate, homeReal)
        ? parentCandidate
        : null;

    const quickRoots: MacFsQuickRoot[] = [
      { path: homeReal, name: '~', source: 'home' },
    ];
    for (const rootName of QUICK_ROOT_SUBDIRS) {
      const candidate = join(homeReal, rootName);
      try {
        const resolvedRoot = await realpath(candidate);
        if (!isPathInsideRoot(resolvedRoot, homeReal)) continue;
        if ((await stat(resolvedRoot)).isDirectory()) {
          quickRoots.push({ path: resolvedRoot, name: rootName, source: 'home' });
        }
      } catch {
        // Ignore missing quick root folders
      }
    }

    let dirents;
    try {
      dirents = await readdir(targetReal, { withFileTypes: true });
    } catch {
      return {
        ok: false,
        status: 403,
        error: 'permission_denied',
        message: '当前目录无读取权限',
      };
    }

    const isAtHomeRoot = targetReal === homeReal;
    const entries: MacFsDirectoryEntry[] = [];
    for (const dirent of dirents) {
      const name = dirent.name;
      if (name.startsWith('.') || name === 'node_modules') continue;
      if (isAtHomeRoot && HOME_SKIP_DIRS.has(name)) continue;
      if (!dirent.isDirectory() && !dirent.isSymbolicLink()) continue;

      const entryFullPath = join(targetReal, name);
      try {
        const resolvedEntry = await realpath(entryFullPath);
        if (!isPathInsideRoot(resolvedEntry, homeReal)) continue;
        const entryStat = await stat(resolvedEntry);
        if (!entryStat.isDirectory()) continue;

        // Avoid probing macOS TCC-protected folders' contents directly from ~
        const skipGitProbe = isAtHomeRoot && HOME_NO_GIT_PROBE_DIRS.has(name);
        const isGitRepo = !skipGitProbe && (await this.pathExistsAsync(join(resolvedEntry, '.git')));
        entries.push({
          name,
          path: resolvedEntry,
          isGitRepo,
          updatedAt: Math.max(0, Math.round(entryStat.mtimeMs)),
        });
      } catch {
        // Skip unreadable entries or broken symlinks
      }
    }

    entries.sort(
      (a, b) =>
        Number(b.isGitRepo) - Number(a.isGitRepo) ||
        b.updatedAt - a.updatedAt ||
        a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }),
    );

    return {
      ok: true,
      listing: {
        currentPath: targetReal,
        parentPath,
        homePath: homeReal,
        quickRoots,
        entries: entries.slice(0, MAX_BROWSED_DIRECTORY_ENTRIES),
      },
    };
  }

  async readFilePreview(
    rawPath: string,
    options?: { readonly startLine?: number; readonly endLine?: number },
  ): Promise<MacFsResult<{ readonly file: MacFsFilePreview }>> {
    let homeReal: string;
    try {
      homeReal = await realpath(this.homeDir);
    } catch {
      return {
        ok: false,
        status: 500,
        error: 'home_unavailable',
        message: '无法访问 Mac 主目录',
      };
    }

    const trimmed = rawPath.trim();
    if (trimmed.length === 0 || /[\0\r\n]/.test(trimmed)) {
      return {
        ok: false,
        status: 400,
        error: 'invalid_path',
        message: '文件路径无效',
      };
    }

    let expanded = trimmed;
    if (expanded === '~') {
      expanded = homeReal;
    } else if (expanded.startsWith('~/')) {
      expanded = join(homeReal, expanded.slice(2));
    }

    if (!isAbsolute(expanded)) {
      return {
        ok: false,
        status: 400,
        error: 'invalid_path',
        message: '文件路径必须为绝对路径或以 ~ 开头',
      };
    }

    const lexicalTarget = resolve(expanded);
    const lexicalHome = resolve(this.homeDir);
    if (!isPathInsideRoot(lexicalTarget, homeReal) && !isPathInsideRoot(lexicalTarget, lexicalHome)) {
      return {
        ok: false,
        status: 403,
        error: 'path_outside_home',
        message: '仅允许预览 Mac 主目录 (~) 内的文件',
      };
    }

    let targetReal: string;
    try {
      targetReal = await realpath(expanded);
    } catch {
      return {
        ok: false,
        status: 404,
        error: 'not_found',
        message: '文件不存在或无法访问',
      };
    }

    if (!isPathInsideRoot(targetReal, homeReal)) {
      return {
        ok: false,
        status: 403,
        error: 'path_outside_home',
        message: '目标文件路径超出 Mac 主目录 (~) 范围',
      };
    }

    if (isSensitiveLocalPath(targetReal, { homeDir: homeReal, userDataDir: this.userDataDir })) {
      return {
        ok: false,
        status: 403,
        error: 'sensitive_file_blocked',
        message: '出于安全策略，不支持预览密钥、环境变量或敏感凭证文件',
      };
    }

    let targetStat;
    try {
      targetStat = await stat(targetReal);
    } catch {
      return {
        ok: false,
        status: 404,
        error: 'not_found',
        message: '无法读取文件信息',
      };
    }

    if (!targetStat.isFile()) {
      return {
        ok: false,
        status: 400,
        error: 'not_a_file',
        message: '目标路径不是普通文件',
      };
    }

    const readCap = MAX_PREVIEW_BYTES + 1;
    const buf = Buffer.allocUnsafe(Math.min(readCap, Math.max(1, targetStat.size)));
    let bytesRead = 0;
    let fh;
    try {
      fh = await open(targetReal, 'r');
      const res = await fh.read(buf, 0, buf.length, 0);
      bytesRead = res.bytesRead;
    } catch {
      return {
        ok: false,
        status: 403,
        error: 'permission_denied',
        message: '无权限读取该文件',
      };
    } finally {
      await fh?.close().catch(() => undefined);
    }

    const probeLen = Math.min(bytesRead, 4096);
    for (let i = 0; i < probeLen; i += 1) {
      if (buf[i] === 0) {
        return {
          ok: false,
          status: 415,
          error: 'binary_file_not_supported',
          message: '暂不支持直接预览二进制文件',
        };
      }
    }

    const truncated = bytesRead > MAX_PREVIEW_BYTES || targetStat.size > MAX_PREVIEW_BYTES;
    const content = buf
      .subarray(0, Math.min(bytesRead, MAX_PREVIEW_BYTES))
      .toString('utf8');
    const totalLines = content.length === 0 ? 0 : content.split(/\r?\n/).length;
    const fileName = basename(targetReal) || targetReal;
    const language = inferPreviewLanguage(fileName);

    let artifactSummary: string | null = null;
    if (language === 'markdown' && isBrainArtifactPath(homeReal, targetReal)) {
      try {
        const metaRaw = await readFile(`${targetReal}.metadata.json`, 'utf8');
        const metaParsed = ArtifactMetadataSidecarSchema.safeParse(JSON.parse(metaRaw));
        const summary = metaParsed.success ? metaParsed.data.summary?.trim() : '';
        if (summary && summary.length > 0) {
          artifactSummary = summary.slice(0, 1000);
        }
      } catch {
        // Metadata sidecar is optional
      }
    }

    const rawStart =
      typeof options?.startLine === 'number' &&
      Number.isInteger(options.startLine) &&
      options.startLine >= 1
        ? options.startLine
        : null;
    const rawEnd =
      typeof options?.endLine === 'number' &&
      Number.isInteger(options.endLine) &&
      options.endLine >= 1
        ? options.endLine
        : null;
    const startLine = rawStart;
    const endLine =
      rawEnd !== null && rawStart !== null && rawEnd >= rawStart
        ? rawEnd
        : rawStart;

    return {
      ok: true,
      file: {
        path: targetReal,
        fileName,
        content,
        language,
        sizeBytes: Math.max(0, Math.round(targetStat.size)),
        totalLines,
        truncated,
        startLine,
        endLine,
        artifactSummary,
      },
    };
  }
}
