import { z } from 'zod';
import { isValidBase32Secret, normalizeBase32Secret } from './vault-totp';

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

export const VaultEnvelopeSchema = z.object({
  schemaVersion: z.literal(VAULT_SCHEMA_VERSION),
  vaultId: VaultIdSchema,
  keyEpoch: z.number().int().min(1),
  revision: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
  kdf: VaultKdfParamsSchema,
  keyCheck: VaultKeyCheckSchema,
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

export const VaultUpsertEntryInputSchema = z.object({
  id: VaultIdSchema.optional(),
  title: z.string().trim().min(1, '标题不能为空').max(120, '标题过长'),
  category: VaultCategorySchema.default('general'),
  username: z.string().max(256).default(''),
  password: z.string().min(1, '密码不能为空').max(4096, '密码过长'),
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

export const VaultChangeMasterPasswordInputSchema = z.object({
  currentPassword: VaultUnlockPasswordSchema,
  newPassword: VaultNewMasterPasswordSchema,
});
export type VaultChangeMasterPasswordInput = z.infer<typeof VaultChangeMasterPasswordInputSchema>;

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
  changeMasterPassword: (input: VaultChangeMasterPasswordInput) => Promise<VaultStatusResult>;
  copySecret: (input: VaultCopySecretInput) => Promise<VaultCopySecretResult>;
  exportEncryptedFile: () => Promise<VaultExportFileResult>;
  importEncryptedFile: (input?: VaultImportFileInput) => Promise<VaultImportFileResult>;
  pickBackupDir: () => Promise<VaultPickBackupDirResult>;
  updateBackupConfig: (input: VaultUpdateBackupConfigInput) => Promise<VaultStatusResult>;
  runBackupNow: () => Promise<VaultRunBackupResult>;
  hideQuickAccess: () => Promise<void>;
  openMainFromQuickAccess: () => Promise<void>;
  onEvent: (listener: (event: VaultPushEvent) => void) => () => void;
}
