import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { access, chmod, mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { promisify } from 'node:util';
import type { VaultEncryptedEntry } from '../../shared/vault-types';

const execFileAsync = promisify(execFile);

export interface ExecCommandResult {
  stdout: string;
  stderr: string;
}

export function isNodeErrno(err: unknown): err is NodeJS.ErrnoException {
  return typeof err === 'object' && err !== null && 'code' in err;
}

export function isEnoent(err: unknown): boolean {
  return isNodeErrno(err) && err.code === 'ENOENT';
}

export function sha256Digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function normalizeHeaderMime(rawHeader: string | string[] | undefined): string {
  const first = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (!first) return '';
  return first.split(';')[0]?.trim().toLowerCase() ?? '';
}

export function firstHeaderString(rawHeader: string | string[] | undefined): string | undefined {
  if (typeof rawHeader === 'string') return rawHeader;
  if (Array.isArray(rawHeader) && typeof rawHeader[0] === 'string') return rawHeader[0];
  return undefined;
}

export async function writeFileAtomic0600(targetPath: string, content: string): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  try {
    await writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
    await chmod(tmpPath, 0o600);
    await rename(tmpPath, targetPath);
  } catch (err: unknown) {
    await unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

export function areEncryptedEntriesEqual(
  a: VaultEncryptedEntry,
  b: VaultEncryptedEntry,
): boolean {
  return (
    a.id === b.id &&
    a.updatedAt === b.updatedAt &&
    a.deletedAt === b.deletedAt &&
    a.iv === b.iv &&
    a.ciphertext === b.ciphertext
  );
}

export async function defaultFileExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

export async function defaultRunCommand(
  cmd: string,
  args: string[],
  timeoutMs: number,
): Promise<ExecCommandResult> {
  const { stdout, stderr } = await execFileAsync(cmd, args, {
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
  });
  return { stdout, stderr };
}

export function defaultSleep(
  ms: number,
  options?: { readonly unref?: boolean },
): Promise<void> {
  return new Promise((resolve) => {
    const delay = options?.unref ? Math.max(0, ms) : ms;
    const timer = setTimeout(resolve, delay);
    if (options?.unref) {
      timer.unref();
    }
  });
}

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function extractExecErrorMessage(
  err: unknown,
  options?: { readonly stringifyPrimitive?: boolean },
): string {
  if (typeof err === 'object' && err !== null) {
    const stderr = 'stderr' in err && typeof err.stderr === 'string' ? err.stderr.trim() : '';
    const stdout = 'stdout' in err && typeof err.stdout === 'string' ? err.stdout.trim() : '';
    const message = 'message' in err && typeof err.message === 'string' ? err.message.trim() : '';
    return stderr || stdout || message || '命令执行失败';
  }
  return options?.stringifyPrimitive ? String(err) : '命令执行失败';
}
