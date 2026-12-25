import { z } from 'zod';
import {
  decodeBase32Strict,
  encodeBase32Bytes,
  isValidBase32Secret,
  normalizeBase32Secret,
} from './vault-totp';

export const VAULT_SCHEMA_VERSION = 1 as const;
export const VAULT_KDF_ALG = 'pbkdf2-sha256' as const;
export const VAULT_DEFAULT_KDF_ITERATIONS = 600_000;
export const VAULT_MIN_KDF_ITERATIONS = 600_000;
export const VAULT_MAX_KDF_ITERATIONS = 5_000_000;
export const VAULT_SALT_BYTES = 32;
export const VAULT_KEY_BYTES = 32;
export const VAULT_IV_BYTES = 12;
export const VAULT_GCM_TAG_BYTES = 16;
export const VAULT_KEY_CHECK_PLAINTEXT = 'spacefold-vault-verify-v1';
export const VAULT_DEFAULT_AUTO_LOCK_SECONDS = 300;
export const VAULT_DEFAULT_CLIPBOARD_CLEAR_MS = 30_000;
export const VAULT_MAX_CLIPBOARD_CLEAR_MS = 300_000;
export const VAULT_MAX_SYNC_BODY_BYTES = 2 * 1024 * 1024;
export const VAULT_MAX_ENTRIES = 2000;
export const VAULT_MIN_MASTER_PASSWORD_LENGTH = 8;
export const VAULT_MAX_MASTER_PASSWORD_LENGTH = 256;
export const VAULT_DEFAULT_BACKUP_MAX_SNAPSHOTS = 10;
export const VAULT_MAX_BACKUP_SNAPSHOTS = 50;
export const VAULT_DEFAULT_GIT_SYNC_BRANCH = 'main';
export const VAULT_DEFAULT_GIT_SYNC_FILENAME = 'spacefold-vault.sfvault';
export const VAULT_DEFAULT_GIT_SYNC_POLL_MINUTES = 15;
export const VAULT_MAX_GIT_SYNC_POLL_MINUTES = 1440;
export const VAULT_MAX_GIT_REMOTE_URL_LENGTH = 512;
export const VAULT_RECOVERY_KEY_PREFIX = 'SFVK' as const;
export const VAULT_RECOVERY_KEY_BYTES = 32;
export const VAULT_RECOVERY_KEY_BASE32_LENGTH = 52;
export const VAULT_RECOVERY_KEY_CANONICAL_LENGTH = 69;
export const VAULT_RECOVERY_URI_PREFIX = 'spacefold-recovery://v1?key=' as const;

export function buildVaultRecoveryAad(vaultId: string, keyEpoch: number): string {
  return `spacefold-vault-recovery:v1:${vaultId}:${keyEpoch}`;
}

/**
 * Formats 32 raw bytes (256 bits) into the canonical 69-character Emergency Recovery Key:
 * `SFVK-` followed by 13 hyphen-separated groups of 4 uppercase RFC 4648 Base32 characters.
 */
export function formatVaultRecoveryKey(rawBytes: Uint8Array): string {
  if (rawBytes.length !== VAULT_RECOVERY_KEY_BYTES) {
    throw new Error(`应急恢复密钥长度必须为 ${VAULT_RECOVERY_KEY_BYTES} 字节`);
  }
  const encoded = encodeBase32Bytes(rawBytes);
  if (encoded.length !== VAULT_RECOVERY_KEY_BASE32_LENGTH) {
    throw new Error('Base32 编码应急恢复密钥长度异常');
  }
  const groups: string[] = [];
  for (let i = 0; i < encoded.length; i += 4) {
    groups.push(encoded.slice(i, i + 4));
  }
  return `${VAULT_RECOVERY_KEY_PREFIX}-${groups.join('-')}`;
}

/**
 * Normalizes a raw recovery key or `spacefold-recovery://v1?key=...` QR URI into the exact
 * canonical 69-character `SFVK-XXXX-...` string used both for display and PBKDF2 input.
 * Returns `null` (fail-closed) on any typo, bad prefix/length, non-Base32 char, or non-zero
 * trailing padding bits.
 */
export function normalizeVaultRecoveryKey(raw: string): string | null {
  if (typeof raw !== 'string') {
    return null;
  }
  let candidate = raw.trim();
  if (candidate.length === 0) {
    return null;
  }
  if (/^spacefold-recovery:\/\//i.test(candidate)) {
    let parsed: URL;
    try {
      parsed = new URL(candidate);
    } catch {
      return null;
    }
    if (
      parsed.protocol.toLowerCase() !== 'spacefold-recovery:' ||
      parsed.hostname.toLowerCase() !== 'v1'
    ) {
      return null;
    }
    const keyParam = parsed.searchParams.get('key');
    if (!keyParam) {
      return null;
    }
    candidate = keyParam.trim();
  }

  const compact = candidate.replace(/[\s-]+/g, '').toUpperCase();
  const expectedCompactLen =
    VAULT_RECOVERY_KEY_PREFIX.length + VAULT_RECOVERY_KEY_BASE32_LENGTH;
  if (
    compact.length !== expectedCompactLen ||
    !compact.startsWith(VAULT_RECOVERY_KEY_PREFIX)
  ) {
    return null;
  }

  const payload = compact.slice(VAULT_RECOVERY_KEY_PREFIX.length);
  if (!/^[A-Z2-7]{52}$/.test(payload)) {
    return null;
  }

  const decoded = decodeBase32Strict(payload);
  if (!decoded || decoded.length !== VAULT_RECOVERY_KEY_BYTES) {
    return null;
  }
  decoded.fill(0);

  const groups: string[] = [];
  for (let i = 0; i < payload.length; i += 4) {
    groups.push(payload.slice(i, i + 4));
  }
  const canonical = `${VAULT_RECOVERY_KEY_PREFIX}-${groups.join('-')}`;
  return canonical.length === VAULT_RECOVERY_KEY_CANONICAL_LENGTH ? canonical : null;
}

export function buildVaultRecoveryQrUri(rawRecoveryKey: string): string {
  const canonical = normalizeVaultRecoveryKey(rawRecoveryKey);
  if (!canonical) {
    throw new Error('应急恢复码格式无效，无法生成恢复二维码 URI');
  }
  return `${VAULT_RECOVERY_URI_PREFIX}${canonical}`;
}

export const VaultCategorySchema = z.enum([
  'system_login',
  'sudo',
  'ssh',
  'web_app',
  'api_secret',
  'general',
]);
export type VaultCategory = z.infer<typeof VaultCategorySchema>;

export const VaultTotpAlgorithmSchema = z.enum(['SHA1', 'SHA256', 'SHA512']);

export const VaultTotpConfigSchema = z.object({
  secret: z
    .string()
    .transform((value) => normalizeBase32Secret(value))
    .refine(
      (value) => value.length >= 16 && value.length <= 256 && isValidBase32Secret(value),
      'TOTP 密钥须为 16–256 位有效 Base32 字符',
    ),
  issuer: z.string().trim().max(128).default(''),
  account: z.string().trim().max(128).default(''),
  digits: z.union([z.literal(6), z.literal(8)]).default(6),
  period: z.number().int().min(15).max(120).default(30),
  algorithm: VaultTotpAlgorithmSchema.default('SHA1'),
});
export type VaultTotpConfig = z.infer<typeof VaultTotpConfigSchema>;
export type VaultTotpConfigInput = z.input<typeof VaultTotpConfigSchema>;

export const VaultCustomFieldSchema = z.object({
  label: z.string().trim().min(1, '字段名称不能为空').max(64, '字段名称过长'),
  value: z.string().max(4096, '字段值过长'),
  hidden: z.boolean().default(false),
});
export type VaultCustomField = z.infer<typeof VaultCustomFieldSchema>;
export type VaultCustomFieldInput = z.input<typeof VaultCustomFieldSchema>;

export const VaultAutoBackupConfigSchema = z.object({
  enabled: z.boolean().default(false),
  dirPath: z.string().max(1024).nullable().default(null),
  maxSnapshots: z
    .number()
    .int()
    .min(1)
    .max(VAULT_MAX_BACKUP_SNAPSHOTS)
    .default(VAULT_DEFAULT_BACKUP_MAX_SNAPSHOTS),
  lastBackupAt: z.number().int().nonnegative().nullable().default(null),
  lastBackupError: z.string().max(512).nullable().default(null),
});
export type VaultAutoBackupConfig = z.infer<typeof VaultAutoBackupConfigSchema>;

export function createDefaultVaultAutoBackupConfig(): VaultAutoBackupConfig {
  return {
    enabled: false,
    dirPath: null,
    maxSnapshots: VAULT_DEFAULT_BACKUP_MAX_SNAPSHOTS,
    lastBackupAt: null,
    lastBackupError: null,
  };
}

// ---------------------------------------------------------------------------
// Private Git Two-Way E2EE Sync Validation & Contracts
// ---------------------------------------------------------------------------

const CONTROL_CHAR_RE = /[\0-\x1f\x7f]/;
const GIT_SCP_SSH_URL_RE = /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[A-Za-z0-9._/@~-]+$/;
const GIT_SSH_USER_RE = /^[A-Za-z0-9._-]+$/;
const GIT_URL_PATH_RE = /^\/[A-Za-z0-9._/@~-]+$/;
const GIT_BRANCH_RE = /^[A-Za-z0-9._/-]{1,120}$/;
const GIT_FILENAME_RE = /^[A-Za-z0-9._-]{1,120}\.sfvault$/;

export type VaultGitValidationResult<K extends string> =
  | ({ readonly ok: true } & { readonly [P in K]: string })
  | { readonly ok: false; readonly message: string };

function isSafeHostname(host: string): boolean {
  if (host.length === 0 || host.length > 253) {
    return false;
  }
  if (host.startsWith('-') || host.endsWith('-') || host.startsWith('.') || host.endsWith('.')) {
    return false;
  }
  if (host.includes('..')) {
    return false;
  }
  return /^[A-Za-z0-9.-]+$/.test(host);
}

export function validateVaultGitRemoteUrl(
  rawUrl: string,
  options?: { readonly allowLocalForTest?: boolean },
): VaultGitValidationResult<'url'> {
  if (typeof rawUrl !== 'string' || CONTROL_CHAR_RE.test(rawUrl)) {
    return { ok: false, message: 'Git 仓库地址包含非法控制字符' };
  }
  const url = rawUrl.trim();
  if (url.length === 0) {
    return { ok: false, message: '请输入 Git 仓库地址' };
  }
  if (url.length > VAULT_MAX_GIT_REMOTE_URL_LENGTH) {
    return { ok: false, message: `Git 仓库地址过长（上限 ${VAULT_MAX_GIT_REMOTE_URL_LENGTH} 字符）` };
  }
  if (url.startsWith('-')) {
    return { ok: false, message: 'Git 仓库地址不能以 "-" 开头' };
  }
  if (/\s/.test(url)) {
    return { ok: false, message: 'Git 仓库地址不能包含空白字符' };
  }
  if (url.includes('..') || url.includes('\\')) {
    return { ok: false, message: 'Git 仓库地址包含非法路径片段' };
  }

  // Explicitly test-only local bare repo path support (never allows file:// or production local paths)
  if (options?.allowLocalForTest === true && url.startsWith('/')) {
    if (url.startsWith('//') || url.includes('://')) {
      return { ok: false, message: '本地测试仓库路径格式无效' };
    }
    return { ok: true, url };
  }

  if (/^https:\/\//i.test(url)) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return { ok: false, message: 'HTTPS Git 仓库地址格式无效' };
    }
    if (parsed.protocol !== 'https:') {
      return { ok: false, message: '仅支持 https://、ssh:// 或 SCP 风格 SSH 地址' };
    }
    const afterScheme = url.slice(8);
    const slashIdx = afterScheme.indexOf('/');
    const rawAuthority = slashIdx >= 0 ? afterScheme.slice(0, slashIdx) : afterScheme;
    if (rawAuthority.includes('@') || parsed.username.length > 0 || parsed.password.length > 0) {
      return {
        ok: false,
        message: '出于安全原因，禁止在 HTTPS 仓库地址中内嵌用户名、令牌或密码，请改用 SSH 或系统钥匙串凭据助手',
      };
    }
    if (!isSafeHostname(parsed.hostname)) {
      return { ok: false, message: 'HTTPS Git 仓库主机名无效' };
    }
    if (parsed.search.length > 0 || parsed.hash.length > 0) {
      return { ok: false, message: 'Git 仓库地址不支持查询参数或哈希片段' };
    }
    if (parsed.pathname.length <= 1 || !GIT_URL_PATH_RE.test(parsed.pathname)) {
      return { ok: false, message: 'HTTPS Git 仓库路径无效' };
    }
    return { ok: true, url };
  }

  if (/^ssh:\/\//i.test(url)) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return { ok: false, message: 'SSH Git 仓库地址格式无效' };
    }
    if (parsed.protocol !== 'ssh:') {
      return { ok: false, message: '仅支持 https://、ssh:// 或 SCP 风格 SSH 地址' };
    }
    const afterScheme = url.slice(6);
    const slashIdx = afterScheme.indexOf('/');
    const rawAuthority = slashIdx >= 0 ? afterScheme.slice(0, slashIdx) : afterScheme;
    const atIdx = rawAuthority.lastIndexOf('@');
    if (atIdx >= 0) {
      const userInfo = rawAuthority.slice(0, atIdx);
      if (userInfo.includes(':') || !GIT_SSH_USER_RE.test(userInfo) || userInfo.startsWith('-')) {
        return {
          ok: false,
          message: 'SSH 仓库地址禁止内嵌密码，且用户名仅支持字母、数字及 ._-',
        };
      }
    }
    if (parsed.password.length > 0) {
      return { ok: false, message: 'SSH 仓库地址禁止内嵌密码' };
    }
    if (!isSafeHostname(parsed.hostname)) {
      return { ok: false, message: 'SSH Git 仓库主机名无效' };
    }
    if (parsed.search.length > 0 || parsed.hash.length > 0) {
      return { ok: false, message: 'Git 仓库地址不支持查询参数或哈希片段' };
    }
    if (parsed.pathname.length <= 1 || !GIT_URL_PATH_RE.test(parsed.pathname)) {
      return { ok: false, message: 'SSH Git 仓库路径无效' };
    }
    return { ok: true, url };
  }

  // SCP-style SSH: e.g. git@github.com:your-name/my-private-vault.git
  if (GIT_SCP_SSH_URL_RE.test(url) && !url.includes('://')) {
    const atIdx = url.indexOf('@');
    const colonIdx = url.indexOf(':', atIdx + 1);
    const user = url.slice(0, atIdx);
    const host = url.slice(atIdx + 1, colonIdx);
    const repoPath = url.slice(colonIdx + 1);
    if (
      user.length > 0 &&
      !user.startsWith('-') &&
      isSafeHostname(host) &&
      repoPath.length > 0 &&
      !repoPath.startsWith('-') &&
      !repoPath.includes(':')
    ) {
      return { ok: true, url };
    }
  }

  return {
    ok: false,
    message:
      '不支持的 Git 仓库地址格式：仅允许 SCP 风格 SSH（如 git@host:owner/repo.git）、ssh:// 或无内嵌密码的 https:// 地址',
  };
}

export function validateVaultGitBranch(rawBranch: string): VaultGitValidationResult<'branch'> {
  if (typeof rawBranch !== 'string' || CONTROL_CHAR_RE.test(rawBranch)) {
    return { ok: false, message: '分支名称包含非法控制字符' };
  }
  const branch = rawBranch.trim();
  if (branch.length === 0) {
    return { ok: false, message: '分支名称不能为空' };
  }
  if (!GIT_BRANCH_RE.test(branch)) {
    return { ok: false, message: '分支名称仅支持 1–120 位字母、数字及 . _ / -' };
  }
  if (
    branch.startsWith('-') ||
    branch.startsWith('/') ||
    branch.endsWith('/') ||
    branch.startsWith('.') ||
    branch.endsWith('.') ||
    branch.includes('..') ||
    branch.includes('//') ||
    branch.includes('@{') ||
    branch.endsWith('.lock')
  ) {
    return { ok: false, message: '分支名称不符合 Git ref 安全规范' };
  }
  const segments = branch.split('/');
  for (const seg of segments) {
    if (seg.length === 0 || seg.startsWith('.') || seg.endsWith('.') || seg.endsWith('.lock')) {
      return { ok: false, message: '分支名称包含非法路径段' };
    }
  }
  return { ok: true, branch };
}

export function validateVaultGitFileName(
  rawFileName: string,
): VaultGitValidationResult<'fileName'> {
  if (typeof rawFileName !== 'string' || CONTROL_CHAR_RE.test(rawFileName)) {
    return { ok: false, message: '密文文件名包含非法控制字符' };
  }
  const fileName = rawFileName.trim();
  if (fileName.length === 0) {
    return { ok: false, message: '密文文件名不能为空' };
  }
  if (fileName.startsWith('.') || fileName.startsWith('-') || fileName.includes('..')) {
    return { ok: false, message: '密文文件名不能以 "." 或 "-" 开头，且不能包含 ".."' };
  }
  if (!GIT_FILENAME_RE.test(fileName)) {
    return {
      ok: false,
      message: '密文文件名须为 1–120 位安全字符并以 .sfvault 结尾（如 spacefold-vault.sfvault）',
    };
  }
  return { ok: true, fileName };
}

export const VaultGitSyncStateSchema = z.enum([
  'idle',
  'syncing',
  'synced',
  'offline',
  'conflict',
  'error',
]);
export type VaultGitSyncState = z.infer<typeof VaultGitSyncStateSchema>;

export const VaultGitSyncConflictKindSchema = z.enum([
  'vault_id_mismatch',
  'vault_key_epoch_stale',
]);

export const VaultGitSyncConfigSchema = z.object({
  enabled: z.boolean().default(false),
  remoteUrl: z.string().nullable().default(null),
  branch: z.string().default(VAULT_DEFAULT_GIT_SYNC_BRANCH),
  fileName: z.string().default(VAULT_DEFAULT_GIT_SYNC_FILENAME),
  autoSync: z.boolean().default(true),
  pollIntervalMinutes: z
    .number()
    .int()
    .min(0)
    .max(VAULT_MAX_GIT_SYNC_POLL_MINUTES)
    .default(VAULT_DEFAULT_GIT_SYNC_POLL_MINUTES),
  lastSyncAt: z.number().int().nonnegative().nullable().default(null),
  lastPushCommit: z.string().nullable().default(null),
  lastSyncState: VaultGitSyncStateSchema.default('idle'),
  lastSyncError: z.string().nullable().default(null),
  conflictKind: VaultGitSyncConflictKindSchema.nullable().default(null),
  conflictRemoteVaultId: z.string().nullable().default(null),
  conflictRemoteKeyEpoch: z.number().int().nonnegative().nullable().default(null),
});
export type VaultGitSyncConfig = z.infer<typeof VaultGitSyncConfigSchema>;

export function createDefaultVaultGitSyncConfig(): VaultGitSyncConfig {
  return {
    enabled: false,
    remoteUrl: null,
    branch: VAULT_DEFAULT_GIT_SYNC_BRANCH,
    fileName: VAULT_DEFAULT_GIT_SYNC_FILENAME,
    autoSync: true,
    pollIntervalMinutes: VAULT_DEFAULT_GIT_SYNC_POLL_MINUTES,
    lastSyncAt: null,
    lastPushCommit: null,
    lastSyncState: 'idle',
    lastSyncError: null,
    conflictKind: null,
    conflictRemoteVaultId: null,
    conflictRemoteKeyEpoch: null,
  };
}

export const VaultIdSchema = z
  .string()
  .trim()
  .min(1, 'ID 不能为空')
  .max(128, 'ID 过长')
  .refine((value) => !/[\0\r\n:]/.test(value), 'ID 包含非法字符');

export const VaultNewMasterPasswordSchema = z
  .string()
  .min(VAULT_MIN_MASTER_PASSWORD_LENGTH, `主密码至少需要 ${VAULT_MIN_MASTER_PASSWORD_LENGTH} 位字符`)
  .max(VAULT_MAX_MASTER_PASSWORD_LENGTH, '主密码过长')
  .refine((value) => !/\0/.test(value), '主密码包含非法控制字符');

export const VaultUnlockPasswordSchema = z
  .string()
  .min(1, '请输入主密码')
  .max(VAULT_MAX_MASTER_PASSWORD_LENGTH, '主密码过长')
  .refine((value) => !/\0/.test(value), '主密码包含非法控制字符');

export const VaultEntryPayloadSchema = z.object({
  id: VaultIdSchema,
  title: z.string().trim().min(1, '标题不能为空').max(120, '标题过长'),
  category: VaultCategorySchema,
  username: z.string().max(256).default(''),
  password: z.string().max(4096),
  peerIds: z.array(z.string().trim().min(1).max(128)).max(64).default([]),
  peerHosts: z.array(z.string().trim().min(1).max(256)).max(64).default([]),
  urls: z.array(z.string().trim().min(1).max(512)).max(32).default([]),
  appPackages: z.array(z.string().trim().min(1).max(256)).max(32).default([]),
  totp: VaultTotpConfigSchema.nullable().default(null),
  customFields: z.array(VaultCustomFieldSchema).max(20).default([]),
  tags: z.array(z.string().trim().min(1).max(40)).max(16).default([]),
  favorite: z.boolean().default(false),
  notes: z.string().max(4000).default(''),
  autoSubmit: z.boolean().default(true),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type VaultEntryPayload = z.infer<typeof VaultEntryPayloadSchema>;

export const VaultEncryptedEntrySchema = z
  .object({
    id: VaultIdSchema,
    updatedAt: z.number().int().nonnegative(),
    deletedAt: z.number().int().nonnegative().nullable(),
    iv: z.string().max(64),
    ciphertext: z.string().max(262144),
  })
  .superRefine((entry, ctx) => {
    if (entry.deletedAt !== null) {
      if (entry.iv !== '' || entry.ciphertext !== '') {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: '已删除条目的密文与 IV 必须置空',
        });
      }
      return;
    }
    if (entry.iv.length === 0 || entry.ciphertext.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: '有效条目缺少加密 IV 或密文',
      });
    }
  });
export type VaultEncryptedEntry = z.infer<typeof VaultEncryptedEntrySchema>;

export const VaultKdfParamsSchema = z.object({
  alg: z.literal(VAULT_KDF_ALG),
  iterations: z.number().int().min(1).max(VAULT_MAX_KDF_ITERATIONS),
  salt: z.string().min(1).max(128),
});
export type VaultKdfParams = z.infer<typeof VaultKdfParamsSchema>;

export const VaultKeyCheckSchema = z.object({
  iv: z.string().min(1).max(64),
  ciphertext: z.string().min(1).max(256),
});
export type VaultKeyCheck = z.infer<typeof VaultKeyCheckSchema>;

export const VaultRecoverySlotSchema = z.object({
  version: z.literal(1),
  createdAt: z.number().int().nonnegative(),
  kdf: VaultKdfParamsSchema,
  wrappedMasterKey: VaultKeyCheckSchema,
});
export type VaultRecoverySlot = z.infer<typeof VaultRecoverySlotSchema>;

export function areRecoverySlotsEqual(
  a: VaultRecoverySlot | null | undefined,
  b: VaultRecoverySlot | null | undefined,
): boolean {
  const left = a ?? null;
  const right = b ?? null;
  if (left === null && right === null) {
    return true;
  }
  if (left === null || right === null) {
    return false;
  }
  return (
    left.version === right.version &&
    left.createdAt === right.createdAt &&
    left.kdf.alg === right.kdf.alg &&
    left.kdf.iterations === right.kdf.iterations &&
    left.kdf.salt === right.kdf.salt &&
    left.wrappedMasterKey.iv === right.wrappedMasterKey.iv &&
    left.wrappedMasterKey.ciphertext === right.wrappedMasterKey.ciphertext
  );
}

export const VaultEnvelopeSchema = z.object({
  schemaVersion: z.literal(VAULT_SCHEMA_VERSION),
  vaultId: VaultIdSchema,
  keyEpoch: z.number().int().min(1),
  revision: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  kdf: VaultKdfParamsSchema,
  keyCheck: VaultKeyCheckSchema,
  recoverySlot: VaultRecoverySlotSchema.nullable().optional().default(null),
  entries: z.array(VaultEncryptedEntrySchema).max(VAULT_MAX_ENTRIES),
});
export type VaultEnvelope = z.infer<typeof VaultEnvelopeSchema>;

export const VaultStatusSnapshotSchema = z.object({
  initialized: z.boolean(),
  unlocked: z.boolean(),
  vaultId: z.string().nullable(),
  keyEpoch: z.number().int().nonnegative(),
  revision: z.number().int().nonnegative(),
  entryCount: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative().nullable(),
  autoLockSeconds: z.number().int().positive(),
  lockAt: z.number().int().nonnegative().nullable(),
  touchIdAvailable: z.boolean(),
  touchIdEnabled: z.boolean(),
  biometricSealed: z.boolean(),
  hasRecoveryKey: z.boolean().default(false),
  recoveryKeyCreatedAt: z.number().int().nonnegative().nullable().default(null),
  recoveryTotpBound: z.boolean().default(false),
  autoBackup: VaultAutoBackupConfigSchema.default(createDefaultVaultAutoBackupConfig),
});
export type VaultStatusSnapshot = z.infer<typeof VaultStatusSnapshotSchema>;

export const VaultUpdatedMetaSchema = z.object({
  vaultId: VaultIdSchema,
  keyEpoch: z.number().int().min(1),
  revision: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});
export type VaultUpdatedMeta = z.infer<typeof VaultUpdatedMetaSchema>;

export const VaultPushEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('vault_status_changed'),
    status: VaultStatusSnapshotSchema,
  }),
  z.object({
    type: z.literal('vault_updated'),
    meta: VaultUpdatedMetaSchema,
    status: VaultStatusSnapshotSchema,
  }),
  z.object({
    type: z.literal('vault_open_main'),
  }),
  z.object({
    type: z.literal('vault_git_sync_changed'),
    gitSync: VaultGitSyncConfigSchema,
  }),
  z.object({
    type: z.literal('vault_handoff_consumed'),
    sessionId: z.string().min(1).max(64),
  }),
]);
export type VaultPushEvent = z.infer<typeof VaultPushEventSchema>;

// ---------------------------------------------------------------------------
// IPC Input & Result Contracts
// ---------------------------------------------------------------------------

export const VaultCreateInputSchema = z.object({
  masterPassword: VaultNewMasterPasswordSchema,
  enableTouchId: z.boolean().optional().default(false),
});
export type VaultCreateInput = z.input<typeof VaultCreateInputSchema>;

export const VaultUnlockWithPasswordInputSchema = z.object({
  masterPassword: VaultUnlockPasswordSchema,
});
export type VaultUnlockWithPasswordInput = z.infer<typeof VaultUnlockWithPasswordInputSchema>;

export const VaultSetTouchIdEnabledInputSchema = z.object({
  enabled: z.boolean(),
});
export type VaultSetTouchIdEnabledInput = z.infer<typeof VaultSetTouchIdEnabledInputSchema>;

export const VaultUpsertEntryInputSchema = z
  .object({
    id: VaultIdSchema.optional(),
    title: z.string().trim().min(1, '标题不能为空').max(120, '标题过长'),
    category: VaultCategorySchema.default('general'),
    username: z.string().max(256).default(''),
    password: z.string().max(4096, '密码过长').default(''),
    peerIds: z.array(z.string().trim().min(1).max(128)).max(64).default([]),
    peerHosts: z.array(z.string().trim().min(1).max(256)).max(64).default([]),
    urls: z.array(z.string().trim().min(1).max(512)).max(32).default([]),
    appPackages: z.array(z.string().trim().min(1).max(256)).max(32).default([]),
    totp: VaultTotpConfigSchema.nullable().default(null),
    customFields: z.array(VaultCustomFieldSchema).max(20).default([]),
    tags: z.array(z.string().trim().min(1).max(40)).max(16).default([]),
    favorite: z.boolean().default(false),
    notes: z.string().max(4000).default(''),
    autoSubmit: z.boolean().default(true),
  })
  .superRefine((input, ctx) => {
    if (input.password.length === 0 && input.totp === null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['password'],
        message: '密码或 2FA 动态码密钥至少填写一项',
      });
    }
  });
export type VaultUpsertEntryInput = z.input<typeof VaultUpsertEntryInputSchema>;

export const VaultUpdateBackupConfigInputSchema = z.object({
  enabled: z.boolean().optional(),
  dirPath: z
    .string()
    .max(1024, '备份目录路径过长')
    .refine((value) => !/[\0\r\n]/.test(value), '备份目录路径包含非法控制字符')
    .nullable()
    .optional(),
  maxSnapshots: z.number().int().min(1).max(VAULT_MAX_BACKUP_SNAPSHOTS).optional(),
});
export type VaultUpdateBackupConfigInput = z.infer<typeof VaultUpdateBackupConfigInputSchema>;

export const VaultUpdateGitSyncConfigInputSchema = z.object({
  enabled: z.boolean().optional(),
  remoteUrl: z.string().max(VAULT_MAX_GIT_REMOTE_URL_LENGTH).nullable().optional(),
  branch: z.string().max(120).optional(),
  fileName: z.string().max(140).optional(),
  autoSync: z.boolean().optional(),
  pollIntervalMinutes: z
    .number()
    .int()
    .min(0)
    .max(VAULT_MAX_GIT_SYNC_POLL_MINUTES)
    .optional(),
});
export type VaultUpdateGitSyncConfigInput = z.infer<typeof VaultUpdateGitSyncConfigInputSchema>;

export const VaultGitSyncModeSchema = z.enum(['sync', 'adopt_remote', 'replace_remote']);
export type VaultGitSyncMode = z.infer<typeof VaultGitSyncModeSchema>;

export const VaultRunGitSyncInputSchema = z
  .object({
    mode: VaultGitSyncModeSchema.optional().default('sync'),
  })
  .optional();
export type VaultRunGitSyncInput = z.input<typeof VaultRunGitSyncInputSchema>;

export const VaultTestGitRemoteInputSchema = z.object({
  remoteUrl: z.string().min(1, '请输入 Git 仓库地址').max(VAULT_MAX_GIT_REMOTE_URL_LENGTH),
  branch: z.string().max(120).optional().default(VAULT_DEFAULT_GIT_SYNC_BRANCH),
});
export type VaultTestGitRemoteInput = z.input<typeof VaultTestGitRemoteInputSchema>;

export const VaultChangeMasterPasswordInputSchema = z.object({
  currentPassword: VaultUnlockPasswordSchema,
  newPassword: VaultNewMasterPasswordSchema,
  generateNewRecoveryKey: z.boolean().optional().default(false),
});
export type VaultChangeMasterPasswordInput = z.input<typeof VaultChangeMasterPasswordInputSchema>;

export const VaultResetWithRecoveryKeyInputSchema = z.object({
  recoveryKey: z.string().min(1, '请输入应急恢复码').max(512, '应急恢复码过长'),
  newPassword: VaultNewMasterPasswordSchema,
});
export type VaultResetWithRecoveryKeyInput = z.infer<typeof VaultResetWithRecoveryKeyInputSchema>;

export const VaultConfirmRecoveryTotpInputSchema = z.object({
  code: z.string().trim().min(1, '请输入 6 位动态验证码').max(32, '动态验证码格式无效'),
});
export type VaultConfirmRecoveryTotpInput = z.infer<typeof VaultConfirmRecoveryTotpInputSchema>;

export const VaultDisableRecoveryTotpInputSchema = z
  .object({
    code: z.string().max(32, '动态验证码格式无效').optional(),
  })
  .optional();
export type VaultDisableRecoveryTotpInput = z.infer<typeof VaultDisableRecoveryTotpInputSchema>;

export const VaultResetWithTouchIdInputSchema = z.object({
  newPassword: VaultNewMasterPasswordSchema,
  totpCode: z.string().max(32, '动态验证码格式无效').optional(),
  generateNewRecoveryKey: z.boolean().optional().default(false),
});
export type VaultResetWithTouchIdInput = z.input<typeof VaultResetWithTouchIdInputSchema>;

export const VaultCopySecretInputSchema = z.object({
  text: z.string().min(1, '复制内容不能为空').max(4096, '复制内容过长'),
  ttlMs: z
    .number()
    .int()
    .min(1_000)
    .max(VAULT_MAX_CLIPBOARD_CLEAR_MS)
    .optional(),
});
export type VaultCopySecretInput = z.infer<typeof VaultCopySecretInputSchema>;

export const VaultImportFileInputSchema = z
  .object({
    replace: z.boolean().optional(),
  })
  .optional();
export type VaultImportFileInput = z.infer<typeof VaultImportFileInputSchema>;

export const VaultSyncRequestBodySchema = z.object({
  envelope: VaultEnvelopeSchema.nullable(),
  replace: z.boolean().optional(),
});
export type VaultSyncRequestBody = z.infer<typeof VaultSyncRequestBodySchema>;

export type VaultConflictKind = 'vault_id_mismatch' | 'vault_key_epoch_stale';

export type VaultSyncResult =
  | {
      readonly ok: true;
      readonly envelope: VaultEnvelope | null;
      readonly merged: boolean;
      readonly replaced: boolean;
    }
  | {
      readonly ok: false;
      readonly conflict: 'vault_id_mismatch';
      readonly remoteVaultId: string;
      readonly remoteKeyEpoch: number;
      readonly message: string;
    }
  | {
      readonly ok: false;
      readonly conflict: 'vault_key_epoch_stale';
      readonly envelope: VaultEnvelope;
      readonly message: string;
    }
  | {
      readonly ok: false;
      readonly error: 'invalid_envelope';
      readonly message: string;
    };

export type VaultStatusResult =
  | {
      readonly ok: true;
      readonly status: VaultStatusSnapshot;
    }
  | {
      readonly ok: false;
      readonly message: string;
      readonly locked?: boolean;
      readonly status?: VaultStatusSnapshot;
    };

export type VaultChangeMasterPasswordResult =
  | {
      readonly ok: true;
      readonly status: VaultStatusSnapshot;
      readonly recoveryKey?: string;
      readonly qrUri?: string;
    }
  | {
      readonly ok: false;
      readonly message: string;
      readonly status?: VaultStatusSnapshot;
    };

export type VaultGenerateRecoveryKeyResult =
  | {
      readonly ok: true;
      readonly recoveryKey: string;
      readonly qrUri: string;
      readonly createdAt: number;
      readonly status: VaultStatusSnapshot;
    }
  | {
      readonly ok: false;
      readonly message: string;
      readonly locked?: boolean;
      readonly status?: VaultStatusSnapshot;
    };

export type VaultBeginRecoveryTotpResult =
  | {
      readonly ok: true;
      readonly secret: string;
      readonly otpauthUri: string;
      readonly status: VaultStatusSnapshot;
    }
  | {
      readonly ok: false;
      readonly message: string;
      readonly locked?: boolean;
      readonly status?: VaultStatusSnapshot;
    };

export type VaultResetWithTouchIdResult =
  | {
      readonly ok: true;
      readonly status: VaultStatusSnapshot;
      readonly recoveryKey?: string;
      readonly qrUri?: string;
    }
  | {
      readonly ok: false;
      readonly message: string;
      readonly status?: VaultStatusSnapshot;
    };

export type VaultEntriesResult =
  | {
      readonly ok: true;
      readonly entries: VaultEntryPayload[];
      readonly status: VaultStatusSnapshot;
    }
  | {
      readonly ok: false;
      readonly message: string;
      readonly locked?: boolean;
      readonly status?: VaultStatusSnapshot;
    };

export type VaultEntryResult =
  | {
      readonly ok: true;
      readonly entry: VaultEntryPayload;
      readonly status: VaultStatusSnapshot;
    }
  | {
      readonly ok: false;
      readonly message: string;
      readonly locked?: boolean;
      readonly status?: VaultStatusSnapshot;
    };

export type VaultDeleteEntryResult =
  | {
      readonly ok: true;
      readonly id: string;
      readonly status: VaultStatusSnapshot;
    }
  | {
      readonly ok: false;
      readonly message: string;
      readonly locked?: boolean;
      readonly status?: VaultStatusSnapshot;
    };

export type VaultCopySecretResult =
  | {
      readonly ok: true;
      readonly clearAfterMs: number;
    }
  | {
      readonly ok: false;
      readonly message: string;
    };

export const VAULT_HANDOFF_DEFAULT_TTL_MS = 60_000;
export const VAULT_HANDOFF_MIN_TTL_MS = 15_000;
export const VAULT_HANDOFF_MAX_TTL_MS = 120_000;

export const VaultCreateUnlockHandoffInputSchema = z
  .object({
    ttlMs: z
      .number()
      .int()
      .min(VAULT_HANDOFF_MIN_TTL_MS)
      .max(VAULT_HANDOFF_MAX_TTL_MS)
      .optional(),
  })
  .optional();
export type VaultCreateUnlockHandoffInput = z.infer<typeof VaultCreateUnlockHandoffInputSchema>;

export const VaultCancelUnlockHandoffInputSchema = z
  .object({
    sessionId: z
      .string()
      .regex(/^[0-9a-f]{32}$/, '无效的授权会话 ID')
      .optional(),
  })
  .optional();
export type VaultCancelUnlockHandoffInput = z.infer<typeof VaultCancelUnlockHandoffInputSchema>;

export const VaultClaimUnlockHandoffRequestSchema = z.object({
  sessionId: z.string().regex(/^[0-9a-f]{32}$/, '无效的授权会话 ID'),
});
export type VaultClaimUnlockHandoffRequest = z.infer<typeof VaultClaimUnlockHandoffRequestSchema>;

export type VaultCreateUnlockHandoffResult =
  | {
      readonly ok: true;
      readonly sessionId: string;
      readonly qrUri: string;
      readonly vaultId: string;
      readonly keyEpoch: number;
      readonly expiresAt: number;
      readonly ttlMs: number;
    }
  | {
      readonly ok: false;
      readonly message: string;
      readonly locked?: boolean;
      readonly status?: VaultStatusSnapshot;
    };

export type VaultClaimUnlockHandoffResult =
  | {
      readonly ok: true;
      readonly vaultId: string;
      readonly keyEpoch: number;
      readonly iv: string;
      readonly ciphertext: string;
      readonly envelope: VaultEnvelope;
    }
  | {
      readonly ok: false;
      readonly error: 'handoff_expired' | 'handoff_invalid';
      readonly message: string;
    };

export const VaultOpenMacPasswordsInputSchema = z
  .object({
    otpauthUri: z
      .string()
      .max(2048, 'otpauth 链接过长')
      .refine((value) => {
        if (!/^otpauth:\/\/totp\//i.test(value) || /[\u0000-\u001f\u007f\s]/.test(value)) {
          return false;
        }
        try {
          const parsed = new URL(value);
          return parsed.protocol === 'otpauth:' && parsed.hostname.toLowerCase() === 'totp';
        } catch {
          return false;
        }
      }, '仅支持合法的 otpauth://totp/ 链接')
      .optional(),
  })
  .optional();
export type VaultOpenMacPasswordsInput = z.infer<typeof VaultOpenMacPasswordsInputSchema>;

export type VaultOpenMacPasswordsResult =
  | {
      readonly ok: true;
      readonly target: 'passwords_app' | 'system_settings' | 'otpauth_url';
    }
  | {
      readonly ok: false;
      readonly message: string;
    };

export type VaultExportFileResult =
  | {
      readonly ok: true;
      readonly filePath: string;
      readonly entryCount: number;
    }
  | {
      readonly ok: false;
      readonly canceled?: boolean;
      readonly message: string;
    };

export type VaultImportFileResult =
  | {
      readonly ok: true;
      readonly merged: boolean;
      readonly replaced: boolean;
      readonly status: VaultStatusSnapshot;
    }
  | {
      readonly ok: false;
      readonly canceled?: boolean;
      readonly conflict?: VaultConflictKind;
      readonly remoteVaultId?: string;
      readonly remoteKeyEpoch?: number;
      readonly message: string;
    };

export type VaultPickBackupDirResult =
  | { readonly canceled: true }
  | { readonly canceled: false; readonly dirPath: string };

export type VaultRunBackupResult =
  | {
      readonly ok: true;
      readonly latestPath: string;
      readonly snapshotPath: string;
      readonly status: VaultStatusSnapshot;
    }
  | {
      readonly ok: false;
      readonly message: string;
      readonly status?: VaultStatusSnapshot;
    };

export type VaultGitSyncConfigResult =
  | {
      readonly ok: true;
      readonly gitSync: VaultGitSyncConfig;
    }
  | {
      readonly ok: false;
      readonly message: string;
      readonly gitSync?: VaultGitSyncConfig;
    };

export type VaultTestGitRemoteResult =
  | {
      readonly ok: true;
      readonly remoteReachable: true;
      readonly branchExists: boolean;
      readonly headSha: string | null;
      readonly message: string;
    }
  | {
      readonly ok: false;
      readonly remoteReachable: false;
      readonly branchExists: false;
      readonly headSha: null;
      readonly message: string;
    };

export type VaultGitSyncResult =
  | {
      readonly ok: true;
      readonly pulled: boolean;
      readonly pushed: boolean;
      readonly merged: boolean;
      readonly replaced: boolean;
      readonly commitSha: string | null;
      readonly gitSync: VaultGitSyncConfig;
      readonly status?: VaultStatusSnapshot;
      readonly message: string;
    }
  | {
      readonly ok: false;
      readonly state: 'offline' | 'conflict' | 'error';
      readonly conflict?: VaultConflictKind;
      readonly remoteVaultId?: string;
      readonly remoteKeyEpoch?: number;
      readonly gitSync: VaultGitSyncConfig;
      readonly status?: VaultStatusSnapshot;
      readonly message: string;
    };

export interface SpacefoldDeskVaultApi {
  getStatus: () => Promise<VaultStatusSnapshot>;
  createVault: (input: VaultCreateInput) => Promise<VaultStatusResult>;
  unlockWithPassword: (masterPassword: string) => Promise<VaultStatusResult>;
  unlockWithTouchId: () => Promise<VaultStatusResult>;
  lock: () => Promise<VaultStatusSnapshot>;
  setTouchIdEnabled: (enabled: boolean) => Promise<VaultStatusResult>;
  listEntries: () => Promise<VaultEntriesResult>;
  upsertEntry: (input: VaultUpsertEntryInput) => Promise<VaultEntryResult>;
  deleteEntry: (entryId: string) => Promise<VaultDeleteEntryResult>;
  changeMasterPassword: (
    input: VaultChangeMasterPasswordInput,
  ) => Promise<VaultChangeMasterPasswordResult>;
  generateRecoveryKey: () => Promise<VaultGenerateRecoveryKeyResult>;
  revokeRecoveryKey: () => Promise<VaultStatusResult>;
  resetMasterPasswordWithRecoveryKey: (
    input: VaultResetWithRecoveryKeyInput,
  ) => Promise<VaultStatusResult>;
  beginRecoveryTotpSetup: () => Promise<VaultBeginRecoveryTotpResult>;
  confirmRecoveryTotpSetup: (
    input: VaultConfirmRecoveryTotpInput,
  ) => Promise<VaultStatusResult>;
  disableRecoveryTotp: (
    input?: VaultDisableRecoveryTotpInput,
  ) => Promise<VaultStatusResult>;
  resetMasterPasswordWithTouchId: (
    input: VaultResetWithTouchIdInput,
  ) => Promise<VaultResetWithTouchIdResult>;
  copySecret: (input: VaultCopySecretInput) => Promise<VaultCopySecretResult>;
  openMacPasswordsApp: (
    input?: VaultOpenMacPasswordsInput,
  ) => Promise<VaultOpenMacPasswordsResult>;
  createUnlockHandoff: (
    input?: VaultCreateUnlockHandoffInput,
  ) => Promise<VaultCreateUnlockHandoffResult>;
  cancelUnlockHandoff: (input?: VaultCancelUnlockHandoffInput) => Promise<void>;
  exportEncryptedFile: () => Promise<VaultExportFileResult>;
  importEncryptedFile: (input?: VaultImportFileInput) => Promise<VaultImportFileResult>;
  pickBackupDir: () => Promise<VaultPickBackupDirResult>;
  updateBackupConfig: (input: VaultUpdateBackupConfigInput) => Promise<VaultStatusResult>;
  runBackupNow: () => Promise<VaultRunBackupResult>;
  getGitSyncStatus: () => Promise<VaultGitSyncConfig>;
  updateGitSyncConfig: (input: VaultUpdateGitSyncConfigInput) => Promise<VaultGitSyncConfigResult>;
  testGitSyncRemote: (input: VaultTestGitRemoteInput) => Promise<VaultTestGitRemoteResult>;
  runGitSyncNow: (input?: VaultRunGitSyncInput) => Promise<VaultGitSyncResult>;
  hideQuickAccess: () => Promise<void>;
  openMainFromQuickAccess: () => Promise<void>;
  onEvent: (listener: (event: VaultPushEvent) => void) => () => void;
}
