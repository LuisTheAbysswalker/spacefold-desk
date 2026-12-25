import {
  createCipheriv,
  createDecipheriv,
  pbkdf2,
  randomBytes,
  timingSafeEqual,
} from 'node:crypto';
import { z } from 'zod';
import {
  VAULT_GCM_TAG_BYTES,
  VAULT_IV_BYTES,
  VAULT_KEY_BYTES,
  VAULT_KEY_CHECK_PLAINTEXT,
  VAULT_KDF_ALG,
  VAULT_MAX_KDF_ITERATIONS,
  VAULT_RECOVERY_KEY_BYTES,
  VAULT_SALT_BYTES,
  VaultEntryPayloadSchema,
  VaultIdSchema,
  buildVaultRecoveryAad,
  buildVaultRecoveryQrUri,
  formatVaultRecoveryKey,
  type VaultEncryptedEntry,
  type VaultEntryPayload,
  type VaultEnvelope,
  type VaultRecoverySlot,
} from '../../../shared/vault-types';
import {
  encodeBase32Bytes,
  generateTotpCode,
  isValidBase32Secret,
} from '../../../shared/vault-totp';
import type { SafeStorageLike } from '../preferences';

export { buildVaultRecoveryAad };

export const RECOVERY_TOTP_SECRET_BYTES = 20;
export const RECOVERY_TOTP_MAX_FAILURES = 5;
export const RECOVERY_TOTP_LOCKOUT_MS = 5 * 60 * 1000;
export const RECOVERY_TOTP_PERIOD_SECONDS = 30;
export const RECOVERY_TOTP_DIGITS = 6 as const;
export const RECOVERY_TOTP_ALGORITHM = 'SHA1' as const;

const BASE64_STANDARD_RE = /^[A-Za-z0-9+/]+={0,2}$/;

export const SealedMasterKeyFileSchema = z.object({
  version: z.literal(1),
  mode: z.literal('safeStorage'),
  vaultId: VaultIdSchema,
  keyEpoch: z.number().int().min(1),
  data: z.string().min(1),
});

export const SealedMasterKeyInnerSchema = z.object({
  version: z.literal(1),
  vaultId: VaultIdSchema,
  keyEpoch: z.number().int().min(1),
  masterKeyB64: z.string().min(1),
});

export const SealedRecoveryTotpFileSchema = z.object({
  version: z.literal(1),
  mode: z.literal('safeStorage'),
  vaultId: VaultIdSchema,
  createdAt: z.number().int().nonnegative(),
  data: z.string().min(1),
});

export const SealedRecoveryTotpInnerSchema = z.object({
  version: z.literal(1),
  mode: z.literal('safeStorage'),
  vaultId: VaultIdSchema,
  secret: z.string().min(16).max(256),
  createdAt: z.number().int().nonnegative(),
});

export function decodeStrictBase64(value: string): Buffer | null {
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

export function buildVaultKeyCheckAad(vaultId: string, keyEpoch: number): string {
  return `spacefold-vault-check:v1:${vaultId}:${keyEpoch}`;
}

export function buildVaultEntryAad(vaultId: string, keyEpoch: number, entryId: string): string {
  return `spacefold-vault-entry:v1:${vaultId}:${keyEpoch}:${entryId}`;
}

export function buildVaultHandoffAad(
  vaultId: string,
  keyEpoch: number,
  sessionId: string,
): string {
  return `spacefold-vault-handoff:v1:${vaultId}:${keyEpoch}:${sessionId}`;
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

export function verifyKeyCheckWithMasterKey(masterKey: Buffer, envelope: VaultEnvelope): boolean {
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

export function encryptVaultEntryPayload(
  masterKey: Buffer,
  vaultId: string,
  keyEpoch: number,
  payload: VaultEntryPayload,
): { readonly iv: string; readonly ciphertext: string } {
  const plaintextBuf = Buffer.from(JSON.stringify(payload), 'utf8');
  try {
    return encryptVaultBytes(
      masterKey,
      plaintextBuf,
      buildVaultEntryAad(vaultId, keyEpoch, payload.id),
    );
  } finally {
    plaintextBuf.fill(0);
  }
}

export function decryptVaultEntryPayload(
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

export function generateEmergencyRecoveryKeyMaterial(): {
  readonly recoveryKey: string;
  readonly qrUri: string;
} {
  const rawKeyBytes = randomBytes(VAULT_RECOVERY_KEY_BYTES);
  try {
    const recoveryKey = formatVaultRecoveryKey(rawKeyBytes);
    const qrUri = buildVaultRecoveryQrUri(recoveryKey);
    return { recoveryKey, qrUri };
  } finally {
    rawKeyBytes.fill(0);
  }
}

export async function wrapMasterKeyIntoRecoverySlot(params: {
  readonly getMasterKey: () => Buffer;
  readonly vaultId: string;
  readonly keyEpoch: number;
  readonly recoveryKey: string;
  readonly iterations: number;
  readonly createdAt: number;
  readonly assertValidAfterKdf?: () => void;
}): Promise<VaultRecoverySlot> {
  const recoverySalt = randomBytes(VAULT_SALT_BYTES).toString('base64');
  const recoveryWrappingKey = await deriveVaultMasterKey(
    params.recoveryKey,
    recoverySalt,
    params.iterations,
  );
  try {
    params.assertValidAfterKdf?.();
    const wrappedMasterKey = encryptVaultBytes(
      recoveryWrappingKey,
      params.getMasterKey(),
      buildVaultRecoveryAad(params.vaultId, params.keyEpoch),
    );
    return {
      version: 1,
      createdAt: params.createdAt,
      kdf: {
        alg: VAULT_KDF_ALG,
        iterations: params.iterations,
        salt: recoverySalt,
      },
      wrappedMasterKey,
    };
  } finally {
    recoveryWrappingKey.fill(0);
  }
}

export async function unwrapMasterKeyFromRecoverySlot(params: {
  readonly envelope: VaultEnvelope;
  readonly recoverySlot: VaultRecoverySlot;
  readonly canonicalRecoveryKey: string;
  readonly assertValidAfterKdf?: () => void;
}): Promise<Buffer> {
  const { envelope, recoverySlot, canonicalRecoveryKey, assertValidAfterKdf } = params;
  const recoveryWrappingKey = await deriveVaultMasterKey(
    canonicalRecoveryKey,
    recoverySlot.kdf.salt,
    recoverySlot.kdf.iterations,
  );
  let recoveredMasterKey: Buffer | null = null;
  try {
    assertValidAfterKdf?.();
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
      recoveredMasterKey.fill(0);
      recoveredMasterKey = null;
      throw new Error('应急恢复槽解密出的主密钥长度异常');
    }
    if (!verifyKeyCheckWithMasterKey(recoveredMasterKey, envelope)) {
      recoveredMasterKey.fill(0);
      recoveredMasterKey = null;
      throw new Error('应急恢复码主密钥校验失败，已拒绝重设');
    }
    const result = recoveredMasterKey;
    recoveredMasterKey = null;
    return result;
  } finally {
    recoveryWrappingKey.fill(0);
    recoveredMasterKey?.fill(0);
  }
}

export function generateRecoveryTotpSetupMaterial(): {
  readonly secret: string;
  readonly otpauthUri: string;
} {
  const rawSecret = randomBytes(RECOVERY_TOTP_SECRET_BYTES);
  let secret: string;
  try {
    secret = encodeBase32Bytes(rawSecret);
  } finally {
    rawSecret.fill(0);
  }
  const otpauthUri = `otpauth://totp/Spacefold%20Vault:Master%20Recovery?secret=${secret}&issuer=Spacefold%20Vault&algorithm=${RECOVERY_TOTP_ALGORITHM}&digits=${RECOVERY_TOTP_DIGITS}&period=${RECOVERY_TOTP_PERIOD_SECONDS}`;
  return { secret, otpauthUri };
}

export function verifyTotpCodeConstantTime(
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

export function serializeSealedMasterKeyRecord(
  safeStorage: SafeStorageLike,
  masterKey: Buffer,
  vaultId: string,
  keyEpoch: number,
): string {
  const innerPayload = JSON.stringify({
    version: 1 as const,
    vaultId,
    keyEpoch,
    masterKeyB64: masterKey.toString('base64'),
  });
  const encrypted = safeStorage.encryptString(innerPayload);
  const outerRecord = {
    version: 1 as const,
    mode: 'safeStorage' as const,
    vaultId,
    keyEpoch,
    data: encrypted.toString('base64'),
  };
  return `${JSON.stringify(outerRecord)}\n`;
}

export function serializeSealedRecoveryTotpRecord(
  safeStorage: SafeStorageLike,
  vaultId: string,
  secret: string,
  createdAt: number,
): string {
  const innerPayload = JSON.stringify({
    version: 1 as const,
    mode: 'safeStorage' as const,
    vaultId,
    secret,
    createdAt,
  });
  const encrypted = safeStorage.encryptString(innerPayload);
  const outerRecord = {
    version: 1 as const,
    mode: 'safeStorage' as const,
    vaultId,
    createdAt,
    data: encrypted.toString('base64'),
  };
  return `${JSON.stringify(outerRecord)}\n`;
}

export function unsealRecoveryTotpSecretFromRaw(
  safeStorage: SafeStorageLike,
  rawFile: string,
  expectedVaultId: string,
): string {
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
