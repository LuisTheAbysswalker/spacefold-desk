import { readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import { z } from 'zod';

const MAX_MOBILE_APK_BYTES = 512 * 1024 * 1024;
const SAFE_APK_FILENAME_RE = /^[A-Za-z0-9._-]+\.apk$/;
const BUILD_SHA_RE = /^[0-9a-f]{7,40}$/i;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;

export const MobileUpdateManifestSchema = z.object({
  versionName: z.string().trim().min(1).max(40),
  versionCode: z.number().int().positive(),
  buildSha: z
    .string()
    .trim()
    .regex(BUILD_SHA_RE)
    .transform((v) => v.toLowerCase()),
  builtAt: z.number().int().positive(),
  fileName: z
    .string()
    .trim()
    .regex(SAFE_APK_FILENAME_RE)
    .refine((name) => !name.includes('..') && !name.startsWith('.'), '无效的 APK 文件名'),
  size: z.number().int().positive().max(MAX_MOBILE_APK_BYTES),
  sha256: z
    .string()
    .trim()
    .regex(SHA256_HEX_RE)
    .transform((v) => v.toLowerCase()),
  notes: z.string().max(2000).optional().default(''),
});

export type MobileUpdateManifest = z.infer<typeof MobileUpdateManifestSchema>;

export type ReadMobileUpdateResult =
  | {
      readonly ok: true;
      readonly available: false;
    }
  | {
      readonly ok: true;
      readonly available: true;
      readonly manifest: MobileUpdateManifest;
      readonly apkPath: string;
    }
  | {
      readonly ok: false;
      readonly status: number;
      readonly error: string;
      readonly message: string;
    };

export function defaultMobileUpdatesDir(): string {
  return join(homedir(), '.spacefold-desk', 'updates');
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { code?: unknown }).code === 'ENOENT'
  );
}

/**
 * Reads and validates `<updatesDir>/latest.json` and verifies that the referenced APK
 * is a regular file strictly inside `realpath(updatesDir)` whose byte size matches the manifest.
 */
export async function readLatestMobileUpdate(
  updatesDir: string,
): Promise<ReadMobileUpdateResult> {
  const manifestPath = join(updatesDir, 'latest.json');
  let rawText: string;
  try {
    rawText = await readFile(manifestPath, 'utf8');
  } catch (error) {
    if (isEnoent(error)) {
      return { ok: true, available: false };
    }
    return {
      ok: false,
      status: 500,
      error: 'manifest_read_failed',
      message: '读取移动端更新清单失败',
    };
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawText);
  } catch {
    return {
      ok: false,
      status: 500,
      error: 'invalid_manifest',
      message: '移动端更新清单 JSON 格式无效',
    };
  }

  const parsed = MobileUpdateManifestSchema.safeParse(parsedJson);
  if (!parsed.success) {
    return {
      ok: false,
      status: 500,
      error: 'invalid_manifest',
      message: `移动端更新清单字段校验失败: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
    };
  }

  const manifest = parsed.data;

  let realDir: string;
  try {
    realDir = await realpath(updatesDir);
  } catch {
    return {
      ok: false,
      status: 500,
      error: 'updates_dir_invalid',
      message: '更新目录不可访问',
    };
  }

  const candidatePath = join(realDir, manifest.fileName);
  let realApkPath: string;
  try {
    realApkPath = await realpath(candidatePath);
  } catch (error) {
    if (isEnoent(error)) {
      return {
        ok: false,
        status: 404,
        error: 'apk_missing',
        message: '更新清单指向的 APK 文件不存在',
      };
    }
    return {
      ok: false,
      status: 500,
      error: 'apk_resolve_failed',
      message: '解析 APK 文件路径失败',
    };
  }

  const allowedPrefix = realDir.endsWith(sep) ? realDir : `${realDir}${sep}`;
  if (!realApkPath.startsWith(allowedPrefix)) {
    return {
      ok: false,
      status: 403,
      error: 'apk_outside_updates_dir',
      message: '拒绝访问更新目录之外的文件',
    };
  }

  let fileStat;
  try {
    fileStat = await stat(realApkPath);
  } catch {
    return {
      ok: false,
      status: 404,
      error: 'apk_missing',
      message: 'APK 文件不可读取',
    };
  }

  if (!fileStat.isFile()) {
    return {
      ok: false,
      status: 403,
      error: 'apk_not_file',
      message: '目标路径不是常规文件',
    };
  }

  if (fileStat.size !== manifest.size) {
    return {
      ok: false,
      status: 409,
      error: 'apk_size_mismatch',
      message: 'APK 文件大小与清单不一致，可能正在写入，请稍后重试',
    };
  }

  return {
    ok: true,
    available: true,
    manifest,
    apkPath: realApkPath,
  };
}
