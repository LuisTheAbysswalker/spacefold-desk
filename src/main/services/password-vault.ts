import {
  createCipheriv,
  createDecipheriv,
  createHash,
  pbkdf2,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { readFileSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import {
  VAULT_DEFAULT_AUTO_LOCK_SECONDS,
  VAULT_DEFAULT_CLIPBOARD_CLEAR_MS,
  VAULT_DEFAULT_KDF_ITERATIONS,
  VAULT_GCM_TAG_BYTES,
  VAULT_IV_BYTES,
  VAULT_KEY_BYTES,
  VAULT_KEY_CHECK_PLAINTEXT,
  VAULT_KDF_ALG,
  VAULT_MAX_CLIPBOARD_CLEAR_MS,
  VAULT_MAX_ENTRIES,
  VAULT_MAX_KDF_ITERATIONS,
  VAULT_MIN_KDF_ITERATIONS,
  VAULT_SALT_BYTES,
  VAULT_SCHEMA_VERSION,
  VaultAutoBackupConfigSchema,
  VaultChangeMasterPasswordInputSchema,
  VaultCreateInputSchema,
  VaultEncryptedEntrySchema,
  VaultEntryPayloadSchema,
  VaultEnvelopeSchema,
  VaultIdSchema,
  VaultUnlockPasswordSchema,
  VaultUpdateBackupConfigInputSchema,
  VaultUpsertEntryInputSchema,
  createDefaultVaultAutoBackupConfig,
  type VaultAutoBackupConfig,
  type VaultCreateInput,
  type VaultEncryptedEntry,
  type VaultEntryPayload,
  type VaultEnvelope,
  type VaultPushEvent,
  type VaultStatusSnapshot,
  type VaultSyncResult,
  type VaultUpdateBackupConfigInput,
  type VaultUpdatedMeta,
  type VaultUpsertEntryInput,
} from '../../shared/vault-types';
import type { SafeStorageLike } from './preferences';

export const PASSWORD_VAULT_FILENAME = 'password-vault.enc.json';
export const PASSWORD_VAULT_SEALED_MK_FILENAME = 'password-vault-mk.enc';
export const PASSWORD_VAULT_BACKUP_CONFIG_FILENAME = 'password-vault-backup-config.json';
export const PASSWORD_VAULT_BACKUP_LATEST_FILENAME = 'spacefold-vault-latest.sfvault';
export const DEFAULT_TOUCH_ID_PROMPT_REASON = '解锁 Spacefold 密码库';

const BASE64_STANDARD_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const VAULT_BACKUP_SNAPSHOT_RE = /^spacefold-vault-(\d{8})-(\d{6})-r(\d+)(?:-(\d+))?\.sfvault$/;

const SealedMasterKeyFileSchema = z.object({
  version: z.literal(1),
  mode: z.literal('safeStorage'),
  vaultId: VaultIdSchema,
  keyEpoch: z.number().int().min(1),
  data: z.string().min(1),
});

const SealedMasterKeyInnerSchema = z.object({
  version: z.literal(1),
  vaultId: VaultIdSchema,
  keyEpoch: z.number().int().min(1),
  masterKeyB64: z.string().min(1),
});

export class VaultLockedError extends Error {
  constructor(message = '密码库已锁定，请先解锁') {
    super(message);
    this.name = 'VaultLockedError';
  }
}

export interface VaultClipboardLike {
  readText(): string;
  writeText(text: string): void;
  clear?(): void;
}

export interface PasswordVaultServiceOptions {
  readonly userDataPath: string;
  readonly safeStorage?: SafeStorageLike;
  readonly canPromptTouchId?: () => boolean;
  readonly promptTouchId?: (reason: string) => Promise<void>;
  readonly clipboard?: VaultClipboardLike;
  readonly autoLockSeconds?: number;
  readonly defaultIterations?: number;
  readonly minIterationsForTest?: number;
  readonly now?: () => number;
  readonly onEvent?: (event: VaultPushEvent) => void;
  readonly onVaultUpdated?: (meta: VaultUpdatedMeta) => void;
}

function decodeStrictBase64(value: string): Buffer | null {
  if (value.length === 0 || value.length % 4 !== 0 || !BASE64_STANDARD_RE.test(value)) {
    return null;
  }
  const decoded = Buffer.from(value, 'base64');
  // Re-encode check guarantees canonical base64 without ignored trailing bits or whitespace
  if (decoded.toString('base64') !== value) {
    return null;
  }
  return decoded;
}

function sha256Digest(text: string): Buffer {
  return createHash('sha256').update(text, 'utf8').digest();
}

function isNodeErrno(err: unknown): err is NodeJS.ErrnoException {
  return typeof err === 'object' && err !== null && 'code' in err;
}

export function buildVaultKeyCheckAad(vaultId: string, keyEpoch: number): string {
  return `spacefold-vault-check:v1:${vaultId}:${keyEpoch}`;
}

export function buildVaultEntryAad(vaultId: string, keyEpoch: number, entryId: string): string {
  return `spacefold-vault-entry:v1:${vaultId}:${keyEpoch}:${entryId}`;
}

/**
 * Derives a 32-byte AES-256 master key using PBKDF2-HMAC-SHA256.
 * Runs asynchronously on Node's libuv threadpool so 600,000 iterations never stall the main loop.
 */
export async function deriveVaultMasterKey(
  masterPassword: string,
  saltBase64: string,
  iterations: number,
): Promise<Buffer> {
  if (!Number.isInteger(iterations) || iterations < 1 || iterations > VAULT_MAX_KDF_ITERATIONS) {
    throw new Error(`PBKDF2 迭代次数无效: ${iterations}`);
  }
  const salt = decodeStrictBase64(saltBase64);
  if (!salt || salt.length !== VAULT_SALT_BYTES) {
    throw new Error('KDF 盐值格式无效（必须为 32 字节标准 Base64）');
  }
  const passwordBuf = Buffer.from(masterPassword, 'utf8');
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      pbkdf2(passwordBuf, salt, iterations, VAULT_KEY_BYTES, 'sha256', (err, derivedKey) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(derivedKey);
      });
    });
  } finally {
    passwordBuf.fill(0);
  }
}

/**
 * Encrypts raw bytes with AES-256-GCM and appends the 16-byte authentication tag to the end of
 * the ciphertext (byte-for-byte compatible with Java/Android `AES/GCM/NoPadding`).
 */
export function encryptVaultBytes(
  masterKey: Buffer,
  plaintext: Buffer,
  aadUtf8: string,
  ivOverride?: Buffer,
): { readonly iv: string; readonly ciphertext: string } {
  if (masterKey.length !== VAULT_KEY_BYTES) {
    throw new Error('主密钥长度无效（必须为 32 字节）');
  }
  const iv = ivOverride ?? randomBytes(VAULT_IV_BYTES);
  if (iv.length !== VAULT_IV_BYTES) {
    throw new Error('AES-GCM IV 长度无效（必须为 12 字节）');
  }
  const cipher = createCipheriv('aes-256-gcm', masterKey, iv, {
    authTagLength: VAULT_GCM_TAG_BYTES,
  });
  cipher.setAAD(Buffer.from(aadUtf8, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const combined = Buffer.concat([encrypted, authTag]);
  return {
    iv: iv.toString('base64'),
    ciphertext: combined.toString('base64'),
  };
}

/**
 * Decrypts AES-256-GCM ciphertext whose trailing 16 bytes carry the GCM authentication tag.
 * Fails closed on wrong key, modified ciphertext, wrong IV, or AAD mismatch.
 */
export function decryptVaultBytes(
  masterKey: Buffer,
  ivBase64: string,
  ciphertextBase64: string,
  aadUtf8: string,
): Buffer {
  if (masterKey.length !== VAULT_KEY_BYTES) {
    throw new Error('主密钥长度无效（必须为 32 字节）');
  }
  const iv = decodeStrictBase64(ivBase64);
  if (!iv || iv.length !== VAULT_IV_BYTES) {
    throw new Error('AES-GCM IV 格式或长度无效');
  }
  const combined = decodeStrictBase64(ciphertextBase64);
  if (!combined || combined.length < VAULT_GCM_TAG_BYTES) {
    throw new Error('AES-GCM 密文格式或长度无效');
  }
  const encrypted = combined.subarray(0, combined.length - VAULT_GCM_TAG_BYTES);
  const authTag = combined.subarray(combined.length - VAULT_GCM_TAG_BYTES);
  const decipher = createDecipheriv('aes-256-gcm', masterKey, iv, {
    authTagLength: VAULT_GCM_TAG_BYTES,
  });
  decipher.setAAD(Buffer.from(aadUtf8, 'utf8'));
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]);
}

function verifyKeyCheckWithMasterKey(masterKey: Buffer, envelope: VaultEnvelope): boolean {
  let plainBuf: Buffer | null = null;
  try {
    plainBuf = decryptVaultBytes(
      masterKey,
      envelope.keyCheck.iv,
      envelope.keyCheck.ciphertext,
      buildVaultKeyCheckAad(envelope.vaultId, envelope.keyEpoch),
    );
    const expected = Buffer.from(VAULT_KEY_CHECK_PLAINTEXT, 'utf8');
    return plainBuf.length === expected.length && timingSafeEqual(plainBuf, expected);
  } catch {
    return false;
  } finally {
    plainBuf?.fill(0);
  }
}

function cloneEncryptedEntry(entry: VaultEncryptedEntry): VaultEncryptedEntry {
  return {
    id: entry.id,
    updatedAt: entry.updatedAt,
    deletedAt: entry.deletedAt,
    iv: entry.iv,
    ciphertext: entry.ciphertext,
  };
}

function cloneEnvelope(envelope: VaultEnvelope): VaultEnvelope {
  return {
    schemaVersion: envelope.schemaVersion,
    vaultId: envelope.vaultId,
    keyEpoch: envelope.keyEpoch,
    revision: envelope.revision,
    updatedAt: envelope.updatedAt,
    kdf: {
      alg: envelope.kdf.alg,
      iterations: envelope.kdf.iterations,
      salt: envelope.kdf.salt,
    },
    keyCheck: {
      iv: envelope.keyCheck.iv,
      ciphertext: envelope.keyCheck.ciphertext,
    },
    entries: envelope.entries.map(cloneEncryptedEntry),
  };
}

function areEncryptedEntriesEqual(a: VaultEncryptedEntry, b: VaultEncryptedEntry): boolean {
  return (
    a.id === b.id &&
    a.updatedAt === b.updatedAt &&
    a.deletedAt === b.deletedAt &&
    a.iv === b.iv &&
    a.ciphertext === b.ciphertext
  );
}

/**
 * Deterministic LWW conflict resolution for two encrypted entries sharing the same ID:
 * 1. Higher `updatedAt` wins.
 * 2. Tie on `updatedAt`: tombstones (`deletedAt !== null`) win over live entries; if both are
 *    tombstones, higher `deletedAt` wins.
 * 3. Tie on both active entries: lexicographically larger `ciphertext` (then `iv`) wins.
 */
function pickWinningEncryptedEntry(
  localEntry: VaultEncryptedEntry,
  incomingEntry: VaultEncryptedEntry,
): VaultEncryptedEntry {
  if (incomingEntry.updatedAt !== localEntry.updatedAt) {
    return incomingEntry.updatedAt > localEntry.updatedAt ? incomingEntry : localEntry;
  }
  const localDeleted = localEntry.deletedAt !== null;
  const incomingDeleted = incomingEntry.deletedAt !== null;
  if (localDeleted !== incomingDeleted) {
    return incomingDeleted ? incomingEntry : localEntry;
  }
  if (localDeleted && incomingDeleted) {
    return (incomingEntry.deletedAt ?? 0) > (localEntry.deletedAt ?? 0)
      ? incomingEntry
      : localEntry;
  }
  if (incomingEntry.ciphertext !== localEntry.ciphertext) {
    return incomingEntry.ciphertext > localEntry.ciphertext ? incomingEntry : localEntry;
  }
  if (incomingEntry.iv !== localEntry.iv) {
    return incomingEntry.iv > localEntry.iv ? incomingEntry : localEntry;
  }
  return localEntry;
}

function dedupeTrimmedStrings(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (trimmed.length > 0 && !seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

function formatBackupTimestamp(nowMs: number): string {
  const d = new Date(nowMs);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

interface ParsedSnapshotName {
  readonly fileName: string;
  readonly stamp: string;
  readonly revision: number;
  readonly sequence: number;
}

function parseSnapshotFileName(fileName: string): ParsedSnapshotName | null {
  const match = VAULT_BACKUP_SNAPSHOT_RE.exec(fileName);
  if (!match) {
    return null;
  }
  return {
    fileName,
    stamp: `${match[1] ?? ''}-${match[2] ?? ''}`,
    revision: Number(match[3] ?? 0),
    sequence: Number(match[4] ?? 1),
  };
}

function formatBackupError(err: unknown): string {
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message.trim().slice(0, 500);
  }
  return '写入自动加密备份失败';
}

async function writeFileAtomic0600(targetPath: string, content: string): Promise<void> {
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

function createNoopClipboard(): VaultClipboardLike {
  return {
    readText: () => '',
    writeText: () => undefined,
    clear: () => undefined,
  };
}

export class PasswordVaultService {
  private readonly vaultFilePath: string;
  private readonly sealedMkPath: string;
  private readonly backupConfigFilePath: string;
  private readonly safeStorage?: SafeStorageLike;
  private readonly canPromptTouchIdFn?: () => boolean;
  private readonly promptTouchIdFn?: (reason: string) => Promise<void>;
  private readonly clipboard: VaultClipboardLike;
  private readonly autoLockSeconds: number;
  private readonly minIterations: number;
  private readonly defaultIterations: number;
  private readonly now: () => number;
  private readonly onEvent?: (event: VaultPushEvent) => void;
  private readonly onVaultUpdated?: (meta: VaultUpdatedMeta) => void;

  private envelope: VaultEnvelope | null = null;
  private loadCorruptError: string | null = null;
  private masterKey: Buffer | null = null;
  private lockAt: number | null = null;
  private autoLockTimer: ReturnType<typeof setTimeout> | null = null;
  private sealedMeta: { readonly vaultId: string; readonly keyEpoch: number } | null = null;
  private backupConfig: VaultAutoBackupConfig = createDefaultVaultAutoBackupConfig();
  private touchIdPromptDepth = 0;
  private concealedClipboardSecretHash: Buffer | null = null;
  private clipboardClearTimer: ReturnType<typeof setTimeout> | null = null;
  private mutationQueue: Promise<void> = Promise.resolve();
  private backupQueue: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(options: PasswordVaultServiceOptions) {
    this.vaultFilePath = join(options.userDataPath, PASSWORD_VAULT_FILENAME);
    this.sealedMkPath = join(options.userDataPath, PASSWORD_VAULT_SEALED_MK_FILENAME);
    this.backupConfigFilePath = join(options.userDataPath, PASSWORD_VAULT_BACKUP_CONFIG_FILENAME);
    this.safeStorage = options.safeStorage;
    this.canPromptTouchIdFn = options.canPromptTouchId;
    this.promptTouchIdFn = options.promptTouchId;
    this.clipboard = options.clipboard ?? createNoopClipboard();
    this.autoLockSeconds = Math.max(
      1,
      Math.floor(options.autoLockSeconds ?? VAULT_DEFAULT_AUTO_LOCK_SECONDS),
    );
    this.minIterations =
      options.minIterationsForTest !== undefined
        ? Math.max(1, Math.min(VAULT_MAX_KDF_ITERATIONS, Math.floor(options.minIterationsForTest)))
        : VAULT_MIN_KDF_ITERATIONS;
    this.defaultIterations =
      options.defaultIterations !== undefined
        ? Math.max(
            this.minIterations,
            Math.min(VAULT_MAX_KDF_ITERATIONS, Math.floor(options.defaultIterations)),
          )
        : Math.max(this.minIterations, VAULT_DEFAULT_KDF_ITERATIONS);
    this.now = options.now ?? (() => Date.now());
    this.onEvent = options.onEvent;
    this.onVaultUpdated = options.onVaultUpdated;

    this.loadEnvelopeSync();
    this.loadSealedMetaSync();
    this.loadBackupConfigSync();
  }

  get envelopePath(): string {
    return this.vaultFilePath;
  }

  get sealedMasterKeyPath(): string {
    return this.sealedMkPath;
  }

  get backupConfigPath(): string {
    return this.backupConfigFilePath;
  }

  isTouchIdPromptActive(): boolean {
    return this.touchIdPromptDepth > 0;
  }

  async drainWrites(): Promise<void> {
    while (true) {
      const mQueue = this.mutationQueue;
      const bQueue = this.backupQueue;
      await mQueue.catch(() => undefined);
      await bQueue.catch(() => undefined);
      if (this.mutationQueue === mQueue && this.backupQueue === bQueue) {
        break;
      }
    }
  }

  isTouchIdAvailable(): boolean {
    if (!this.safeStorage) {
      return false;
    }
    try {
      if (!this.safeStorage.isEncryptionAvailable()) {
        return false;
      }
    } catch {
      return false;
    }
    if (!this.canPromptTouchIdFn || !this.promptTouchIdFn) {
      return false;
    }
    try {
      return this.canPromptTouchIdFn() === true;
    } catch {
      return false;
    }
  }

  private hasValidSealedMkForCurrentEnvelope(): boolean {
    if (!this.envelope || !this.sealedMeta) {
      return false;
    }
    return (
      this.sealedMeta.vaultId === this.envelope.vaultId &&
      this.sealedMeta.keyEpoch === this.envelope.keyEpoch
    );
  }

  getStatus(): VaultStatusSnapshot {
    const env = this.envelope;
    const activeCount = env ? env.entries.filter((entry) => entry.deletedAt === null).length : 0;
    const touchIdAvailable = this.isTouchIdAvailable();
    const biometricSealed = this.hasValidSealedMkForCurrentEnvelope();
    return {
      initialized: env !== null,
      unlocked: env !== null && this.masterKey !== null,
      vaultId: env ? env.vaultId : null,
      keyEpoch: env ? env.keyEpoch : 0,
      revision: env ? env.revision : 0,
      entryCount: activeCount,
      updatedAt: env ? env.updatedAt : null,
      autoLockSeconds: this.autoLockSeconds,
      lockAt: env !== null && this.masterKey !== null ? this.lockAt : null,
      touchIdAvailable,
      touchIdEnabled: touchIdAvailable && biometricSealed,
      biometricSealed,
      autoBackup: { ...this.backupConfig },
    };
  }

  getEnvelope(): VaultEnvelope | null {
    return this.envelope ? cloneEnvelope(this.envelope) : null;
  }

  async createVault(rawInput: VaultCreateInput): Promise<VaultStatusSnapshot> {
    const parsed = VaultCreateInputSchema.parse(rawInput);
    return this.enqueueMutation(async () => {
      if (this.disposed) {
        throw new Error('密码库服务已关闭');
      }
      if (this.envelope !== null) {
        throw new Error('密码库已初始化，请直接解锁或通过导入覆盖');
      }
      if (this.loadCorruptError !== null) {
        throw new Error(
          `检测到已有损坏的密码库文件（${this.loadCorruptError}），为防覆盖丢失已拒绝新建，请备份或使用覆盖导入`,
        );
      }
      if (parsed.enableTouchId && !this.isTouchIdAvailable()) {
        throw new Error('当前环境不支持 Touch ID 或系统安全钥匙串不可用');
      }

      const vaultId = randomUUID();
      const keyEpoch = 1;
      const nowMs = this.now();
      const salt = randomBytes(VAULT_SALT_BYTES).toString('base64');
      const masterKey = await deriveVaultMasterKey(
        parsed.masterPassword,
        salt,
        this.defaultIterations,
      );

      try {
        const keyCheck = encryptVaultBytes(
          masterKey,
          Buffer.from(VAULT_KEY_CHECK_PLAINTEXT, 'utf8'),
          buildVaultKeyCheckAad(vaultId, keyEpoch),
        );
        const nextEnvelope: VaultEnvelope = {
          schemaVersion: VAULT_SCHEMA_VERSION,
          vaultId,
          keyEpoch,
          revision: 1,
          updatedAt: nowMs,
          kdf: {
            alg: VAULT_KDF_ALG,
            iterations: this.defaultIterations,
            salt,
          },
          keyCheck,
          entries: [],
        };

        await this.persistEnvelopeAtomic(nextEnvelope);
        this.envelope = nextEnvelope;
        this.replaceMasterKey(masterKey);

        if (parsed.enableTouchId) {
          await this.sealMasterKeyAtomic(masterKey, vaultId, keyEpoch);
        } else {
          await this.clearSealedMasterKeyFile();
        }

        this.armAutoLockTimer();
        this.emitVaultUpdated(nextEnvelope);
        this.scheduleAutoBackupIfEnabled(nextEnvelope);
        return this.getStatus();
      } catch (err: unknown) {
        if (this.masterKey !== masterKey) {
          masterKey.fill(0);
        }
        throw err;
      }
    });
  }

  async unlockWithPassword(rawPassword: string): Promise<VaultStatusSnapshot> {
    const masterPassword = VaultUnlockPasswordSchema.parse(rawPassword);
    if (this.disposed) {
      throw new Error('密码库服务已关闭');
    }
    const snapshot = this.envelope;
    if (!snapshot) {
      throw new Error('密码库尚未初始化');
    }
    const validationErr = this.validateEnvelopeCryptoParams(snapshot);
    if (validationErr) {
      throw new Error(validationErr);
    }

    const candidateKey = await deriveVaultMasterKey(
      masterPassword,
      snapshot.kdf.salt,
      snapshot.kdf.iterations,
    );

    if (this.disposed) {
      candidateKey.fill(0);
      throw new Error('密码库服务已关闭');
    }

    const current = this.envelope;
    if (
      !current ||
      current.vaultId !== snapshot.vaultId ||
      current.keyEpoch !== snapshot.keyEpoch
    ) {
      candidateKey.fill(0);
      throw new Error('密码库状态已变更，请重新输入主密码解锁');
    }

    if (!verifyKeyCheckWithMasterKey(candidateKey, current)) {
      candidateKey.fill(0);
      throw new Error('主密码错误或密码库完整性校验失败');
    }

    this.replaceMasterKey(candidateKey);
    this.armAutoLockTimer();
    this.emitStatusChanged();
    return this.getStatus();
  }

  async unlockWithTouchId(): Promise<VaultStatusSnapshot> {
    if (this.disposed) {
      throw new Error('密码库服务已关闭');
    }
    const snapshot = this.envelope;
    if (!snapshot) {
      throw new Error('密码库尚未初始化');
    }
    if (!this.isTouchIdAvailable()) {
      throw new Error('Touch ID 或系统安全钥匙串当前不可用，请使用主密码解锁');
    }
    if (!this.hasValidSealedMkForCurrentEnvelope()) {
      await this.clearSealedMasterKeyFile();
      throw new Error('未启用 Touch ID 快捷解锁或密钥纪元已变更，请使用主密码解锁');
    }
    const validationErr = this.validateEnvelopeCryptoParams(snapshot);
    if (validationErr) {
      throw new Error(validationErr);
    }

    const promptFn = this.promptTouchIdFn;
    const safeStorage = this.safeStorage;
    if (!promptFn || !safeStorage || !safeStorage.isEncryptionAvailable()) {
      throw new Error('Touch ID 或系统安全钥匙串当前不可用');
    }

    this.touchIdPromptDepth += 1;
    try {
      await promptFn(DEFAULT_TOUCH_ID_PROMPT_REASON);
    } catch (err: unknown) {
      const detail = err instanceof Error && err.message.trim().length > 0 ? `：${err.message}` : '';
      throw new Error(`Touch ID 验证未通过或已取消${detail}`);
    } finally {
      this.touchIdPromptDepth = Math.max(0, this.touchIdPromptDepth - 1);
    }

    if (this.disposed) {
      throw new Error('密码库服务已关闭');
    }

    let rawFile: string;
    try {
      rawFile = await readFile(this.sealedMkPath, 'utf8');
    } catch {
      this.sealedMeta = null;
      this.emitStatusChanged();
      throw new Error('未找到 Touch ID 封存密钥，请使用主密码解锁');
    }

    let outerJson: unknown;
    try {
      outerJson = JSON.parse(rawFile);
    } catch {
      await this.clearSealedMasterKeyFile();
      this.emitStatusChanged();
      throw new Error('Touch ID 封存密钥文件损坏，请使用主密码解锁');
    }
    const outerParsed = SealedMasterKeyFileSchema.safeParse(outerJson);
    if (!outerParsed.success) {
      await this.clearSealedMasterKeyFile();
      this.emitStatusChanged();
      throw new Error('Touch ID 封存密钥格式无效，请使用主密码解锁');
    }

    const encryptedBuf = decodeStrictBase64(outerParsed.data.data);
    if (!encryptedBuf || encryptedBuf.length === 0) {
      await this.clearSealedMasterKeyFile();
      this.emitStatusChanged();
      throw new Error('Touch ID 封存密钥数据无效，请使用主密码解锁');
    }

    let decryptedJson: unknown;
    try {
      const decryptedStr = safeStorage.decryptString(encryptedBuf);
      decryptedJson = JSON.parse(decryptedStr);
    } catch {
      await this.clearSealedMasterKeyFile();
      this.emitStatusChanged();
      throw new Error('系统钥匙串解密 Touch ID 凭据失败，请使用主密码解锁');
    }

    const innerParsed = SealedMasterKeyInnerSchema.safeParse(decryptedJson);
    const current = this.envelope;
    if (
      !innerParsed.success ||
      !current ||
      innerParsed.data.vaultId !== current.vaultId ||
      innerParsed.data.keyEpoch !== current.keyEpoch ||
      outerParsed.data.vaultId !== current.vaultId ||
      outerParsed.data.keyEpoch !== current.keyEpoch
    ) {
      await this.clearSealedMasterKeyFile();
      this.emitStatusChanged();
      throw new Error('Touch ID 封存密钥已过期（主密码或密码库已更新），请使用主密码解锁');
    }

    const candidateKey = decodeStrictBase64(innerParsed.data.masterKeyB64);
    if (!candidateKey || candidateKey.length !== VAULT_KEY_BYTES) {
      candidateKey?.fill(0);
      await this.clearSealedMasterKeyFile();
      this.emitStatusChanged();
      throw new Error('Touch ID 封存主密钥长度无效，请使用主密码解锁');
    }

    if (!verifyKeyCheckWithMasterKey(candidateKey, current)) {
      candidateKey.fill(0);
      await this.clearSealedMasterKeyFile();
      this.emitStatusChanged();
      throw new Error('Touch ID 封存密钥校验失败，请使用主密码解锁');
    }

    this.replaceMasterKey(candidateKey);
    this.armAutoLockTimer();
    this.emitStatusChanged();
    return this.getStatus();
  }

  lock(): VaultStatusSnapshot {
    const wasUnlocked = this.masterKey !== null;
    this.clearAutoLockTimer();
    if (this.masterKey !== null) {
      this.masterKey.fill(0);
      this.masterKey = null;
    }
    this.lockAt = null;
    if (wasUnlocked && !this.disposed) {
      this.emitStatusChanged();
    }
    return this.getStatus();
  }

  async setTouchIdEnabled(enabled: boolean): Promise<VaultStatusSnapshot> {
    return this.enqueueMutation(async () => {
      if (this.disposed) {
        throw new Error('密码库服务已关闭');
      }
      if (!enabled) {
        await this.clearSealedMasterKeyFile();
        this.emitStatusChanged();
        return this.getStatus();
      }
      const { envelope, masterKey } = this.requireUnlocked();
      if (!this.isTouchIdAvailable()) {
        throw new Error('Touch ID 或系统安全钥匙串当前不可用');
      }
      await this.sealMasterKeyAtomic(masterKey, envelope.vaultId, envelope.keyEpoch);
      this.armAutoLockTimer();
      this.emitStatusChanged();
      return this.getStatus();
    });
  }

  listEntries(): VaultEntryPayload[] {
    const { envelope, masterKey } = this.requireUnlocked();
    this.armAutoLockTimer();
    const entries: VaultEntryPayload[] = [];
    for (const encryptedEntry of envelope.entries) {
      if (encryptedEntry.deletedAt !== null) {
        continue;
      }
      const decoded = this.decryptEntryPayload(masterKey, envelope, encryptedEntry);
      entries.push(decoded);
    }
    entries.sort((a, b) => {
      if (a.favorite !== b.favorite) {
        return a.favorite ? -1 : 1;
      }
      if (b.updatedAt !== a.updatedAt) {
        return b.updatedAt - a.updatedAt;
      }
      return a.title.localeCompare(b.title);
    });
    return entries;
  }

  async upsertEntry(rawInput: VaultUpsertEntryInput): Promise<VaultEntryPayload> {
    const parsed = VaultUpsertEntryInputSchema.parse(rawInput);
    return this.enqueueMutation(async () => {
      if (this.disposed) {
        throw new Error('密码库服务已关闭');
      }
      const { envelope, masterKey } = this.requireUnlocked();
      const nowMs = this.now();
      const entryId = parsed.id ?? randomUUID();

      const existingIdx = envelope.entries.findIndex((item) => item.id === entryId);
      const existingEncrypted = existingIdx >= 0 ? envelope.entries[existingIdx] : undefined;
      if (existingIdx < 0 && envelope.entries.length >= VAULT_MAX_ENTRIES) {
        throw new Error(`密码库条目数已达到上限（${VAULT_MAX_ENTRIES} 条）`);
      }

      let createdAt = nowMs;
      let updatedAt = nowMs;
      if (existingEncrypted) {
        updatedAt = Math.max(nowMs, existingEncrypted.updatedAt + 1);
        if (existingEncrypted.deletedAt === null) {
          const existingPayload = this.decryptEntryPayload(masterKey, envelope, existingEncrypted);
          createdAt = existingPayload.createdAt;
        }
      }

      const payload: VaultEntryPayload = VaultEntryPayloadSchema.parse({
        id: entryId,
        title: parsed.title,
        category: parsed.category,
        username: parsed.username,
        password: parsed.password,
        peerIds: dedupeTrimmedStrings(parsed.peerIds),
        peerHosts: dedupeTrimmedStrings(parsed.peerHosts),
        urls: dedupeTrimmedStrings(parsed.urls),
        appPackages: dedupeTrimmedStrings(parsed.appPackages),
        totp: parsed.totp,
        customFields: parsed.customFields.map((field) => ({
          label: field.label.trim(),
          value: field.value,
          hidden: field.hidden,
        })),
        tags: dedupeTrimmedStrings(parsed.tags),
        favorite: parsed.favorite,
        notes: parsed.notes,
        autoSubmit: parsed.autoSubmit,
        createdAt,
        updatedAt,
      });

      const plaintextBuf = Buffer.from(JSON.stringify(payload), 'utf8');
      let encrypted: { readonly iv: string; readonly ciphertext: string };
      try {
        encrypted = encryptVaultBytes(
          masterKey,
          plaintextBuf,
          buildVaultEntryAad(envelope.vaultId, envelope.keyEpoch, entryId),
        );
      } finally {
        plaintextBuf.fill(0);
      }

      const encryptedEntry: VaultEncryptedEntry = {
        id: entryId,
        updatedAt,
        deletedAt: null,
        iv: encrypted.iv,
        ciphertext: encrypted.ciphertext,
      };

      const nextEntries = envelope.entries.map(cloneEncryptedEntry);
      if (existingIdx >= 0) {
        nextEntries[existingIdx] = encryptedEntry;
      } else {
        nextEntries.push(encryptedEntry);
      }

      const nextEnvelope: VaultEnvelope = {
        ...cloneEnvelope(envelope),
        revision: envelope.revision + 1,
        updatedAt: Math.max(envelope.updatedAt, updatedAt),
        entries: nextEntries,
      };

      await this.persistEnvelopeAtomic(nextEnvelope);
      this.envelope = nextEnvelope;
      this.armAutoLockTimer();
      this.emitVaultUpdated(nextEnvelope);
      this.scheduleAutoBackupIfEnabled(nextEnvelope);
      return payload;
    });
  }

  async deleteEntry(rawEntryId: string): Promise<void> {
    const entryId = VaultIdSchema.parse(rawEntryId);
    return this.enqueueMutation(async () => {
      if (this.disposed) {
        throw new Error('密码库服务已关闭');
      }
      const { envelope } = this.requireUnlocked();
      const existingIdx = envelope.entries.findIndex((item) => item.id === entryId);
      const existing = existingIdx >= 0 ? envelope.entries[existingIdx] : undefined;
      if (!existing || existing.deletedAt !== null) {
        throw new Error('凭据条目不存在或已被删除');
      }

      const nowMs = this.now();
      const deletedAt = Math.max(nowMs, existing.updatedAt + 1);
      const tombstone: VaultEncryptedEntry = {
        id: entryId,
        updatedAt: deletedAt,
        deletedAt,
        iv: '',
        ciphertext: '',
      };

      const nextEntries = envelope.entries.map(cloneEncryptedEntry);
      nextEntries[existingIdx] = tombstone;

      const nextEnvelope: VaultEnvelope = {
        ...cloneEnvelope(envelope),
        revision: envelope.revision + 1,
        updatedAt: Math.max(envelope.updatedAt, deletedAt),
        entries: nextEntries,
      };

      await this.persistEnvelopeAtomic(nextEnvelope);
      this.envelope = nextEnvelope;
      this.armAutoLockTimer();
      this.emitVaultUpdated(nextEnvelope);
      this.scheduleAutoBackupIfEnabled(nextEnvelope);
    });
  }

  async changeMasterPassword(
    rawCurrentPassword: string,
    rawNewPassword: string,
  ): Promise<VaultStatusSnapshot> {
    const parsed = VaultChangeMasterPasswordInputSchema.parse({
      currentPassword: rawCurrentPassword,
      newPassword: rawNewPassword,
    });
    return this.enqueueMutation(async () => {
      if (this.disposed) {
        throw new Error('密码库服务已关闭');
      }
      const envelope = this.envelope;
      if (!envelope) {
        throw new Error('密码库尚未初始化');
      }
      const validationErr = this.validateEnvelopeCryptoParams(envelope);
      if (validationErr) {
        throw new Error(validationErr);
      }

      const currentKey = await deriveVaultMasterKey(
        parsed.currentPassword,
        envelope.kdf.salt,
        envelope.kdf.iterations,
      );

      let newKey: Buffer | null = null;
      try {
        if (!verifyKeyCheckWithMasterKey(currentKey, envelope)) {
          throw new Error('当前主密码错误');
        }

        // Decrypt every active entry first so any corruption fails closed before rotation
        const decryptedActives = new Map<string, VaultEntryPayload>();
        for (const entry of envelope.entries) {
          if (entry.deletedAt !== null) {
            continue;
          }
          const payload = this.decryptEntryPayload(currentKey, envelope, entry);
          decryptedActives.set(entry.id, payload);
        }

        const nextKeyEpoch = envelope.keyEpoch + 1;
        const nextSalt = randomBytes(VAULT_SALT_BYTES).toString('base64');
        newKey = await deriveVaultMasterKey(parsed.newPassword, nextSalt, this.defaultIterations);

        const nextKeyCheck = encryptVaultBytes(
          newKey,
          Buffer.from(VAULT_KEY_CHECK_PLAINTEXT, 'utf8'),
          buildVaultKeyCheckAad(envelope.vaultId, nextKeyEpoch),
        );

        const nextEntries: VaultEncryptedEntry[] = envelope.entries.map((entry) => {
          if (entry.deletedAt !== null) {
            return {
              id: entry.id,
              updatedAt: entry.updatedAt,
              deletedAt: entry.deletedAt,
              iv: '',
              ciphertext: '',
            };
          }
          const payload = decryptedActives.get(entry.id);
          if (!payload) {
            throw new Error(`条目 ${entry.id} 重加密缺失`);
          }
          const plaintextBuf = Buffer.from(JSON.stringify(payload), 'utf8');
          try {
            const encrypted = encryptVaultBytes(
              newKey!,
              plaintextBuf,
              buildVaultEntryAad(envelope.vaultId, nextKeyEpoch, entry.id),
            );
            return {
              id: entry.id,
              updatedAt: entry.updatedAt,
              deletedAt: null,
              iv: encrypted.iv,
              ciphertext: encrypted.ciphertext,
            };
          } finally {
            plaintextBuf.fill(0);
          }
        });

        const nowMs = this.now();
        const nextEnvelope: VaultEnvelope = {
          schemaVersion: VAULT_SCHEMA_VERSION,
          vaultId: envelope.vaultId,
          keyEpoch: nextKeyEpoch,
          revision: envelope.revision + 1,
          updatedAt: Math.max(envelope.updatedAt, nowMs),
          kdf: {
            alg: VAULT_KDF_ALG,
            iterations: this.defaultIterations,
            salt: nextSalt,
          },
          keyCheck: nextKeyCheck,
          entries: nextEntries,
        };

        const wasSealedForPrevious = this.hasValidSealedMkForCurrentEnvelope();
        await this.persistEnvelopeAtomic(nextEnvelope);
        this.envelope = nextEnvelope;
        this.replaceMasterKey(newKey);
        newKey = null;

        if (wasSealedForPrevious && this.isTouchIdAvailable() && this.masterKey) {
          try {
            await this.sealMasterKeyAtomic(this.masterKey, nextEnvelope.vaultId, nextKeyEpoch);
          } catch {
            // Fail closed: remove stale epoch sealed MK rather than leaving broken Touch ID state
            await this.clearSealedMasterKeyFile();
          }
        } else {
          await this.clearSealedMasterKeyFile();
        }

        this.armAutoLockTimer();
        this.emitVaultUpdated(nextEnvelope);
        this.scheduleAutoBackupIfEnabled(nextEnvelope);
        return this.getStatus();
      } finally {
        currentKey.fill(0);
        if (newKey !== null) {
          newKey.fill(0);
        }
      }
    });
  }

  exportEncryptedJson(): string {
    if (!this.envelope) {
      throw new Error('密码库尚未初始化，无法导出');
    }
    return `${JSON.stringify(this.envelope, null, 2)}\n`;
  }

  async importEncryptedJson(
    rawJson: string,
    options?: { readonly replace?: boolean },
  ): Promise<VaultSyncResult> {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawJson);
    } catch {
      return {
        ok: false,
        error: 'invalid_envelope',
        message: '备份文件 JSON 格式无效',
      };
    }
    const parsed = VaultEnvelopeSchema.safeParse(parsedJson);
    if (!parsed.success) {
      const detail = parsed.error.issues[0]?.message ?? '信封字段不符合协议规范';
      return {
        ok: false,
        error: 'invalid_envelope',
        message: `加密备份校验失败：${detail}`,
      };
    }
    return this.syncEnvelope(parsed.data, options);
  }

  async syncEnvelope(
    incoming: VaultEnvelope | null,
    options?: { readonly replace?: boolean },
  ): Promise<VaultSyncResult> {
    return this.enqueueMutation(async () => {
      if (this.disposed) {
        return {
          ok: false,
          error: 'invalid_envelope',
          message: '密码库服务已关闭',
        };
      }

      if (incoming !== null) {
        const schemaParsed = VaultEnvelopeSchema.safeParse(incoming);
        if (!schemaParsed.success) {
          return {
            ok: false,
            error: 'invalid_envelope',
            message: schemaParsed.error.issues[0]?.message ?? '密码库信封格式无效',
          };
        }
        const cryptoErr = this.validateEnvelopeCryptoParams(schemaParsed.data);
        if (cryptoErr) {
          return {
            ok: false,
            error: 'invalid_envelope',
            message: cryptoErr,
          };
        }
      }

      const local = this.envelope;

      // Case 1: neither side initialized
      if (local === null && incoming === null) {
        return {
          ok: true,
          envelope: null,
          merged: false,
          replaced: false,
        };
      }

      // Case 2: local empty, incoming exists -> adopt incoming
      if (local === null && incoming !== null) {
        if (this.loadCorruptError !== null && options?.replace !== true) {
          return {
            ok: false,
            error: 'invalid_envelope',
            message: `本地密码库文件已损坏（${this.loadCorruptError}），请显式覆盖导入`,
          };
        }
        const adopted = cloneEnvelope(incoming);
        await this.persistEnvelopeAtomic(adopted);
        this.envelope = adopted;
        this.loadCorruptError = null;
        await this.clearSealedMasterKeyFile();
        this.emitVaultUpdated(adopted);
        this.scheduleAutoBackupIfEnabled(adopted);
        return {
          ok: true,
          envelope: cloneEnvelope(adopted),
          merged: true,
          replaced: options?.replace === true,
        };
      }

      // Case 3: local exists, incoming null -> return local without mutation
      if (local !== null && incoming === null) {
        return {
          ok: true,
          envelope: cloneEnvelope(local),
          merged: false,
          replaced: false,
        };
      }

      // Both non-null
      const currentLocal = local!;
      const nextIncoming = incoming!;

      // Case 4: vaultId mismatch
      if (nextIncoming.vaultId !== currentLocal.vaultId) {
        if (options?.replace !== true) {
          return {
            ok: false,
            conflict: 'vault_id_mismatch',
            remoteVaultId: currentLocal.vaultId,
            remoteKeyEpoch: currentLocal.keyEpoch,
            message: '检测到不同的密码库标识（vaultId 不匹配），如需覆盖请显式确认替换',
          };
        }

        const adopted = cloneEnvelope(nextIncoming);
        await this.persistEnvelopeAtomic(adopted);
        this.envelope = adopted;
        this.lockInternalSilent();
        await this.clearSealedMasterKeyFile();
        this.emitVaultUpdated(adopted);
        this.scheduleAutoBackupIfEnabled(adopted);
        return {
          ok: true,
          envelope: cloneEnvelope(adopted),
          merged: true,
          replaced: true,
        };
      }

      // Case 5: incoming keyEpoch older than local -> reject stale epoch
      if (nextIncoming.keyEpoch < currentLocal.keyEpoch) {
        return {
          ok: false,
          conflict: 'vault_key_epoch_stale',
          envelope: cloneEnvelope(currentLocal),
          message: `远端主密码纪元较旧（incoming=${nextIncoming.keyEpoch} < local=${currentLocal.keyEpoch}），请先拉取最新信封`,
        };
      }

      // Case 6: incoming keyEpoch newer than local -> master password rotated remotely
      if (nextIncoming.keyEpoch > currentLocal.keyEpoch) {
        const adopted = cloneEnvelope(nextIncoming);
        await this.persistEnvelopeAtomic(adopted);
        this.envelope = adopted;
        this.lockInternalSilent();
        await this.clearSealedMasterKeyFile();
        this.emitVaultUpdated(adopted);
        this.scheduleAutoBackupIfEnabled(adopted);
        return {
          ok: true,
          envelope: cloneEnvelope(adopted),
          merged: true,
          replaced: false,
        };
      }

      // Case 7: same vaultId and same keyEpoch -> verify KDF + keyCheck consistency, then pure ciphertext LWW merge
      if (
        nextIncoming.kdf.salt !== currentLocal.kdf.salt ||
        nextIncoming.kdf.iterations !== currentLocal.kdf.iterations
      ) {
        return {
          ok: false,
          error: 'invalid_envelope',
          message: '相同密钥纪元下的 KDF 参数不一致，已拒绝合并',
        };
      }

      const localMap = new Map<string, VaultEncryptedEntry>();
      for (const entry of currentLocal.entries) {
        localMap.set(entry.id, entry);
      }
      const incomingMap = new Map<string, VaultEncryptedEntry>();
      for (const entry of nextIncoming.entries) {
        incomingMap.set(entry.id, entry);
      }

      const allIds = Array.from(new Set([...localMap.keys(), ...incomingMap.keys()])).sort();
      if (allIds.length > VAULT_MAX_ENTRIES) {
        return {
          ok: false,
          error: 'invalid_envelope',
          message: `合并后条目数超过上限（${VAULT_MAX_ENTRIES} 条）`,
        };
      }
      const mergedEntries: VaultEncryptedEntry[] = [];
      let localChanged = false;

      for (const id of allIds) {
        const localEntry = localMap.get(id);
        const incomingEntry = incomingMap.get(id);
        if (localEntry && !incomingEntry) {
          mergedEntries.push(cloneEncryptedEntry(localEntry));
        } else if (!localEntry && incomingEntry) {
          mergedEntries.push(cloneEncryptedEntry(incomingEntry));
          localChanged = true;
        } else if (localEntry && incomingEntry) {
          const winner = pickWinningEncryptedEntry(localEntry, incomingEntry);
          mergedEntries.push(cloneEncryptedEntry(winner));
          if (!areEncryptedEntriesEqual(winner, localEntry)) {
            localChanged = true;
          }
        }
      }

      if (!localChanged) {
        return {
          ok: true,
          envelope: cloneEnvelope(currentLocal),
          merged: false,
          replaced: false,
        };
      }

      const mergedEnvelope: VaultEnvelope = {
        schemaVersion: VAULT_SCHEMA_VERSION,
        vaultId: currentLocal.vaultId,
        keyEpoch: currentLocal.keyEpoch,
        revision: Math.max(currentLocal.revision, nextIncoming.revision) + 1,
        updatedAt: Math.max(currentLocal.updatedAt, nextIncoming.updatedAt, this.now()),
        kdf: {
          alg: currentLocal.kdf.alg,
          iterations: currentLocal.kdf.iterations,
          salt: currentLocal.kdf.salt,
        },
        keyCheck: {
          iv: currentLocal.keyCheck.iv,
          ciphertext: currentLocal.keyCheck.ciphertext,
        },
        entries: mergedEntries,
      };

      await this.persistEnvelopeAtomic(mergedEnvelope);
      this.envelope = mergedEnvelope;
      this.emitVaultUpdated(mergedEnvelope);
      this.scheduleAutoBackupIfEnabled(mergedEnvelope);
      return {
        ok: true,
        envelope: cloneEnvelope(mergedEnvelope),
        merged: true,
        replaced: false,
      };
    });
  }

  async updateBackupConfig(rawInput: VaultUpdateBackupConfigInput): Promise<VaultStatusSnapshot> {
    const parsed = VaultUpdateBackupConfigInputSchema.parse(rawInput);
    return this.enqueueBackup(async () => {
      if (this.disposed) {
        throw new Error('密码库服务已关闭');
      }
      const nextDirPath =
        parsed.dirPath !== undefined
          ? parsed.dirPath === null
            ? null
            : parsed.dirPath.trim().length > 0
              ? parsed.dirPath.trim()
              : null
          : this.backupConfig.dirPath;
      let nextEnabled =
        parsed.enabled !== undefined ? parsed.enabled : this.backupConfig.enabled;
      if (nextDirPath === null && parsed.enabled === undefined) {
        nextEnabled = false;
      }
      if (nextEnabled && nextDirPath === null) {
        throw new Error('请先选择备份目录后再启用自动滚动密文备份');
      }
      const nextMaxSnapshots = parsed.maxSnapshots ?? this.backupConfig.maxSnapshots;
      const dirChanged = nextDirPath !== this.backupConfig.dirPath;
      const nextConfig: VaultAutoBackupConfig = VaultAutoBackupConfigSchema.parse({
        enabled: nextEnabled,
        dirPath: nextDirPath,
        maxSnapshots: nextMaxSnapshots,
        lastBackupAt: dirChanged ? null : this.backupConfig.lastBackupAt,
        lastBackupError:
          dirChanged || !nextEnabled ? null : this.backupConfig.lastBackupError,
      });

      await this.persistBackupConfigAtomic(nextConfig);
      this.backupConfig = nextConfig;
      this.emitStatusChanged();

      if (nextConfig.enabled && nextConfig.dirPath && this.envelope !== null) {
        this.scheduleAutoBackupIfEnabled(this.envelope);
      }

      return this.getStatus();
    });
  }

  async runBackupNow(): Promise<{
    readonly latestPath: string;
    readonly snapshotPath: string;
    readonly status: VaultStatusSnapshot;
  }> {
    return this.enqueueBackup(async () => {
      if (this.disposed) {
        throw new Error('密码库服务已关闭');
      }
      const currentEnvelope = this.envelope;
      if (!currentEnvelope) {
        throw new Error('密码库尚未初始化，无法执行加密备份');
      }
      const dirPath = this.backupConfig.dirPath;
      if (!dirPath) {
        throw new Error('请先选择自动备份目录');
      }
      try {
        const result = await this.performEncryptedBackup(
          cloneEnvelope(currentEnvelope),
          dirPath,
          this.backupConfig.maxSnapshots,
        );
        const nextConfig: VaultAutoBackupConfig = {
          ...this.backupConfig,
          lastBackupAt: this.now(),
          lastBackupError: null,
        };
        await this.persistBackupConfigAtomic(nextConfig);
        this.backupConfig = nextConfig;
        this.emitStatusChanged();
        return {
          latestPath: result.latestPath,
          snapshotPath: result.snapshotPath,
          status: this.getStatus(),
        };
      } catch (err: unknown) {
        const message = formatBackupError(err);
        const nextConfig: VaultAutoBackupConfig = {
          ...this.backupConfig,
          lastBackupError: message,
        };
        this.backupConfig = nextConfig;
        await this.persistBackupConfigAtomic(nextConfig).catch(() => undefined);
        this.emitStatusChanged();
        throw new Error(message);
      }
    });
  }

  copySecretWithAutoClear(
    text: string,
    ttlMs: number = VAULT_DEFAULT_CLIPBOARD_CLEAR_MS,
  ): { readonly clearAfterMs: number } {
    if (this.disposed) {
      throw new Error('密码库服务已关闭');
    }
    if (typeof text !== 'string' || text.length === 0) {
      throw new Error('复制内容不能为空');
    }
    const clampedTtlMs = Math.max(
      1_000,
      Math.min(VAULT_MAX_CLIPBOARD_CLEAR_MS, Math.floor(ttlMs)),
    );

    this.clearClipboardAutoClearTimerOnly();
    const secretDigest = sha256Digest(text);
    this.concealedClipboardSecretHash = secretDigest;
    try {
      this.clipboard.writeText(text);
    } catch (err: unknown) {
      this.concealedClipboardSecretHash = null;
      throw err;
    }

    this.clipboardClearTimer = setTimeout(() => {
      this.clipboardClearTimer = null;
      this.clearClipboardIfMatches(secretDigest);
    }, clampedTtlMs);
    this.clipboardClearTimer.unref();

    return { clearAfterMs: clampedTtlMs };
  }

  /**
   * Returns true when `text` matches an active password copied from this vault that has not yet
   * expired, allowing MobileCompanionServer to suppress clipboard sync / SSE leakage.
   */
  isClipboardTextConcealed(text: string): boolean {
    const activeHash = this.concealedClipboardSecretHash;
    if (!activeHash || text.length === 0) {
      return false;
    }
    const candidate = sha256Digest(text);
    return candidate.length === activeHash.length && timingSafeEqual(candidate, activeHash);
  }

  dispose(): void {
    this.disposed = true;
    this.clearAutoLockTimer();
    if (this.masterKey !== null) {
      this.masterKey.fill(0);
      this.masterKey = null;
    }
    this.lockAt = null;
    this.clearClipboardAutoClearTimerOnly();
    if (this.concealedClipboardSecretHash !== null) {
      this.clearClipboardIfMatches(this.concealedClipboardSecretHash);
    }
  }

  private clearClipboardAutoClearTimerOnly(): void {
    if (this.clipboardClearTimer !== null) {
      clearTimeout(this.clipboardClearTimer);
      this.clipboardClearTimer = null;
    }
  }

  private clearClipboardIfMatches(expectedDigest: Buffer): void {
    if (this.concealedClipboardSecretHash !== expectedDigest) {
      return;
    }
    this.concealedClipboardSecretHash = null;
    try {
      const currentText = this.clipboard.readText();
      if (currentText.length === 0) {
        return;
      }
      const currentDigest = sha256Digest(currentText);
      if (
        currentDigest.length === expectedDigest.length &&
        timingSafeEqual(currentDigest, expectedDigest)
      ) {
        if (typeof this.clipboard.clear === 'function') {
          this.clipboard.clear();
        } else {
          this.clipboard.writeText('');
        }
      }
    } catch {
      // Best-effort clipboard scrub; ignore OS pasteboard errors
    }
  }

  private requireUnlocked(): { readonly envelope: VaultEnvelope; readonly masterKey: Buffer } {
    if (!this.envelope) {
      throw new VaultLockedError('密码库尚未初始化');
    }
    if (!this.masterKey) {
      throw new VaultLockedError('密码库已锁定，请先解锁');
    }
    return { envelope: this.envelope, masterKey: this.masterKey };
  }

  private replaceMasterKey(nextKey: Buffer): void {
    if (this.masterKey !== null && this.masterKey !== nextKey) {
      this.masterKey.fill(0);
    }
    this.masterKey = nextKey;
  }

  private lockInternalSilent(): void {
    this.clearAutoLockTimer();
    if (this.masterKey !== null) {
      this.masterKey.fill(0);
      this.masterKey = null;
    }
    this.lockAt = null;
  }

  private clearAutoLockTimer(): void {
    if (this.autoLockTimer !== null) {
      clearTimeout(this.autoLockTimer);
      this.autoLockTimer = null;
    }
  }

  private armAutoLockTimer(): void {
    this.clearAutoLockTimer();
    if (this.disposed || this.masterKey === null) {
      this.lockAt = null;
      return;
    }
    const delayMs = this.autoLockSeconds * 1000;
    this.lockAt = this.now() + delayMs;
    this.autoLockTimer = setTimeout(() => {
      this.autoLockTimer = null;
      this.lock();
    }, delayMs);
    this.autoLockTimer.unref();
  }

  private decryptEntryPayload(
    masterKey: Buffer,
    envelope: VaultEnvelope,
    encryptedEntry: VaultEncryptedEntry,
  ): VaultEntryPayload {
    const plainBuf = decryptVaultBytes(
      masterKey,
      encryptedEntry.iv,
      encryptedEntry.ciphertext,
      buildVaultEntryAad(envelope.vaultId, envelope.keyEpoch, encryptedEntry.id),
    );
    try {
      const parsedJson: unknown = JSON.parse(plainBuf.toString('utf8'));
      const validated = VaultEntryPayloadSchema.parse(parsedJson);
      if (validated.id !== encryptedEntry.id) {
        throw new Error(`条目 ID 不一致: ${encryptedEntry.id}`);
      }
      return validated;
    } finally {
      plainBuf.fill(0);
    }
  }

  private validateEnvelopeCryptoParams(envelope: VaultEnvelope): string | null {
    if (envelope.kdf.iterations < this.minIterations) {
      return `KDF 迭代次数低于安全下限（要求 >= ${this.minIterations}）`;
    }
    if (envelope.kdf.iterations > VAULT_MAX_KDF_ITERATIONS) {
      return `KDF 迭代次数超过安全上限（<= ${VAULT_MAX_KDF_ITERATIONS}）`;
    }
    const salt = decodeStrictBase64(envelope.kdf.salt);
    if (!salt || salt.length !== VAULT_SALT_BYTES) {
      return 'KDF 盐值格式无效（必须为 32 字节标准 Base64）';
    }
    const checkIv = decodeStrictBase64(envelope.keyCheck.iv);
    if (!checkIv || checkIv.length !== VAULT_IV_BYTES) {
      return 'keyCheck IV 格式或长度无效';
    }
    const checkCipher = decodeStrictBase64(envelope.keyCheck.ciphertext);
    if (!checkCipher || checkCipher.length < VAULT_GCM_TAG_BYTES) {
      return 'keyCheck 密文格式或长度无效';
    }
    const seenIds = new Set<string>();
    for (const entry of envelope.entries) {
      const entryParsed = VaultEncryptedEntrySchema.safeParse(entry);
      if (!entryParsed.success) {
        return entryParsed.error.issues[0]?.message ?? '条目格式无效';
      }
      if (seenIds.has(entry.id)) {
        return `信封存在重复条目 ID: ${entry.id}`;
      }
      seenIds.add(entry.id);
      if (entry.deletedAt === null) {
        const entryIv = decodeStrictBase64(entry.iv);
        if (!entryIv || entryIv.length !== VAULT_IV_BYTES) {
          return `条目 ${entry.id} 的 IV 格式或长度无效`;
        }
        const entryCipher = decodeStrictBase64(entry.ciphertext);
        if (!entryCipher || entryCipher.length < VAULT_GCM_TAG_BYTES) {
          return `条目 ${entry.id} 的密文格式或长度无效`;
        }
      }
    }
    return null;
  }

  private loadEnvelopeSync(): void {
    let raw: string;
    try {
      raw = readFileSync(this.vaultFilePath, 'utf8');
    } catch (err: unknown) {
      this.envelope = null;
      if (isNodeErrno(err) && err.code === 'ENOENT') {
        this.loadCorruptError = null;
      } else {
        this.loadCorruptError = err instanceof Error ? err.message : '无法读取磁盘文件';
      }
      return;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      this.envelope = null;
      this.loadCorruptError = 'JSON 格式损坏';
      return;
    }
    const parsed = VaultEnvelopeSchema.safeParse(parsedJson);
    if (!parsed.success) {
      this.envelope = null;
      this.loadCorruptError = parsed.error.issues[0]?.message ?? '信封结构校验失败';
      return;
    }
    const cryptoErr = this.validateEnvelopeCryptoParams(parsed.data);
    if (cryptoErr !== null) {
      this.envelope = null;
      this.loadCorruptError = cryptoErr;
      return;
    }
    this.loadCorruptError = null;
    this.envelope = cloneEnvelope(parsed.data);
  }

  private loadSealedMetaSync(): void {
    let raw: string;
    try {
      raw = readFileSync(this.sealedMkPath, 'utf8');
    } catch {
      this.sealedMeta = null;
      return;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      this.sealedMeta = null;
      void unlink(this.sealedMkPath).catch(() => undefined);
      return;
    }
    const parsed = SealedMasterKeyFileSchema.safeParse(parsedJson);
    if (!parsed.success) {
      this.sealedMeta = null;
      void unlink(this.sealedMkPath).catch(() => undefined);
      return;
    }
    if (
      !this.envelope ||
      parsed.data.vaultId !== this.envelope.vaultId ||
      parsed.data.keyEpoch !== this.envelope.keyEpoch
    ) {
      this.sealedMeta = null;
      void unlink(this.sealedMkPath).catch(() => undefined);
      return;
    }
    this.sealedMeta = {
      vaultId: parsed.data.vaultId,
      keyEpoch: parsed.data.keyEpoch,
    };
  }

  private loadBackupConfigSync(): void {
    let raw: string;
    try {
      raw = readFileSync(this.backupConfigFilePath, 'utf8');
    } catch {
      this.backupConfig = createDefaultVaultAutoBackupConfig();
      return;
    }
    try {
      const parsedJson: unknown = JSON.parse(raw);
      const parsed = VaultAutoBackupConfigSchema.safeParse(parsedJson);
      if (parsed.success) {
        this.backupConfig = parsed.data;
        return;
      }
    } catch {
      // Corrupt backup config falls back cleanly to disabled defaults
    }
    this.backupConfig = createDefaultVaultAutoBackupConfig();
  }

  private async persistBackupConfigAtomic(config: VaultAutoBackupConfig): Promise<void> {
    const payload = `${JSON.stringify(config, null, 2)}\n`;
    await writeFileAtomic0600(this.backupConfigFilePath, payload);
  }

  private scheduleAutoBackupIfEnabled(envelopeSnapshot: VaultEnvelope): void {
    if (this.disposed || !this.backupConfig.enabled || !this.backupConfig.dirPath) {
      return;
    }
    const frozenEnvelope = cloneEnvelope(envelopeSnapshot);
    void this.enqueueBackup(async () => {
      if (this.disposed || !this.backupConfig.enabled || !this.backupConfig.dirPath) {
        return;
      }
      const dirPath = this.backupConfig.dirPath;
      const maxSnapshots = this.backupConfig.maxSnapshots;
      try {
        await this.performEncryptedBackup(frozenEnvelope, dirPath, maxSnapshots);
        const nextConfig: VaultAutoBackupConfig = {
          ...this.backupConfig,
          lastBackupAt: this.now(),
          lastBackupError: null,
        };
        this.backupConfig = nextConfig;
        await this.persistBackupConfigAtomic(nextConfig).catch(() => undefined);
        this.emitStatusChanged();
      } catch (err: unknown) {
        // Soft-fail on backup IO errors: record status and notify UI, NEVER break primary vault write
        const nextConfig: VaultAutoBackupConfig = {
          ...this.backupConfig,
          lastBackupError: formatBackupError(err),
        };
        this.backupConfig = nextConfig;
        await this.persistBackupConfigAtomic(nextConfig).catch(() => undefined);
        this.emitStatusChanged();
      }
    }).catch(() => undefined);
  }

  private async performEncryptedBackup(
    envelope: VaultEnvelope,
    dirPath: string,
    maxSnapshots: number,
  ): Promise<{ readonly latestPath: string; readonly snapshotPath: string }> {
    await mkdir(dirPath, { recursive: true });
    const dirInfo = await stat(dirPath);
    if (!dirInfo.isDirectory()) {
      throw new Error('备份目标路径不是有效目录');
    }

    // Strictly ciphertext VaultEnvelope JSON — zero plaintext secrets
    const payload = `${JSON.stringify(envelope, null, 2)}\n`;
    const latestPath = join(dirPath, PASSWORD_VAULT_BACKUP_LATEST_FILENAME);
    await writeFileAtomic0600(latestPath, payload);

    const existingNames = new Set(await readdir(dirPath));
    const stamp = formatBackupTimestamp(this.now());
    const basePrefix = `spacefold-vault-${stamp}-r${envelope.revision}`;
    let snapshotName = `${basePrefix}.sfvault`;
    let suffix = 2;
    while (existingNames.has(snapshotName) && suffix <= 100) {
      snapshotName = `${basePrefix}-${suffix}.sfvault`;
      suffix += 1;
    }
    const snapshotPath = join(dirPath, snapshotName);
    await writeFileAtomic0600(snapshotPath, payload);

    // Prune oldest rolling snapshots beyond maxSnapshots (never touches latest or unrelated files)
    const dirEntries = await readdir(dirPath);
    const snapshots: ParsedSnapshotName[] = [];
    for (const fileName of dirEntries) {
      const parsed = parseSnapshotFileName(fileName);
      if (parsed) {
        snapshots.push(parsed);
      }
    }
    if (snapshots.length > maxSnapshots) {
      snapshots.sort((a, b) => {
        if (a.stamp !== b.stamp) {
          return a.stamp < b.stamp ? -1 : 1;
        }
        if (a.revision !== b.revision) {
          return a.revision - b.revision;
        }
        if (a.sequence !== b.sequence) {
          return a.sequence - b.sequence;
        }
        return a.fileName.localeCompare(b.fileName);
      });
      const excessCount = snapshots.length - maxSnapshots;
      for (let i = 0; i < excessCount; i += 1) {
        const victim = snapshots[i];
        if (victim) {
          await unlink(join(dirPath, victim.fileName)).catch(() => undefined);
        }
      }
    }

    return { latestPath, snapshotPath };
  }

  private async persistEnvelopeAtomic(envelope: VaultEnvelope): Promise<void> {
    await mkdir(dirname(this.vaultFilePath), { recursive: true });
    const tmpPath = `${this.vaultFilePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
    const payload = `${JSON.stringify(envelope, null, 2)}\n`;
    try {
      await writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
      await chmod(tmpPath, 0o600);
      await rename(tmpPath, this.vaultFilePath);
    } catch (err: unknown) {
      await unlink(tmpPath).catch(() => undefined);
      throw err;
    }
  }

  private async sealMasterKeyAtomic(
    masterKey: Buffer,
    vaultId: string,
    keyEpoch: number,
  ): Promise<void> {
    if (!this.safeStorage || !this.safeStorage.isEncryptionAvailable()) {
      throw new Error('系统安全钥匙串（safeStorage）当前不可用，拒绝明文封存主密钥');
    }
    const innerPayload = JSON.stringify({
      version: 1 as const,
      vaultId,
      keyEpoch,
      masterKeyB64: masterKey.toString('base64'),
    });
    const encrypted = this.safeStorage.encryptString(innerPayload);
    const outerRecord = {
      version: 1 as const,
      mode: 'safeStorage' as const,
      vaultId,
      keyEpoch,
      data: encrypted.toString('base64'),
    };
    await mkdir(dirname(this.sealedMkPath), { recursive: true });
    const tmpPath = `${this.sealedMkPath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
    const payload = `${JSON.stringify(outerRecord)}\n`;
    try {
      await writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
      await chmod(tmpPath, 0o600);
      await rename(tmpPath, this.sealedMkPath);
      this.sealedMeta = { vaultId, keyEpoch };
    } catch (err: unknown) {
      await unlink(tmpPath).catch(() => undefined);
      throw err;
    }
  }

  private async clearSealedMasterKeyFile(): Promise<void> {
    this.sealedMeta = null;
    await unlink(this.sealedMkPath).catch((err: unknown) => {
      if (!isNodeErrno(err) || err.code !== 'ENOENT') {
        // Ignore best-effort cleanup errors if file already gone
      }
    });
  }

  private emitStatusChanged(): void {
    if (this.disposed) {
      return;
    }
    try {
      this.onEvent?.({
        type: 'vault_status_changed',
        status: this.getStatus(),
      });
    } catch {
      // Isolate event listener errors
    }
  }

  private emitVaultUpdated(envelope: VaultEnvelope): void {
    if (this.disposed) {
      return;
    }
    const meta: VaultUpdatedMeta = {
      vaultId: envelope.vaultId,
      keyEpoch: envelope.keyEpoch,
      revision: envelope.revision,
      updatedAt: envelope.updatedAt,
    };
    try {
      this.onVaultUpdated?.(meta);
    } catch {
      // Isolate companion SSE broadcast errors
    }
    try {
      this.onEvent?.({
        type: 'vault_updated',
        meta,
        status: this.getStatus(),
      });
    } catch {
      // Isolate renderer event errors
    }
  }

  private enqueueMutation<T>(task: () => Promise<T>): Promise<T> {
    const run = this.mutationQueue.then(task, task);
    this.mutationQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private enqueueBackup<T>(task: () => Promise<T>): Promise<T> {
    const run = this.backupQueue.then(task, task);
    this.backupQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }
}
