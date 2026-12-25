import { mkdir, readdir, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import {
  VAULT_GCM_TAG_BYTES,
  VAULT_IV_BYTES,
  VAULT_KEY_BYTES,
  VAULT_MAX_ENTRIES,
  VAULT_MAX_KDF_ITERATIONS,
  VAULT_SALT_BYTES,
  VAULT_SCHEMA_VERSION,
  VaultEncryptedEntrySchema,
  areRecoverySlotsEqual,
  type VaultEncryptedEntry,
  type VaultEnvelope,
  type VaultRecoverySlot,
} from '../../../shared/vault-types';
import { areEncryptedEntriesEqual, writeFileAtomic0600 } from '../service-utils';
import { decodeStrictBase64 } from './vault-crypto';

export const PASSWORD_VAULT_BACKUP_LATEST_FILENAME = 'spacefold-vault-latest.sfvault';

const VAULT_BACKUP_SNAPSHOT_RE = /^spacefold-vault-(\d{8})-(\d{6})-r(\d+)(?:-(\d+))?\.sfvault$/;

export function cloneEncryptedEntry(entry: VaultEncryptedEntry): VaultEncryptedEntry {
  return {
    id: entry.id,
    updatedAt: entry.updatedAt,
    deletedAt: entry.deletedAt,
    iv: entry.iv,
    ciphertext: entry.ciphertext,
  };
}

export function cloneRecoverySlot(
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

export function cloneEnvelope(envelope: VaultEnvelope): VaultEnvelope {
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

export function validateEnvelopeCryptoParams(
  envelope: VaultEnvelope,
  minIterations: number,
): string | null {
  if (envelope.kdf.iterations < minIterations) {
    return `KDF 迭代次数低于安全下限（要求 >= ${minIterations}）`;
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
    if (slot.kdf.iterations < minIterations) {
      return `应急恢复槽 KDF 迭代次数低于安全下限（要求 >= ${minIterations}）`;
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

export function dedupeTrimmedStrings(values: readonly string[]): string[] {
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

export function formatBackupTimestamp(nowMs: number): string {
  const d = new Date(nowMs);
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

export interface ParsedSnapshotName {
  readonly fileName: string;
  readonly stamp: string;
  readonly revision: number;
  readonly sequence: number;
}

export function parseSnapshotFileName(fileName: string): ParsedSnapshotName | null {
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

export function formatBackupError(err: unknown): string {
  if (err instanceof Error && err.message.trim().length > 0) {
    return err.message.trim().slice(0, 500);
  }
  return '写入自动加密备份失败';
}

export async function performEncryptedBackupOnDisk(params: {
  readonly envelope: VaultEnvelope;
  readonly dirPath: string;
  readonly maxSnapshots: number;
  readonly nowMs: number;
}): Promise<{ readonly latestPath: string; readonly snapshotPath: string }> {
  const { envelope, dirPath, maxSnapshots, nowMs } = params;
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
  const stamp = formatBackupTimestamp(nowMs);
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
