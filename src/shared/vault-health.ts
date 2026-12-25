import type { VaultEntryPayload } from './vault-types';

export interface VaultHealthReport {
  readonly score: number;
  readonly totalEntries: number;
  readonly weakIds: readonly string[];
  readonly reusedIds: readonly string[];
  readonly reusedGroupCount: number;
  readonly totpCount: number;
}

const WEAK_LENGTH_THRESHOLD = 12;

/**
 * Evaluates whether an individual password is weak (<12 chars or low character-class entropy).
 * Never logs or persists raw password content.
 */
export function isWeakVaultPassword(password: string): boolean {
  if (password.length < WEAK_LENGTH_THRESHOLD) {
    return true;
  }
  const hasLower = /[a-z]/.test(password);
  const hasUpper = /[A-Z]/.test(password);
  const hasDigit = /\d/.test(password);
  const hasSymbol = /[^A-Za-z0-9]/.test(password);
  const classCount = Number(hasLower) + Number(hasUpper) + Number(hasDigit) + Number(hasSymbol);

  if (classCount <= 1) {
    return true;
  }
  const uniqueChars = new Set(password).size;
  if (uniqueChars < 5) {
    return true;
  }
  if (password.length < 14 && classCount < 3) {
    return true;
  }
  return false;
}

/**
 * Pure in-memory password hygiene analyzer for unlocked vault entries.
 * Computes overall health score (0..100), weak entry IDs, reused password groups, and 2FA coverage
 * without persisting, serializing, or returning any plaintext passwords.
 */
export function analyzeVaultHealth(entries: readonly VaultEntryPayload[]): VaultHealthReport {
  const totalEntries = entries.length;
  if (totalEntries === 0) {
    return {
      score: 100,
      totalEntries: 0,
      weakIds: [],
      reusedIds: [],
      reusedGroupCount: 0,
      totpCount: 0,
    };
  }

  const weakIds: string[] = [];
  const passwordBuckets = new Map<string, string[]>();
  let totpCount = 0;
  let passwordEntryCount = 0;

  for (const entry of entries) {
    if (entry.totp !== null) {
      totpCount += 1;
    }
    // Pure 2FA entries without a password are not audited as weak passwords.
    if (entry.password.length > 0) {
      passwordEntryCount += 1;
      if (isWeakVaultPassword(entry.password)) {
        weakIds.push(entry.id);
      }
      const bucket = passwordBuckets.get(entry.password);
      if (bucket) {
        bucket.push(entry.id);
      } else {
        passwordBuckets.set(entry.password, [entry.id]);
      }
    }
  }

  const reusedIdSet = new Set<string>();
  let reusedGroupCount = 0;
  for (const ids of passwordBuckets.values()) {
    if (ids.length >= 2) {
      reusedGroupCount += 1;
      for (const id of ids) {
        reusedIdSet.add(id);
      }
    }
  }

  const reusedIds = entries
    .filter((entry) => reusedIdSet.has(entry.id))
    .map((entry) => entry.id);

  const denominator = Math.max(1, passwordEntryCount);
  const weakPenalty =
    weakIds.length > 0 ? Math.max(5, Math.round((weakIds.length / denominator) * 55)) : 0;
  const reusedPenalty =
    reusedIds.length > 0 ? Math.max(5, Math.round((reusedIds.length / denominator) * 45)) : 0;
  const score =
    passwordEntryCount === 0
      ? 100
      : Math.max(0, Math.min(100, 100 - weakPenalty - reusedPenalty));

  return {
    score,
    totalEntries,
    weakIds,
    reusedIds,
    reusedGroupCount,
    totpCount,
  };
}

export function getVaultHealthIssueIds(report: VaultHealthReport): ReadonlySet<string> {
  return new Set([...report.weakIds, ...report.reusedIds]);
}
