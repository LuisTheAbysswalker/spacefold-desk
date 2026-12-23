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
  VAULT_HANDOFF_DEFAULT_TTL_MS,
  VAULT_HANDOFF_MAX_TTL_MS,
  VAULT_HANDOFF_MIN_TTL_MS,
  VAULT_IV_BYTES,
  VAULT_KEY_BYTES,
  VAULT_KEY_CHECK_PLAINTEXT,
  VAULT_KDF_ALG,
  VAULT_MAX_CLIPBOARD_CLEAR_MS,
  VAULT_MAX_ENTRIES,
  VAULT_MAX_KDF_ITERATIONS,
  VAULT_MIN_KDF_ITERATIONS,
  VAULT_RECOVERY_KEY_BYTES,
  VAULT_SALT_BYTES,
  VAULT_SCHEMA_VERSION,
  VaultAutoBackupConfigSchema,
  VaultChangeMasterPasswordInputSchema,
  VaultCreateInputSchema,
  VaultEncryptedEntrySchema,
  VaultEntryPayloadSchema,
  VaultEnvelopeSchema,
  VaultIdSchema,
  VaultNewMasterPasswordSchema,
  VaultResetWithTouchIdInputSchema,
  VaultUnlockPasswordSchema,
  VaultUpdateBackupConfigInputSchema,
  VaultUpsertEntryInputSchema,
  areRecoverySlotsEqual,
  buildVaultRecoveryAad,
  buildVaultRecoveryQrUri,
  createDefaultVaultAutoBackupConfig,
  formatVaultRecoveryKey,
  normalizeVaultRecoveryKey,
  type VaultAutoBackupConfig,
  type VaultClaimUnlockHandoffResult,
  type VaultCreateInput,
  type VaultEncryptedEntry,
  type VaultEntryPayload,
  type VaultEnvelope,
  type VaultPushEvent,
  type VaultRecoverySlot,
  type VaultResetWithTouchIdInput,
  type VaultStatusSnapshot,
  type VaultSyncResult,
  type VaultUpdateBackupConfigInput,
  type VaultUpdatedMeta,
  type VaultUpsertEntryInput,
} from '../../shared/vault-types';
import {
  encodeBase32Bytes,
  generateTotpCode,
  isValidBase32Secret,
} from '../../shared/vault-totp';
import type { SafeStorageLike } from './preferences';

export { buildVaultRecoveryAad };

export const PASSWORD_VAULT_FILENAME = 'password-vault.enc.json';
export const PASSWORD_VAULT_SEALED_MK_FILENAME = 'password-vault-mk.enc';
export const PASSWORD_VAULT_RECOVERY_TOTP_FILENAME = 'password-vault-recovery-totp.enc';
export const PASSWORD_VAULT_BACKUP_CONFIG_FILENAME = 'password-vault-backup-config.json';
export const PASSWORD_VAULT_BACKUP_LATEST_FILENAME = 'spacefold-vault-latest.sfvault';
export const DEFAULT_TOUCH_ID_PROMPT_REASON = '解锁 Spacefold 密码库';
export const DEFAULT_TOUCH_ID_RESET_PROMPT_REASON = '验证身份以重设 Spacefold 密码库主密码';
export const DEFAULT_TOUCH_ID_DISABLE_TOTP_PROMPT_REASON = '验证身份以解绑 Spacefold 密码库恢复动态码';

const RECOVERY_TOTP_SECRET_BYTES = 20;
const RECOVERY_TOTP_MAX_FAILURES = 5;
const RECOVERY_TOTP_LOCKOUT_MS = 5 * 60 * 1000;
const RECOVERY_TOTP_PERIOD_SECONDS = 30;
const RECOVERY_TOTP_DIGITS = 6 as const;
const RECOVERY_TOTP_ALGORITHM = 'SHA1' as const;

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

const SealedRecoveryTotpFileSchema = z.object({
  version: z.literal(1),
  mode: z.literal('safeStorage'),
  vaultId: VaultIdSchema,
  createdAt: z.number().int().nonnegative(),
  data: z.string().min(1),
});

const SealedRecoveryTotpInnerSchema = z.object({
  version: z.literal(1),
  mode: z.literal('safeStorage'),
  vaultId: VaultIdSchema,
  secret: z.string().min(16).max(256),
  createdAt: z.number().int().nonnegative(),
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

export function buildVaultHandoffAad(
  vaultId: string,
  keyEpoch: number,
  sessionId: string,
): string {
  return `spacefold-vault-handoff:v1:${vaultId}:${keyEpoch}:${sessionId}`;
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

function cloneRecoverySlot(
  slot: VaultRecoverySlot | null | undefined,
): VaultRecoverySlot | null {
  if (!slot) {
    return null;
  }
  return {
    version: slot.version,
    createdAt: slot.createdAt,
    kdf: {
      alg: slot.kdf.alg,
      iterations: slot.kdf.iterations,
      salt: slot.kdf.salt,
    },
    wrappedMasterKey: {
      iv: slot.wrappedMasterKey.iv,
      ciphertext: slot.wrappedMasterKey.ciphertext,
    },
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
    recoverySlot: cloneRecoverySlot(envelope.recoverySlot),
    entries: envelope.entries.map(cloneEncryptedEntry),
  };
}

function pickWinningRecoverySlot(
  local: VaultEnvelope,
  incoming: VaultEnvelope,
): VaultRecoverySlot | null {
  const localSlot = local.recoverySlot ?? null;
  const incomingSlot = incoming.recoverySlot ?? null;
  if (areRecoverySlotsEqual(localSlot, incomingSlot)) {
    return cloneRecoverySlot(localSlot);
  }
  if (localSlot !== null && incomingSlot !== null) {
    if (incomingSlot.createdAt !== localSlot.createdAt) {
      return cloneRecoverySlot(
        incomingSlot.createdAt > localSlot.createdAt ? incomingSlot : localSlot,
      );
    }
    if (incomingSlot.wrappedMasterKey.iv !== localSlot.wrappedMasterKey.iv) {
      return cloneRecoverySlot(
        incomingSlot.wrappedMasterKey.iv > localSlot.wrappedMasterKey.iv
          ? incomingSlot
          : localSlot,
      );
    }
    return cloneRecoverySlot(
      incomingSlot.wrappedMasterKey.ciphertext > localSlot.wrappedMasterKey.ciphertext
        ? incomingSlot
        : localSlot,
    );
  }
  if (incoming.updatedAt !== local.updatedAt) {
    return cloneRecoverySlot(incoming.updatedAt > local.updatedAt ? incomingSlot : localSlot);
  }
  if (incoming.revision !== local.revision) {
    return cloneRecoverySlot(incoming.revision > local.revision ? incomingSlot : localSlot);
  }
  return cloneRecoverySlot(localSlot ?? incomingSlot);
}

export type MergeVaultEnvelopesResult =
  | {
      readonly ok: true;
      readonly envelope: VaultEnvelope;
      readonly changed: boolean;
      readonly epochUpgraded: boolean;
    }
  | {
      readonly ok: false;
      readonly message: string;
    };

/**
 * Deterministic pure-ciphertext LWW merge for two validated envelopes sharing the same `vaultId`
 * with `incoming.keyEpoch >= local.keyEpoch`.
 */
export function mergeVaultEnvelopes(
  local: VaultEnvelope,
  incoming: VaultEnvelope,
  nowMs: number,
): MergeVaultEnvelopesResult {
  if (incoming.keyEpoch > local.keyEpoch) {
    return {
      ok: true,
      envelope: {
        ...cloneEnvelope(incoming),
        recoverySlot: cloneRecoverySlot(incoming.recoverySlot ?? null),
      },
      changed: true,
      epochUpgraded: true,
    };
  }

  if (
    incoming.kdf.salt !== local.kdf.salt ||
    incoming.kdf.iterations !== local.kdf.iterations
  ) {
    return {
      ok: false,
      message: '相同密钥纪元下的 KDF 参数不一致，已拒绝合并',
    };
  }

  const localMap = new Map<string, VaultEncryptedEntry>();
  for (const entry of local.entries) {
    localMap.set(entry.id, entry);
  }
  const incomingMap = new Map<string, VaultEncryptedEntry>();
  for (const entry of incoming.entries) {
    incomingMap.set(entry.id, entry);
  }

  const allIds = Array.from(new Set([...localMap.keys(), ...incomingMap.keys()])).sort();
  if (allIds.length > VAULT_MAX_ENTRIES) {
    return {
      ok: false,
      message: `合并后条目数超过上限（${VAULT_MAX_ENTRIES} 条）`,
    };
  }

  const mergedEntries: VaultEncryptedEntry[] = [];
  let changed = false;

  for (const id of allIds) {
    const localEntry = localMap.get(id);
    const incomingEntry = incomingMap.get(id);
    if (localEntry && !incomingEntry) {
      mergedEntries.push(cloneEncryptedEntry(localEntry));
    } else if (!localEntry && incomingEntry) {
      mergedEntries.push(cloneEncryptedEntry(incomingEntry));
      changed = true;
    } else if (localEntry && incomingEntry) {
      const winner = pickWinningEncryptedEntry(localEntry, incomingEntry);
      mergedEntries.push(cloneEncryptedEntry(winner));
      if (!areEncryptedEntriesEqual(winner, localEntry)) {
        changed = true;
      }
    }
  }

  const mergedRecoverySlot = pickWinningRecoverySlot(local, incoming);
  if (!areRecoverySlotsEqual(mergedRecoverySlot, local.recoverySlot)) {
    changed = true;
  }

  if (!changed) {
    return {
      ok: true,
      envelope: cloneEnvelope(local),
      changed: false,
      epochUpgraded: false,
    };
  }

  return {
    ok: true,
    envelope: {
      schemaVersion: VAULT_SCHEMA_VERSION,
      vaultId: local.vaultId,
      keyEpoch: local.keyEpoch,
      revision: Math.max(local.revision, incoming.revision) + 1,
      updatedAt: Math.max(local.updatedAt, incoming.updatedAt, nowMs),
      kdf: {
        alg: local.kdf.alg,
        iterations: local.kdf.iterations,
        salt: local.kdf.salt,
      },
      keyCheck: {
        iv: local.keyCheck.iv,
        ciphertext: local.keyCheck.ciphertext,
      },
      recoverySlot: mergedRecoverySlot,
      entries: mergedEntries,
    },
    changed: true,
    epochUpgraded: false,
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
  private readonly recoveryTotpPath: string;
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
  private recoveryTotpMeta: { readonly vaultId: string; readonly createdAt: number } | null = null;
  private pendingRecoveryTotp: {
    readonly vaultId: string;
    readonly secret: string;
    readonly otpauthUri: string;
  } | null = null;
  private recoveryTotpFailureCount = 0;
  private recoveryTotpLockedUntilMs: number | null = null;
  private lastAcceptedRecoveryTotpStep: number | null = null;
  private backupConfig: VaultAutoBackupConfig = createDefaultVaultAutoBackupConfig();
  private touchIdPromptDepth = 0;
  private concealedClipboardSecretHash: Buffer | null = null;
  private clipboardClearTimer: ReturnType<typeof setTimeout> | null = null;
  private activeHandoff: {
    readonly sessionId: string;
    readonly vaultId: string;
    readonly keyEpoch: number;
    readonly iv: string;
    readonly ciphertext: string;
    readonly createdAt: number;
    readonly expiresAt: number;
  } | null = null;
  private handoffTimer: ReturnType<typeof setTimeout> | null = null;
  private mutationQueue: Promise<void> = Promise.resolve();
  private backupQueue: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(options: PasswordVaultServiceOptions) {
    this.vaultFilePath = join(options.userDataPath, PASSWORD_VAULT_FILENAME);
    this.sealedMkPath = join(options.userDataPath, PASSWORD_VAULT_SEALED_MK_FILENAME);
    this.recoveryTotpPath = join(options.userDataPath, PASSWORD_VAULT_RECOVERY_TOTP_FILENAME);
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
    this.loadRecoveryTotpMetaSync();
    this.loadBackupConfigSync();
  }

  get envelopePath(): string {
    return this.vaultFilePath;
  }

  get sealedMasterKeyPath(): string {
    return this.sealedMkPath;
  }

  get recoveryTotpFilePath(): string {
    return this.recoveryTotpPath;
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

  private isSafeStorageAvailable(): boolean {
    if (!this.safeStorage) {
      return false;
    }
    try {
      return this.safeStorage.isEncryptionAvailable() === true;
    } catch {
      return false;
    }
  }

  isTouchIdAvailable(): boolean {
    if (!this.isSafeStorageAvailable()) {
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

  private hasValidRecoveryTotpForCurrentEnvelope(): boolean {
    if (!this.envelope || !this.recoveryTotpMeta) {
      return false;
    }
    return this.recoveryTotpMeta.vaultId === this.envelope.vaultId;
  }

  getStatus(): VaultStatusSnapshot {
    const env = this.envelope;
    const activeCount = env ? env.entries.filter((entry) => entry.deletedAt === null).length : 0;
    const touchIdAvailable = this.isTouchIdAvailable();
    const biometricSealed = this.hasValidSealedMkForCurrentEnvelope();
    const recoverySlot = env?.recoverySlot ?? null;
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
      hasRecoveryKey: recoverySlot !== null,
      recoveryKeyCreatedAt: recoverySlot ? recoverySlot.createdAt : null,
      recoveryTotpBound: this.hasValidRecoveryTotpForCurrentEnvelope(),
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
          recoverySlot: null,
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

    const candidateKey = await this.readAndUnsealMasterKey(snapshot);

    this.replaceMasterKey(candidateKey);
    this.armAutoLockTimer();
    this.emitStatusChanged();
    return this.getStatus();
  }

  lock(): VaultStatusSnapshot {
    const wasUnlocked = this.masterKey !== null;
    this.lockInternalSilent();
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
    options?: { readonly generateNewRecoveryKey?: false },
  ): Promise<VaultStatusSnapshot>;
  async changeMasterPassword(
    rawCurrentPassword: string,
    rawNewPassword: string,
    options: { readonly generateNewRecoveryKey: true },
  ): Promise<{
    readonly status: VaultStatusSnapshot;
    readonly recoveryKey: string;
    readonly qrUri: string;
  }>;
  async changeMasterPassword(
    rawCurrentPassword: string,
    rawNewPassword: string,
    options?: { readonly generateNewRecoveryKey?: boolean },
  ): Promise<
    | VaultStatusSnapshot
    | {
        readonly status: VaultStatusSnapshot;
        readonly recoveryKey: string;
        readonly qrUri: string;
      }
  > {
    const parsed = VaultChangeMasterPasswordInputSchema.parse({
      currentPassword: rawCurrentPassword,
      newPassword: rawNewPassword,
      generateNewRecoveryKey: options?.generateNewRecoveryKey === true,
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

      try {
        if (this.disposed || this.envelope !== envelope) {
          throw new Error('密码库状态已变更，请重试');
        }
        if (!verifyKeyCheckWithMasterKey(currentKey, envelope)) {
          throw new Error('当前主密码错误');
        }

        const rotated = await this.rotateEnvelopeMasterKey({
          envelope,
          currentKey,
          newPassword: parsed.newPassword,
          recoveryStrategy: parsed.generateNewRecoveryKey
            ? { mode: 'generate_new' }
            : { mode: 'clear' },
          touchIdSealPolicy: 'preserve_if_sealed',
        });

        if (parsed.generateNewRecoveryKey) {
          return {
            status: rotated.status,
            recoveryKey: rotated.recoveryKey!,
            qrUri: rotated.qrUri!,
          };
        }
        return rotated.status;
      } finally {
        currentKey.fill(0);
      }
    });
  }

  /**
   * Generates (or rotates) a 256-bit zero-knowledge Emergency Recovery Key, wraps the active
   * 32-byte masterKey into `envelope.recoverySlot`, persists atomically, and returns the
   * plaintext `recoveryKey` & `qrUri` ONCE ONLY.
   */
  async generateRecoveryKey(): Promise<{
    readonly recoveryKey: string;
    readonly qrUri: string;
    readonly createdAt: number;
    readonly status: VaultStatusSnapshot;
  }> {
    return this.enqueueMutation(async () => {
      if (this.disposed) {
        throw new Error('密码库服务已关闭');
      }
      const { envelope } = this.requireUnlocked();
      const rawKeyBytes = randomBytes(VAULT_RECOVERY_KEY_BYTES);
      let recoveryKey: string;
      let qrUri: string;
      try {
        recoveryKey = formatVaultRecoveryKey(rawKeyBytes);
        qrUri = buildVaultRecoveryQrUri(recoveryKey);
      } finally {
        rawKeyBytes.fill(0);
      }

      const recoverySalt = randomBytes(VAULT_SALT_BYTES).toString('base64');
      const recoveryWrappingKey = await deriveVaultMasterKey(
        recoveryKey,
        recoverySalt,
        this.defaultIterations,
      );

      try {
        if (this.disposed) {
          throw new Error('密码库服务已关闭');
        }
        if (!this.masterKey || this.envelope !== envelope) {
          throw new VaultLockedError('密码库已锁定或状态已变更，请重新解锁后生成恢复码');
        }

        const wrappedMasterKey = encryptVaultBytes(
          recoveryWrappingKey,
          this.masterKey,
          buildVaultRecoveryAad(envelope.vaultId, envelope.keyEpoch),
        );
        const nowMs = this.now();
        const createdAt = Math.max(nowMs, (envelope.recoverySlot?.createdAt ?? 0) + 1);
        const recoverySlot: VaultRecoverySlot = {
          version: 1,
          createdAt,
          kdf: {
            alg: VAULT_KDF_ALG,
            iterations: this.defaultIterations,
            salt: recoverySalt,
          },
          wrappedMasterKey,
        };

        const nextEnvelope: VaultEnvelope = {
          ...cloneEnvelope(envelope),
          revision: envelope.revision + 1,
          updatedAt: Math.max(envelope.updatedAt + 1, nowMs),
          recoverySlot,
        };

        await this.persistEnvelopeAtomic(nextEnvelope);
        this.envelope = nextEnvelope;
        this.armAutoLockTimer();
        this.emitVaultUpdated(nextEnvelope);
        this.scheduleAutoBackupIfEnabled(nextEnvelope);
        return {
          recoveryKey,
          qrUri,
          createdAt,
          status: this.getStatus(),
        };
      } finally {
        recoveryWrappingKey.fill(0);
      }
    });
  }

  /**
   * Revokes the active Emergency Recovery Key by clearing `envelope.recoverySlot`.
   */
  async revokeRecoveryKey(): Promise<VaultStatusSnapshot> {
    return this.enqueueMutation(async () => {
      if (this.disposed) {
        throw new Error('密码库服务已关闭');
      }
      const { envelope } = this.requireUnlocked();
      if (envelope.recoverySlot === null) {
        this.armAutoLockTimer();
        return this.getStatus();
      }
      const nowMs = this.now();
      const nextEnvelope: VaultEnvelope = {
        ...cloneEnvelope(envelope),
        revision: envelope.revision + 1,
        updatedAt: Math.max(envelope.updatedAt + 1, nowMs),
        recoverySlot: null,
      };
      await this.persistEnvelopeAtomic(nextEnvelope);
      this.envelope = nextEnvelope;
      this.armAutoLockTimer();
      this.emitVaultUpdated(nextEnvelope);
      this.scheduleAutoBackupIfEnabled(nextEnvelope);
      return this.getStatus();
    });
  }

  /**
   * Forgotten-master-password recovery using the 256-bit Emergency Recovery Key (works while
   * locked or unlocked). Rotates to `keyEpoch + 1` and seamlessly re-wraps the new master key
   * with the SAME canonical recovery key under a fresh salt and next-epoch AAD.
   */
  async resetMasterPasswordWithRecoveryKey(
    rawRecoveryKey: string,
    rawNewPassword: string,
  ): Promise<VaultStatusSnapshot> {
    const newPassword = VaultNewMasterPasswordSchema.parse(rawNewPassword);
    const canonicalRecoveryKey = normalizeVaultRecoveryKey(rawRecoveryKey);
    if (!canonicalRecoveryKey) {
      throw new Error('应急恢复码格式无效，请检查 SFVK-... 字符或重新扫描恢复二维码');
    }

    return this.enqueueMutation(async () => {
      if (this.disposed) {
        throw new Error('密码库服务已关闭');
      }
      const envelope = this.envelope;
      if (!envelope) {
        throw new Error('密码库尚未初始化');
      }
      const recoverySlot = envelope.recoverySlot;
      if (!recoverySlot) {
        throw new Error('当前密码库未配置应急恢复码，无法通过恢复码重设主密码');
      }
      const validationErr = this.validateEnvelopeCryptoParams(envelope);
      if (validationErr) {
        throw new Error(validationErr);
      }

      const recoveryWrappingKey = await deriveVaultMasterKey(
        canonicalRecoveryKey,
        recoverySlot.kdf.salt,
        recoverySlot.kdf.iterations,
      );
      let recoveredMasterKey: Buffer | null = null;
      try {
        if (this.disposed || this.envelope !== envelope) {
          throw new Error('密码库状态已变更，请重试');
        }
        try {
          recoveredMasterKey = decryptVaultBytes(
            recoveryWrappingKey,
            recoverySlot.wrappedMasterKey.iv,
            recoverySlot.wrappedMasterKey.ciphertext,
            buildVaultRecoveryAad(envelope.vaultId, envelope.keyEpoch),
          );
        } catch {
          throw new Error('应急恢复码错误或完整性校验失败');
        }
        if (recoveredMasterKey.length !== VAULT_KEY_BYTES) {
          throw new Error('应急恢复槽解密出的主密钥长度异常');
        }
        if (!verifyKeyCheckWithMasterKey(recoveredMasterKey, envelope)) {
          throw new Error('应急恢复码主密钥校验失败，已拒绝重设');
        }

        const rotated = await this.rotateEnvelopeMasterKey({
          envelope,
          currentKey: recoveredMasterKey,
          newPassword,
          recoveryStrategy: {
            mode: 'rewrap_same_key',
            canonicalRecoveryKey,
            previousCreatedAt: recoverySlot.createdAt,
          },
          touchIdSealPolicy: 'preserve_if_sealed',
        });
        return rotated.status;
      } finally {
        recoveryWrappingKey.fill(0);
        recoveredMasterKey?.fill(0);
      }
    });
  }

  /**
   * Begins local Authy/TOTP 2FA guard binding (in-memory pending secret only; cleared on lock/dispose).
   */
  beginRecoveryTotpSetup(): { readonly secret: string; readonly otpauthUri: string } {
    if (this.disposed) {
      throw new Error('密码库服务已关闭');
    }
    const { envelope } = this.requireUnlocked();
    if (!this.isSafeStorageAvailable()) {
      throw new Error('系统安全钥匙串（safeStorage）当前不可用，无法绑定本机恢复动态码');
    }

    const rawSecret = randomBytes(RECOVERY_TOTP_SECRET_BYTES);
    let secret: string;
    try {
      secret = encodeBase32Bytes(rawSecret);
    } finally {
      rawSecret.fill(0);
    }

    const otpauthUri = `otpauth://totp/Spacefold%20Vault:Master%20Recovery?secret=${secret}&issuer=Spacefold%20Vault&algorithm=${RECOVERY_TOTP_ALGORITHM}&digits=${RECOVERY_TOTP_DIGITS}&period=${RECOVERY_TOTP_PERIOD_SECONDS}`;
    this.pendingRecoveryTotp = {
      vaultId: envelope.vaultId,
      secret,
      otpauthUri,
    };
    this.armAutoLockTimer();
    return { secret, otpauthUri };
  }

  /**
   * Verifies a 6-digit Authy/TOTP code (±1 step tolerance, constant-time compare) and seals the
   * recovery TOTP secret into macOS Keychain via `safeStorage` (`0600`, never stored in `.sfvault`).
   */
  async confirmRecoveryTotpSetup(rawCode: string): Promise<VaultStatusSnapshot> {
    return this.enqueueMutation(async () => {
      if (this.disposed) {
        throw new Error('密码库服务已关闭');
      }
      const { envelope } = this.requireUnlocked();
      if (!this.isSafeStorageAvailable()) {
        throw new Error('系统安全钥匙串（safeStorage）当前不可用，无法保存本机恢复动态码');
      }
      const pending = this.pendingRecoveryTotp;
      if (!pending || pending.vaultId !== envelope.vaultId) {
        throw new Error('尚未发起动态码绑定或会话已过期，请重新生成二维码');
      }
      const verified = this.verifyTotpCodeConstantTime(pending.secret, rawCode, this.now());
      if (!verified.valid) {
        throw new Error('动态码校验失败，请确认验证器时间已同步后重试');
      }

      const createdAt = this.now();
      await this.sealRecoveryTotpAtomic(envelope.vaultId, pending.secret, createdAt);
      this.pendingRecoveryTotp = null;
      this.resetRecoveryTotpVerifyState();
      this.armAutoLockTimer();
      this.emitStatusChanged();
      return this.getStatus();
    });
  }

  /**
   * Disables the local Authy/TOTP 2FA guard (requires unlocked; verifies TOTP code or Touch ID
   * fail-closed before deleting `password-vault-recovery-totp.enc`).
   */
  async disableRecoveryTotp(rawCode?: string): Promise<VaultStatusSnapshot> {
    return this.enqueueMutation(async () => {
      if (this.disposed) {
        throw new Error('密码库服务已关闭');
      }
      const { envelope } = this.requireUnlocked();
      this.pendingRecoveryTotp = null;

      if (!this.hasValidRecoveryTotpForCurrentEnvelope()) {
        await this.clearRecoveryTotpFile();
        this.resetRecoveryTotpVerifyState();
        this.armAutoLockTimer();
        this.emitStatusChanged();
        return this.getStatus();
      }

      const trimmedCode = typeof rawCode === 'string' ? rawCode.trim() : '';
      if (trimmedCode.length > 0) {
        await this.verifyBoundRecoveryTotp(envelope.vaultId, trimmedCode);
      } else if (this.isTouchIdAvailable() && this.promptTouchIdFn) {
        this.touchIdPromptDepth += 1;
        try {
          await this.promptTouchIdFn(DEFAULT_TOUCH_ID_DISABLE_TOTP_PROMPT_REASON);
        } catch (err: unknown) {
          const detail =
            err instanceof Error && err.message.trim().length > 0 ? `：${err.message}` : '';
          throw new Error(`Touch ID 验证未通过或已取消${detail}`);
        } finally {
          this.touchIdPromptDepth = Math.max(0, this.touchIdPromptDepth - 1);
        }
        if (this.disposed) {
          throw new Error('密码库服务已关闭');
        }
        const postPrompt = this.requireUnlocked();
        if (postPrompt.envelope.vaultId !== envelope.vaultId) {
          throw new Error('密码库状态已变更，请重试');
        }
      } else {
        throw new Error('Touch ID 不可用，请提供当前 6 位动态码以解绑');
      }

      await this.clearRecoveryTotpFile();
      this.resetRecoveryTotpVerifyState();
      this.armAutoLockTimer();
      this.emitStatusChanged();
      return this.getStatus();
    });
  }

  /**
   * In-place forgotten-master-password reset via Touch ID (+ mandatory local Authy/TOTP gate
   * verified BEFORE prompting Touch ID whenever bound). Invalidates old `recoverySlot` unless
   * `generateNewRecoveryKey: true` is requested.
   */
  async resetMasterPasswordWithTouchId(rawInput: VaultResetWithTouchIdInput): Promise<{
    readonly status: VaultStatusSnapshot;
    readonly recoveryKey?: string;
    readonly qrUri?: string;
  }> {
    const parsed = VaultResetWithTouchIdInputSchema.parse(rawInput);
    return this.enqueueMutation(async () => {
      if (this.disposed) {
        throw new Error('密码库服务已关闭');
      }
      const envelope = this.envelope;
      if (!envelope) {
        throw new Error('密码库尚未初始化');
      }
      if (!this.isTouchIdAvailable()) {
        throw new Error('Touch ID 或系统安全钥匙串当前不可用，无法执行 Touch ID 原地重设');
      }
      if (!this.hasValidSealedMkForCurrentEnvelope()) {
        throw new Error('当前密码库未封存有效的 Touch ID 密钥，无法通过 Touch ID 原地重设主密码');
      }
      const validationErr = this.validateEnvelopeCryptoParams(envelope);
      if (validationErr) {
        throw new Error(validationErr);
      }

      // Mandatory TOTP 2FA verification BEFORE prompting Touch ID whenever bound
      if (this.hasValidRecoveryTotpForCurrentEnvelope()) {
        const totpCode = typeof parsed.totpCode === 'string' ? parsed.totpCode.trim() : '';
        if (totpCode.length === 0) {
          throw new Error('已启用本机动态码二次核验，请先输入 6 位 Authy / TOTP 动态码');
        }
        await this.verifyBoundRecoveryTotp(envelope.vaultId, totpCode);
      }

      const promptFn = this.promptTouchIdFn;
      if (!promptFn || !this.isSafeStorageAvailable()) {
        throw new Error('Touch ID 或系统安全钥匙串当前不可用');
      }

      this.touchIdPromptDepth += 1;
      try {
        await promptFn(DEFAULT_TOUCH_ID_RESET_PROMPT_REASON);
      } catch (err: unknown) {
        const detail =
          err instanceof Error && err.message.trim().length > 0 ? `：${err.message}` : '';
        throw new Error(`Touch ID 验证未通过或已取消${detail}`);
      } finally {
        this.touchIdPromptDepth = Math.max(0, this.touchIdPromptDepth - 1);
      }

      if (this.disposed || this.envelope !== envelope) {
        throw new Error('密码库状态已变更，请重试');
      }

      const currentMasterKey = await this.readAndUnsealMasterKey(envelope);
      try {
        const rotated = await this.rotateEnvelopeMasterKey({
          envelope,
          currentKey: currentMasterKey,
          newPassword: parsed.newPassword,
          recoveryStrategy: parsed.generateNewRecoveryKey
            ? { mode: 'generate_new' }
            : { mode: 'clear' },
          touchIdSealPolicy: 'always_reseal',
        });

        if (parsed.generateNewRecoveryKey && rotated.recoveryKey && rotated.qrUri) {
          return {
            status: rotated.status,
            recoveryKey: rotated.recoveryKey,
            qrUri: rotated.qrUri,
          };
        }
        return { status: rotated.status };
      } finally {
        currentMasterKey.fill(0);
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

      let parsedIncoming: VaultEnvelope | null = null;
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
        parsedIncoming = schemaParsed.data;
      }

      const local = this.envelope;

      // Case 1: neither side initialized
      if (local === null && parsedIncoming === null) {
        return {
          ok: true,
          envelope: null,
          merged: false,
          replaced: false,
        };
      }

      // Case 2: local empty, incoming exists -> adopt incoming
      if (local === null && parsedIncoming !== null) {
        if (this.loadCorruptError !== null && options?.replace !== true) {
          return {
            ok: false,
            error: 'invalid_envelope',
            message: `本地密码库文件已损坏（${this.loadCorruptError}），请显式覆盖导入`,
          };
        }
        const adopted = cloneEnvelope(parsedIncoming);
        await this.persistEnvelopeAtomic(adopted);
        this.envelope = adopted;
        this.loadCorruptError = null;
        await this.clearSealedMasterKeyFile();
        this.loadRecoveryTotpMetaSync();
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
      if (local !== null && parsedIncoming === null) {
        return {
          ok: true,
          envelope: cloneEnvelope(local),
          merged: false,
          replaced: false,
        };
      }

      // Both non-null
      const currentLocal = local!;
      const nextIncoming = parsedIncoming!;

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
        await this.clearRecoveryTotpFile();
        this.resetRecoveryTotpVerifyState();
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

      // Case 6 & Case 7: incoming.keyEpoch >= currentLocal.keyEpoch -> merge via mergeVaultEnvelopes
      const mergeRes = mergeVaultEnvelopes(currentLocal, nextIncoming, this.now());
      if (!mergeRes.ok) {
        return {
          ok: false,
          error: 'invalid_envelope',
          message: mergeRes.message,
        };
      }

      if (!mergeRes.changed) {
        return {
          ok: true,
          envelope: cloneEnvelope(currentLocal),
          merged: false,
          replaced: false,
        };
      }

      await this.persistEnvelopeAtomic(mergeRes.envelope);
      this.envelope = mergeRes.envelope;
      if (mergeRes.epochUpgraded) {
        this.lockInternalSilent();
        await this.clearSealedMasterKeyFile();
      }
      this.emitVaultUpdated(mergeRes.envelope);
      this.scheduleAutoBackupIfEnabled(mergeRes.envelope);
      return {
        ok: true,
        envelope: cloneEnvelope(mergeRes.envelope),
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

  /**
   * Creates a short-lived, single-use, in-memory-only QR handoff session that
   * wraps the currently unlocked 32-byte `masterKey` under a fresh ephemeral
   * 256-bit `wrapKey`. The QR URI carries ONLY `(sessionId, wrapKey, vaultId,
   * keyEpoch)` — never the master password or master key — and the wrapped
   * ciphertext is served ONCE over the authenticated paired Companion channel
   * before immediate destruction.
   */
  createUnlockHandoff(ttlMs: number = VAULT_HANDOFF_DEFAULT_TTL_MS): {
    readonly sessionId: string;
    readonly qrUri: string;
    readonly vaultId: string;
    readonly keyEpoch: number;
    readonly expiresAt: number;
    readonly ttlMs: number;
  } {
    const { envelope, masterKey } = this.requireUnlocked();
    const effectiveTtlMs = Math.max(
      VAULT_HANDOFF_MIN_TTL_MS,
      Math.min(VAULT_HANDOFF_MAX_TTL_MS, Math.floor(ttlMs)),
    );

    this.clearActiveHandoff();

    const sessionId = randomBytes(16).toString('hex');
    const wrapKey = randomBytes(VAULT_KEY_BYTES);
    let qrUri = '';
    let iv = '';
    let ciphertext = '';
    try {
      const aad = buildVaultHandoffAad(envelope.vaultId, envelope.keyEpoch, sessionId);
      const sealed = encryptVaultBytes(wrapKey, masterKey, aad);
      iv = sealed.iv;
      ciphertext = sealed.ciphertext;
      const wrapKeyB64Url = wrapKey.toString('base64url');
      qrUri = `spacefold-unlock://v1?sid=${sessionId}&k=${wrapKeyB64Url}&v=${encodeURIComponent(envelope.vaultId)}&e=${envelope.keyEpoch}`;
    } finally {
      wrapKey.fill(0);
    }

    const createdAt = this.now();
    const expiresAt = createdAt + effectiveTtlMs;
    this.activeHandoff = {
      sessionId,
      vaultId: envelope.vaultId,
      keyEpoch: envelope.keyEpoch,
      iv,
      ciphertext,
      createdAt,
      expiresAt,
    };

    const timer = setTimeout(() => {
      if (this.activeHandoff?.sessionId === sessionId) {
        this.clearActiveHandoff();
      }
    }, effectiveTtlMs);
    timer.unref();
    this.handoffTimer = timer;
    this.armAutoLockTimer();

    return {
      sessionId,
      qrUri,
      vaultId: envelope.vaultId,
      keyEpoch: envelope.keyEpoch,
      expiresAt,
      ttlMs: effectiveTtlMs,
    };
  }

  /**
   * Immediately destroys the active ephemeral mobile unlock handoff session.
   */
  cancelUnlockHandoff(sessionId?: string): void {
    if (!this.activeHandoff) return;
    if (sessionId && this.activeHandoff.sessionId !== sessionId) return;
    this.clearActiveHandoff();
  }

  /**
   * Atomically claims and destroys the active ephemeral handoff session.
   * Strictly single-use (burn-after-read) and fail-closed on expiry, mismatch,
   * or epoch rotation.
   */
  claimUnlockHandoff(sessionId: string): VaultClaimUnlockHandoffResult {
    const active = this.activeHandoff;
    if (!active) {
      return {
        ok: false,
        error: 'handoff_expired',
        message: '二维码已过期或已被使用，请在 Mac 端重新生成',
      };
    }
    if (this.now() > active.expiresAt) {
      this.clearActiveHandoff();
      return {
        ok: false,
        error: 'handoff_expired',
        message: '授权二维码已过期，请在 Mac 端重新生成',
      };
    }

    const expectedBuf = Buffer.from(active.sessionId, 'utf8');
    const providedBuf = Buffer.from(sessionId, 'utf8');
    const matches =
      expectedBuf.length === providedBuf.length && timingSafeEqual(expectedBuf, providedBuf);
    if (!matches) {
      return {
        ok: false,
        error: 'handoff_invalid',
        message: '授权二维码无效，请重新扫描 Mac 屏幕上最新生成的二维码',
      };
    }

    const currentEnvelope = this.envelope;
    if (
      !currentEnvelope ||
      currentEnvelope.vaultId !== active.vaultId ||
      currentEnvelope.keyEpoch !== active.keyEpoch
    ) {
      this.clearActiveHandoff();
      return {
        ok: false,
        error: 'handoff_expired',
        message: 'Mac 端密码库状态已变化，请重新生成授权二维码',
      };
    }

    // Burn-after-read: destroy the in-memory session synchronously before returning
    this.clearActiveHandoff();
    try {
      this.onEvent?.({
        type: 'vault_handoff_consumed',
        sessionId: active.sessionId,
      });
    } catch {
      // Isolate renderer event errors
    }

    return {
      ok: true,
      vaultId: active.vaultId,
      keyEpoch: active.keyEpoch,
      iv: active.iv,
      ciphertext: active.ciphertext,
      envelope: cloneEnvelope(currentEnvelope),
    };
  }

  dispose(): void {
    this.disposed = true;
    this.clearAutoLockTimer();
    this.clearActiveHandoff();
    if (this.masterKey !== null) {
      this.masterKey.fill(0);
      this.masterKey = null;
    }
    this.lockAt = null;
    this.pendingRecoveryTotp = null;
    this.clearClipboardAutoClearTimerOnly();
    if (this.concealedClipboardSecretHash !== null) {
      this.clearClipboardIfMatches(this.concealedClipboardSecretHash);
    }
  }

  private clearActiveHandoff(): void {
    if (this.handoffTimer !== null) {
      clearTimeout(this.handoffTimer);
      this.handoffTimer = null;
    }
    this.activeHandoff = null;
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
    this.clearActiveHandoff();
    if (this.masterKey !== null && this.masterKey !== nextKey) {
      this.masterKey.fill(0);
    }
    this.masterKey = nextKey;
  }

  private lockInternalSilent(): void {
    this.clearAutoLockTimer();
    this.clearActiveHandoff();
    if (this.masterKey !== null) {
      this.masterKey.fill(0);
      this.masterKey = null;
    }
    this.lockAt = null;
    this.pendingRecoveryTotp = null;
  }

  private async rotateEnvelopeMasterKey(params: {
    readonly envelope: VaultEnvelope;
    readonly currentKey: Buffer;
    readonly newPassword: string;
    readonly recoveryStrategy:
      | { readonly mode: 'clear' }
      | { readonly mode: 'generate_new' }
      | {
          readonly mode: 'rewrap_same_key';
          readonly canonicalRecoveryKey: string;
          readonly previousCreatedAt: number;
        };
    readonly touchIdSealPolicy: 'preserve_if_sealed' | 'always_reseal';
  }): Promise<{
    readonly status: VaultStatusSnapshot;
    readonly recoveryKey?: string;
    readonly qrUri?: string;
  }> {
    const { envelope, currentKey, newPassword, recoveryStrategy, touchIdSealPolicy } = params;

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
    let newKey: Buffer | null = await deriveVaultMasterKey(
      newPassword,
      nextSalt,
      this.defaultIterations,
    );
    let recoveryWrappingKey: Buffer | null = null;

    try {
      if (this.disposed || this.envelope !== envelope) {
        throw new Error('密码库状态已变更，请重试');
      }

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
      let nextRecoverySlot: VaultRecoverySlot | null = null;
      let generatedRecoveryKey: string | undefined;
      let generatedQrUri: string | undefined;

      if (recoveryStrategy.mode === 'generate_new') {
        const rawKeyBytes = randomBytes(VAULT_RECOVERY_KEY_BYTES);
        try {
          generatedRecoveryKey = formatVaultRecoveryKey(rawKeyBytes);
          generatedQrUri = buildVaultRecoveryQrUri(generatedRecoveryKey);
        } finally {
          rawKeyBytes.fill(0);
        }
        const recoverySalt = randomBytes(VAULT_SALT_BYTES).toString('base64');
        recoveryWrappingKey = await deriveVaultMasterKey(
          generatedRecoveryKey,
          recoverySalt,
          this.defaultIterations,
        );
        if (this.disposed || this.envelope !== envelope) {
          throw new Error('密码库状态已变更，请重试');
        }
        const wrappedMasterKey = encryptVaultBytes(
          recoveryWrappingKey,
          newKey,
          buildVaultRecoveryAad(envelope.vaultId, nextKeyEpoch),
        );
        nextRecoverySlot = {
          version: 1,
          createdAt: Math.max(nowMs, (envelope.recoverySlot?.createdAt ?? 0) + 1),
          kdf: {
            alg: VAULT_KDF_ALG,
            iterations: this.defaultIterations,
            salt: recoverySalt,
          },
          wrappedMasterKey,
        };
      } else if (recoveryStrategy.mode === 'rewrap_same_key') {
        const recoverySalt = randomBytes(VAULT_SALT_BYTES).toString('base64');
        recoveryWrappingKey = await deriveVaultMasterKey(
          recoveryStrategy.canonicalRecoveryKey,
          recoverySalt,
          this.defaultIterations,
        );
        if (this.disposed || this.envelope !== envelope) {
          throw new Error('密码库状态已变更，请重试');
        }
        const wrappedMasterKey = encryptVaultBytes(
          recoveryWrappingKey,
          newKey,
          buildVaultRecoveryAad(envelope.vaultId, nextKeyEpoch),
        );
        nextRecoverySlot = {
          version: 1,
          createdAt: Math.max(nowMs, recoveryStrategy.previousCreatedAt + 1),
          kdf: {
            alg: VAULT_KDF_ALG,
            iterations: this.defaultIterations,
            salt: recoverySalt,
          },
          wrappedMasterKey,
        };
      }

      const nextEnvelope: VaultEnvelope = {
        schemaVersion: VAULT_SCHEMA_VERSION,
        vaultId: envelope.vaultId,
        keyEpoch: nextKeyEpoch,
        revision: envelope.revision + 1,
        updatedAt: Math.max(envelope.updatedAt + 1, nowMs),
        kdf: {
          alg: VAULT_KDF_ALG,
          iterations: this.defaultIterations,
          salt: nextSalt,
        },
        keyCheck: nextKeyCheck,
        recoverySlot: nextRecoverySlot,
        entries: nextEntries,
      };

      const wasSealedForPrevious = this.hasValidSealedMkForCurrentEnvelope();
      await this.persistEnvelopeAtomic(nextEnvelope);
      this.envelope = nextEnvelope;
      this.replaceMasterKey(newKey);
      newKey = null;
      this.pendingRecoveryTotp = null;

      const shouldSealTouchId =
        touchIdSealPolicy === 'always_reseal'
          ? this.isTouchIdAvailable() && this.masterKey !== null
          : wasSealedForPrevious && this.isTouchIdAvailable() && this.masterKey !== null;

      if (shouldSealTouchId && this.masterKey) {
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
      return {
        status: this.getStatus(),
        ...(generatedRecoveryKey && generatedQrUri
          ? { recoveryKey: generatedRecoveryKey, qrUri: generatedQrUri }
          : {}),
      };
    } finally {
      recoveryWrappingKey?.fill(0);
      newKey?.fill(0);
    }
  }

  private async readAndUnsealMasterKey(expectedEnvelope: VaultEnvelope): Promise<Buffer> {
    const safeStorage = this.safeStorage;
    if (!safeStorage || !safeStorage.isEncryptionAvailable()) {
      throw new Error('系统安全钥匙串当前不可用');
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
      current.vaultId !== expectedEnvelope.vaultId ||
      current.keyEpoch !== expectedEnvelope.keyEpoch ||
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

    return candidateKey;
  }

  private verifyTotpCodeConstantTime(
    secret: string,
    rawCode: string,
    nowMs: number,
  ): { readonly valid: true; readonly matchedStep: number } | { readonly valid: false } {
    const normalizedCode = rawCode.replace(/[\s-]+/g, '');
    if (!/^\d{6}$/.test(normalizedCode)) {
      return { valid: false };
    }
    const inputBuf = Buffer.from(normalizedCode, 'ascii');
    const periodMs = RECOVERY_TOTP_PERIOD_SECONDS * 1000;
    let matchedStep: number | null = null;
    for (const offset of [-1, 0, 1] as const) {
      const snap = generateTotpCode(
        {
          secret,
          digits: RECOVERY_TOTP_DIGITS,
          period: RECOVERY_TOTP_PERIOD_SECONDS,
          algorithm: RECOVERY_TOTP_ALGORITHM,
        },
        nowMs + offset * periodMs,
      );
      const expectedBuf = Buffer.from(snap.code, 'ascii');
      if (
        expectedBuf.length === inputBuf.length &&
        timingSafeEqual(inputBuf, expectedBuf) &&
        matchedStep === null
      ) {
        matchedStep = snap.counter;
      }
    }
    if (matchedStep !== null) {
      return { valid: true, matchedStep };
    }
    return { valid: false };
  }

  private resetRecoveryTotpVerifyState(): void {
    this.recoveryTotpFailureCount = 0;
    this.recoveryTotpLockedUntilMs = null;
    this.lastAcceptedRecoveryTotpStep = null;
  }

  private async verifyBoundRecoveryTotp(expectedVaultId: string, rawCode: string): Promise<void> {
    const nowMs = this.now();
    if (this.recoveryTotpLockedUntilMs !== null) {
      if (nowMs < this.recoveryTotpLockedUntilMs) {
        const remainingSec = Math.max(
          1,
          Math.ceil((this.recoveryTotpLockedUntilMs - nowMs) / 1000),
        );
        throw new Error(`动态码连续验证失败次数过多，已锁定，请 ${remainingSec} 秒后重试`);
      }
      this.recoveryTotpLockedUntilMs = null;
      this.recoveryTotpFailureCount = 0;
    }

    const secret = await this.readAndUnsealRecoveryTotpSecret(expectedVaultId);
    const result = this.verifyTotpCodeConstantTime(secret, rawCode, nowMs);
    if (!result.valid) {
      this.recoveryTotpFailureCount += 1;
      if (this.recoveryTotpFailureCount >= RECOVERY_TOTP_MAX_FAILURES) {
        this.recoveryTotpLockedUntilMs = nowMs + RECOVERY_TOTP_LOCKOUT_MS;
        throw new Error('动态码连续验证失败 5 次，已临时锁定 5 分钟');
      }
      const remaining = RECOVERY_TOTP_MAX_FAILURES - this.recoveryTotpFailureCount;
      throw new Error(`动态码错误（剩余 ${remaining} 次尝试机会）`);
    }

    if (
      this.lastAcceptedRecoveryTotpStep !== null &&
      result.matchedStep <= this.lastAcceptedRecoveryTotpStep
    ) {
      throw new Error('该动态码已使用过，请等待下一组 30 秒新验证码');
    }

    this.recoveryTotpFailureCount = 0;
    this.recoveryTotpLockedUntilMs = null;
    this.lastAcceptedRecoveryTotpStep = result.matchedStep;
  }

  private async readAndUnsealRecoveryTotpSecret(expectedVaultId: string): Promise<string> {
    const safeStorage = this.safeStorage;
    if (!safeStorage || !safeStorage.isEncryptionAvailable()) {
      throw new Error('系统安全钥匙串当前不可用，无法验证本机恢复动态码');
    }
    let rawFile: string;
    try {
      rawFile = await readFile(this.recoveryTotpPath, 'utf8');
    } catch {
      throw new Error('未找到本机封存的恢复动态码配置，已拒绝绕过核验');
    }
    let outerJson: unknown;
    try {
      outerJson = JSON.parse(rawFile);
    } catch {
      throw new Error('本机恢复动态码文件损坏，已拒绝绕过核验');
    }
    const outerParsed = SealedRecoveryTotpFileSchema.safeParse(outerJson);
    if (!outerParsed.success || outerParsed.data.vaultId !== expectedVaultId) {
      throw new Error('本机恢复动态码配置与当前密码库不匹配，已拒绝绕过核验');
    }
    const encryptedBuf = decodeStrictBase64(outerParsed.data.data);
    if (!encryptedBuf || encryptedBuf.length === 0) {
      throw new Error('本机恢复动态码密文格式无效，已拒绝绕过核验');
    }
    let decryptedJson: unknown;
    try {
      const decryptedStr = safeStorage.decryptString(encryptedBuf);
      decryptedJson = JSON.parse(decryptedStr);
    } catch {
      throw new Error('系统钥匙串解密本机恢复动态码失败，已拒绝绕过核验');
    }
    const innerParsed = SealedRecoveryTotpInnerSchema.safeParse(decryptedJson);
    if (
      !innerParsed.success ||
      innerParsed.data.vaultId !== expectedVaultId ||
      !isValidBase32Secret(innerParsed.data.secret)
    ) {
      throw new Error('本机恢复动态码密钥校验失败，已拒绝绕过核验');
    }
    return innerParsed.data.secret;
  }

  private async sealRecoveryTotpAtomic(
    vaultId: string,
    secret: string,
    createdAt: number,
  ): Promise<void> {
    if (!this.safeStorage || !this.safeStorage.isEncryptionAvailable()) {
      throw new Error('系统安全钥匙串（safeStorage）当前不可用，拒绝明文存储恢复动态码密钥');
    }
    const innerPayload = JSON.stringify({
      version: 1 as const,
      mode: 'safeStorage' as const,
      vaultId,
      secret,
      createdAt,
    });
    const encrypted = this.safeStorage.encryptString(innerPayload);
    const outerRecord = {
      version: 1 as const,
      mode: 'safeStorage' as const,
      vaultId,
      createdAt,
      data: encrypted.toString('base64'),
    };
    await writeFileAtomic0600(this.recoveryTotpPath, `${JSON.stringify(outerRecord)}\n`);
    this.recoveryTotpMeta = { vaultId, createdAt };
  }

  private async clearRecoveryTotpFile(): Promise<void> {
    this.recoveryTotpMeta = null;
    await unlink(this.recoveryTotpPath).catch((err: unknown) => {
      if (!isNodeErrno(err) || err.code !== 'ENOENT') {
        // Ignore best-effort cleanup errors if file already gone
      }
    });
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
    if (envelope.recoverySlot !== null && envelope.recoverySlot !== undefined) {
      const slot = envelope.recoverySlot;
      if (slot.kdf.iterations < this.minIterations) {
        return `应急恢复槽 KDF 迭代次数低于安全下限（要求 >= ${this.minIterations}）`;
      }
      if (slot.kdf.iterations > VAULT_MAX_KDF_ITERATIONS) {
        return `应急恢复槽 KDF 迭代次数超过安全上限（<= ${VAULT_MAX_KDF_ITERATIONS}）`;
      }
      const slotSalt = decodeStrictBase64(slot.kdf.salt);
      if (!slotSalt || slotSalt.length !== VAULT_SALT_BYTES) {
        return '应急恢复槽 KDF 盐值格式无效（必须为 32 字节标准 Base64）';
      }
      const slotIv = decodeStrictBase64(slot.wrappedMasterKey.iv);
      if (!slotIv || slotIv.length !== VAULT_IV_BYTES) {
        return '应急恢复槽 IV 格式或长度无效';
      }
      const slotCipher = decodeStrictBase64(slot.wrappedMasterKey.ciphertext);
      if (!slotCipher || slotCipher.length !== VAULT_KEY_BYTES + VAULT_GCM_TAG_BYTES) {
        return '应急恢复槽密文格式或长度无效（必须为 48 字节 AES-GCM 密文与标签）';
      }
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

  private loadRecoveryTotpMetaSync(): void {
    let raw: string;
    try {
      raw = readFileSync(this.recoveryTotpPath, 'utf8');
    } catch {
      this.recoveryTotpMeta = null;
      return;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      // Fail closed: if envelope exists, keep file untouched so corruption cannot silently bypass
      this.recoveryTotpMeta = this.envelope ? { vaultId: this.envelope.vaultId, createdAt: 0 } : null;
      return;
    }
    const parsed = SealedRecoveryTotpFileSchema.safeParse(parsedJson);
    if (!parsed.success) {
      this.recoveryTotpMeta = this.envelope ? { vaultId: this.envelope.vaultId, createdAt: 0 } : null;
      return;
    }
    if (!this.envelope) {
      this.recoveryTotpMeta = null;
      return;
    }
    if (parsed.data.vaultId !== this.envelope.vaultId) {
      this.recoveryTotpMeta = null;
      void unlink(this.recoveryTotpPath).catch(() => undefined);
      return;
    }
    this.recoveryTotpMeta = {
      vaultId: parsed.data.vaultId,
      createdAt: parsed.data.createdAt,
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
