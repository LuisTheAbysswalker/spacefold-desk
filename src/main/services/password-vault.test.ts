import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { VaultEnvelope, VaultPushEvent, VaultUpdatedMeta } from '../../shared/vault-types';
import {
  PASSWORD_VAULT_BACKUP_LATEST_FILENAME,
  PasswordVaultService,
  VaultLockedError,
  buildVaultEntryAad,
  buildVaultKeyCheckAad,
  decryptVaultBytes,
  deriveVaultMasterKey,
  encryptVaultBytes,
  type VaultClipboardLike,
} from './password-vault';
import type { SafeStorageLike } from './preferences';

const tempDirs: string[] = [];
const activeServices: PasswordVaultService[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'spacefold-vault-test-'));
  tempDirs.push(dir);
  return dir;
}

function createFakeSafeStorage(available = true): SafeStorageLike {
  const prefix = Buffer.from('SF_SEALED_V1:', 'utf8');
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plainText: string) => {
      if (!available) {
        throw new Error('safeStorage unavailable');
      }
      const raw = Buffer.from(plainText, 'utf8');
      const masked = Buffer.alloc(raw.length);
      for (let i = 0; i < raw.length; i += 1) {
        masked[i] = (raw[i] ?? 0) ^ 0x5a;
      }
      return Buffer.concat([prefix, masked]);
    },
    decryptString: (encrypted: Buffer) => {
      if (!available) {
        throw new Error('safeStorage unavailable');
      }
      if (!encrypted.subarray(0, prefix.length).equals(prefix)) {
        throw new Error('corrupt sealed blob');
      }
      const payload = encrypted.subarray(prefix.length);
      const raw = Buffer.alloc(payload.length);
      for (let i = 0; i < payload.length; i += 1) {
        raw[i] = (payload[i] ?? 0) ^ 0x5a;
      }
      return raw.toString('utf8');
    },
  };
}

function createFakeClipboard(initialText = ''): VaultClipboardLike & {
  getText(): string;
  setExternalText(text: string): void;
} {
  let value = initialText;
  return {
    readText: () => value,
    writeText: (text: string) => {
      value = text;
    },
    clear: () => {
      value = '';
    },
    getText: () => value,
    setExternalText: (text: string) => {
      value = text;
    },
  };
}

afterEach(async () => {
  vi.useRealTimers();
  for (const svc of activeServices.splice(0)) {
    svc.dispose();
    await svc.drainWrites();
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe('PasswordVaultService E2EE crypto & cross-language wire contract', () => {
  it('matches the exact deterministic cross-language PBKDF2-SHA256 + AES-256-GCM test vector', async () => {
    const password = 'Spacefold-Test-Master-2026!';
    const saltB64 = Buffer.alloc(32, 1).toString('base64');
    const iterations = 1000;
    const ivBuf = Buffer.alloc(12, 2);
    const ivB64 = ivBuf.toString('base64');
    const vaultId = 'vault-vector-1';
    const keyEpoch = 1;
    const plaintext = 'spacefold-vault-verify-v1';
    const aad = buildVaultKeyCheckAad(vaultId, keyEpoch);

    expect(aad).toBe('spacefold-vault-check:v1:vault-vector-1:1');
    expect(saltB64).toBe('AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE=');
    expect(ivB64).toBe('AgICAgICAgICAgIC');

    const derivedKey = await deriveVaultMasterKey(password, saltB64, iterations);
    const derivedKeyB64 = derivedKey.toString('base64');
    expect(derivedKey.length).toBe(32);
    expect(derivedKeyB64).toBe('TK2kejtNvyLS+8pThGptI34f5y5Kgh+phiaSTYteeS4=');

    const encrypted = encryptVaultBytes(derivedKey, Buffer.from(plaintext, 'utf8'), aad, ivBuf);
    expect(encrypted.iv).toBe(ivB64);
    expect(encrypted.ciphertext).toBe('XtsWAu88CKWZwiRA2ivcvqgZy7AbmssOxtt31qoa9hQUzm051mwuDMo=');

    const decrypted = decryptVaultBytes(derivedKey, encrypted.iv, encrypted.ciphertext, aad);
    expect(decrypted.toString('utf8')).toBe(plaintext);

    // Tampering with AAD or ciphertext/authTag must fail closed
    expect(() =>
      decryptVaultBytes(
        derivedKey,
        encrypted.iv,
        encrypted.ciphertext,
        buildVaultKeyCheckAad('vault-vector-2', keyEpoch),
      ),
    ).toThrow();
    expect(() =>
      decryptVaultBytes(
        derivedKey,
        encrypted.iv,
        encrypted.ciphertext,
        buildVaultKeyCheckAad(vaultId, 2),
      ),
    ).toThrow();

    const tamperedBytes = Buffer.from(encrypted.ciphertext, 'base64');
    tamperedBytes[tamperedBytes.length - 1] = (tamperedBytes[tamperedBytes.length - 1] ?? 0) ^ 0xff;
    expect(() =>
      decryptVaultBytes(derivedKey, encrypted.iv, tamperedBytes.toString('base64'), aad),
    ).toThrow();

    // Entry AAD format check
    expect(buildVaultEntryAad('vault-vector-1', 1, 'entry-42')).toBe(
      'spacefold-vault-entry:v1:vault-vector-1:1:entry-42',
    );
    derivedKey.fill(0);
  });

  it('enforces production minimum KDF iterations >= 600,000 when test override is not injected', async () => {
    const dir = await makeTempDir();
    // Create a low-iteration envelope using test helper service
    const helperDir = await makeTempDir();
    const helper = new PasswordVaultService({
      userDataPath: helperDir,
      minIterationsForTest: 1000,
      defaultIterations: 1000,
    });
    activeServices.push(helper);
    await helper.createVault({ masterPassword: 'Strong-Master-Password-1!' });
    const lowIterEnvelope = helper.getEnvelope();
    expect(lowIterEnvelope?.kdf.iterations).toBe(1000);

    // Production instance (default minIterations = 600_000) must reject low-iteration sync & import fail-closed
    const prodVault = new PasswordVaultService({ userDataPath: dir });
    activeServices.push(prodVault);

    const syncRes = await prodVault.syncEnvelope(lowIterEnvelope);
    expect(syncRes.ok).toBe(false);
    if (!syncRes.ok && 'error' in syncRes) {
      expect(syncRes.error).toBe('invalid_envelope');
      expect(syncRes.message).toContain('600000');
    } else {
      throw new Error('expected invalid_envelope rejection');
    }
    expect(prodVault.getStatus().initialized).toBe(false);
  });

  it('persists only opaque ciphertext on disk (0600), rejects wrong passwords, and wipes secrets on tombstone delete', async () => {
    const dir = await makeTempDir();
    let clock = 1_700_000_000_000;
    const events: VaultPushEvent[] = [];
    const updates: VaultUpdatedMeta[] = [];

    const svc = new PasswordVaultService({
      userDataPath: dir,
      minIterationsForTest: 1000,
      defaultIterations: 1000,
      now: () => clock,
      onEvent: (ev) => events.push(ev),
      onVaultUpdated: (meta) => updates.push(meta),
    });
    activeServices.push(svc);

    expect(svc.getStatus().initialized).toBe(false);
    expect(() => svc.listEntries()).toThrow(VaultLockedError);

    const createdStatus = await svc.createVault({ masterPassword: 'Correct-Master-Password!' });
    expect(createdStatus.initialized).toBe(true);
    expect(createdStatus.unlocked).toBe(true);
    expect(createdStatus.keyEpoch).toBe(1);
    expect(createdStatus.revision).toBe(1);
    expect(createdStatus.entryCount).toBe(0);

    clock += 1000;
    const added = await svc.upsertEntry({
      title: 'Mac Studio Lockscreen',
      category: 'system_login',
      username: 'lu-admin',
      password: 'Ultra-Secret-Lock-Password-9876!',
      peerIds: ['peer-mac-1'],
      peerHosts: ['mac-studio', '100.64.0.10'],
      notes: 'Confidential lockscreen credential',
      autoSubmit: true,
    });
    expect(added.title).toBe('Mac Studio Lockscreen');
    expect(svc.getStatus().entryCount).toBe(1);
    expect(svc.getStatus().revision).toBe(2);

    // Verify disk file has 0600 permissions and ZERO plaintext leakage
    const fileStat = await stat(svc.envelopePath);
    expect(fileStat.mode & 0o777).toBe(0o600);
    const rawDisk = await readFile(svc.envelopePath, 'utf8');
    expect(rawDisk).not.toContain('Ultra-Secret-Lock-Password-9876!');
    expect(rawDisk).not.toContain('Mac Studio Lockscreen');
    expect(rawDisk).not.toContain('lu-admin');
    expect(rawDisk).not.toContain('Confidential lockscreen credential');
    expect(rawDisk).not.toContain('Correct-Master-Password!');

    // Verify no event payload ever contained any plaintext password
    const serializedEvents = JSON.stringify(events);
    expect(serializedEvents).not.toContain('Ultra-Secret-Lock-Password-9876!');
    expect(serializedEvents).not.toContain('Correct-Master-Password!');
    expect(updates.length).toBeGreaterThanOrEqual(2);

    // Reload from disk in fresh instance -> locked by default, wrong password fails closed
    const reloaded = new PasswordVaultService({
      userDataPath: dir,
      minIterationsForTest: 1000,
      defaultIterations: 1000,
      now: () => clock,
    });
    activeServices.push(reloaded);
    expect(reloaded.getStatus().initialized).toBe(true);
    expect(reloaded.getStatus().unlocked).toBe(false);
    expect(reloaded.getStatus().entryCount).toBe(1);
    expect(() => reloaded.listEntries()).toThrow(VaultLockedError);

    await expect(reloaded.unlockWithPassword('Wrong-Password-123!')).rejects.toThrow(/主密码错误/);
    expect(reloaded.getStatus().unlocked).toBe(false);

    await reloaded.unlockWithPassword('Correct-Master-Password!');
    const listed = reloaded.listEntries();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.password).toBe('Ultra-Secret-Lock-Password-9876!');

    // Delete writes tombstone with empty iv & ciphertext so deleted secret is wiped immediately
    clock += 1000;
    await reloaded.deleteEntry(added.id);
    expect(reloaded.listEntries()).toHaveLength(0);
    expect(reloaded.getStatus().entryCount).toBe(0);

    const envAfterDelete = reloaded.getEnvelope();
    expect(envAfterDelete?.entries).toHaveLength(1);
    expect(envAfterDelete?.entries[0]?.deletedAt).not.toBeNull();
    expect(envAfterDelete?.entries[0]?.iv).toBe('');
    expect(envAfterDelete?.entries[0]?.ciphertext).toBe('');
  });

  it('merges opaque envelopes with deterministic LWW, handles vaultId mismatch & replace, and adopts keyEpoch rotation', async () => {
    const dirA = await makeTempDir();
    const dirB = await makeTempDir();
    const dirOther = await makeTempDir();
    let clock = 1_700_001_000_000;

    const deviceA = new PasswordVaultService({
      userDataPath: dirA,
      safeStorage: createFakeSafeStorage(true),
      canPromptTouchId: () => true,
      promptTouchId: async () => undefined,
      minIterationsForTest: 1000,
      defaultIterations: 1000,
      now: () => clock,
    });
    const deviceB = new PasswordVaultService({
      userDataPath: dirB,
      minIterationsForTest: 1000,
      defaultIterations: 1000,
      now: () => clock,
    });
    const otherVault = new PasswordVaultService({
      userDataPath: dirOther,
      minIterationsForTest: 1000,
      defaultIterations: 1000,
      now: () => clock,
    });
    activeServices.push(deviceA, deviceB, otherVault);

    await deviceA.createVault({ masterPassword: 'Shared-Master-Password!', enableTouchId: true });
    expect(deviceA.getStatus().biometricSealed).toBe(true);

    clock += 100;
    const entry1 = await deviceA.upsertEntry({
      id: 'entry-shared',
      title: 'Shared Box',
      category: 'ssh',
      username: 'ops',
      password: 'v1-password',
    });

    // Device B (empty) adopts Device A envelope without being unlocked
    const adoptRes = await deviceB.syncEnvelope(deviceA.getEnvelope());
    expect(adoptRes.ok).toBe(true);
    if (adoptRes.ok) {
      expect(adoptRes.merged).toBe(true);
      expect(adoptRes.replaced).toBe(false);
    }

    // Unlock Device B, edit entry-shared AND add entry-mobile
    await deviceB.unlockWithPassword('Shared-Master-Password!');
    clock += 500;
    await deviceB.upsertEntry({
      id: entry1.id,
      title: 'Shared Box Updated on Mobile',
      category: 'ssh',
      username: 'ops',
      password: 'v2-mobile-password',
    });
    clock += 100;
    await deviceB.upsertEntry({
      id: 'entry-mobile-only',
      title: 'Mobile Added Sudo',
      category: 'sudo',
      username: 'root',
      password: 'mobile-sudo-secret',
    });

    // Concurrently, Device A adds entry-desktop-only
    clock += 100;
    await deviceA.upsertEntry({
      id: 'entry-desktop-only',
      title: 'Desktop Added Login',
      category: 'system_login',
      username: 'lu',
      password: 'desktop-login-secret',
    });

    // Lock Device A -> sync MUST still work purely on ciphertext while locked!
    deviceA.lock();
    expect(deviceA.getStatus().unlocked).toBe(false);

    const mergeRes = await deviceA.syncEnvelope(deviceB.getEnvelope());
    expect(mergeRes.ok).toBe(true);
    if (!mergeRes.ok) throw new Error('expected LWW merge ok');
    expect(mergeRes.merged).toBe(true);
    expect(mergeRes.replaced).toBe(false);
    expect(mergeRes.envelope?.entries).toHaveLength(3);

    // Idempotent re-sync of identical merged envelope must not bump revision
    const revAfterMerge = mergeRes.envelope!.revision;
    const idempotentRes = await deviceA.syncEnvelope(mergeRes.envelope);
    expect(idempotentRes.ok).toBe(true);
    if (idempotentRes.ok) {
      expect(idempotentRes.merged).toBe(false);
      expect(idempotentRes.envelope?.revision).toBe(revAfterMerge);
    }

    // Unlock Device A and verify all 3 entries and LWW winner for entry-shared
    await deviceA.unlockWithPassword('Shared-Master-Password!');
    const mergedEntries = deviceA.listEntries();
    expect(mergedEntries.map((e) => e.id).sort()).toEqual([
      'entry-desktop-only',
      'entry-mobile-only',
      'entry-shared',
    ]);
    expect(mergedEntries.find((e) => e.id === 'entry-shared')?.password).toBe('v2-mobile-password');

    // Deterministic tie-breaker: equal updatedAt prefers deletedAt !== null tombstone
    const baseEnv = deviceA.getEnvelope()!;
    const liveDesktop = baseEnv.entries.find((e) => e.id === 'entry-desktop-only')!;
    const tieTombstoneEnv: VaultEnvelope = {
      ...baseEnv,
      entries: baseEnv.entries.map((e) =>
        e.id === liveDesktop.id
          ? { id: e.id, updatedAt: liveDesktop.updatedAt, deletedAt: liveDesktop.updatedAt, iv: '', ciphertext: '' }
          : e,
      ),
    };
    const tieRes = await deviceA.syncEnvelope(tieTombstoneEnv);
    expect(tieRes.ok).toBe(true);
    expect(deviceA.listEntries().find((e) => e.id === 'entry-desktop-only')).toBeUndefined();

    // KeyEpoch rotation on Device B -> sync to Device A must adopt new epoch, lock A, and invalidate sealed MK!
    await deviceB.syncEnvelope(deviceA.getEnvelope());
    await deviceB.changeMasterPassword('Shared-Master-Password!', 'Rotated-Master-Password-2!');
    expect(deviceB.getStatus().keyEpoch).toBe(2);

    const epochUpgradeRes = await deviceA.syncEnvelope(deviceB.getEnvelope());
    expect(epochUpgradeRes.ok).toBe(true);
    expect(deviceA.getStatus().keyEpoch).toBe(2);
    expect(deviceA.getStatus().unlocked).toBe(false);
    expect(deviceA.getStatus().biometricSealed).toBe(false);

    // Stale keyEpoch (v1) rejected with vault_key_epoch_stale
    const staleRes = await deviceA.syncEnvelope(baseEnv);
    expect(staleRes.ok).toBe(false);
    if (!staleRes.ok && 'conflict' in staleRes && staleRes.conflict === 'vault_key_epoch_stale') {
      expect(staleRes.envelope.keyEpoch).toBe(2);
    } else {
      throw new Error('expected vault_key_epoch_stale');
    }

    // Unlock A with rotated password works and retains active entries
    await deviceA.unlockWithPassword('Rotated-Master-Password-2!');
    expect(deviceA.listEntries().find((e) => e.id === 'entry-shared')?.password).toBe(
      'v2-mobile-password',
    );

    // Different vaultId fails closed unless replace: true
    await otherVault.createVault({ masterPassword: 'Other-Vault-Password!' });
    const mismatchRes = await deviceA.syncEnvelope(otherVault.getEnvelope());
    expect(mismatchRes.ok).toBe(false);
    if (!mismatchRes.ok && 'conflict' in mismatchRes && mismatchRes.conflict === 'vault_id_mismatch') {
      expect(mismatchRes.remoteVaultId).toBe(deviceA.getStatus().vaultId);
      expect(mismatchRes.remoteKeyEpoch).toBe(2);
    } else {
      throw new Error('expected vault_id_mismatch');
    }

    const replaceRes = await deviceA.syncEnvelope(otherVault.getEnvelope(), { replace: true });
    expect(replaceRes.ok).toBe(true);
    if (replaceRes.ok) {
      expect(replaceRes.replaced).toBe(true);
    }
    expect(deviceA.getStatus().vaultId).toBe(otherVault.getStatus().vaultId);
    expect(deviceA.getStatus().unlocked).toBe(false);
    expect(deviceA.getStatus().biometricSealed).toBe(false);
  });

  it('seals/unseals masterKey with Touch ID, fails closed if unavailable/canceled, and updates on master password change', async () => {
    const dir = await makeTempDir();
    let allowPrompt = true;
    const promptCalls: string[] = [];

    const vault = new PasswordVaultService({
      userDataPath: dir,
      safeStorage: createFakeSafeStorage(true),
      canPromptTouchId: () => true,
      promptTouchId: async (reason) => {
        promptCalls.push(reason);
        if (!allowPrompt) {
          throw new Error('User canceled authentication');
        }
      },
      minIterationsForTest: 1000,
      defaultIterations: 1000,
    });
    activeServices.push(vault);

    await vault.createVault({ masterPassword: 'TouchId-Master-Password!', enableTouchId: true });
    await vault.upsertEntry({
      title: 'Sudo Box',
      category: 'sudo',
      username: 'lu',
      password: 'sudo-secret-value',
    });

    // Sealed MK file must be 0600 and contain zero raw master key JSON
    const sealedStat = await stat(vault.sealedMasterKeyPath);
    expect(sealedStat.mode & 0o777).toBe(0o600);
    const sealedDisk = await readFile(vault.sealedMasterKeyPath, 'utf8');
    expect(sealedDisk).not.toContain('masterKeyB64');

    vault.lock();
    expect(vault.getStatus().unlocked).toBe(false);
    expect(vault.getStatus().biometricSealed).toBe(true);

    // User cancels Touch ID -> fails closed
    allowPrompt = false;
    await expect(vault.unlockWithTouchId()).rejects.toThrow(/Touch ID/);
    expect(vault.getStatus().unlocked).toBe(false);

    // User approves Touch ID -> unlocks cleanly
    allowPrompt = true;
    await vault.unlockWithTouchId();
    expect(vault.getStatus().unlocked).toBe(true);
    expect(promptCalls).toContain('解锁 Spacefold 密码库');
    expect(vault.listEntries()[0]?.password).toBe('sudo-secret-value');

    // Change master password re-seals Touch ID for new keyEpoch
    await vault.changeMasterPassword('TouchId-Master-Password!', 'TouchId-New-Password-2!');
    expect(vault.getStatus().keyEpoch).toBe(2);
    expect(vault.getStatus().biometricSealed).toBe(true);

    vault.lock();
    await vault.unlockWithTouchId();
    expect(vault.getStatus().unlocked).toBe(true);
    expect(vault.listEntries()[0]?.password).toBe('sudo-secret-value');

    // Fail-closed when safeStorage is unavailable
    const noSafeDir = await makeTempDir();
    const noSafeVault = new PasswordVaultService({
      userDataPath: noSafeDir,
      safeStorage: createFakeSafeStorage(false),
      canPromptTouchId: () => true,
      promptTouchId: async () => undefined,
      minIterationsForTest: 1000,
      defaultIterations: 1000,
    });
    activeServices.push(noSafeVault);
    expect(noSafeVault.getStatus().touchIdAvailable).toBe(false);
    await expect(
      noSafeVault.createVault({ masterPassword: 'Master-No-Keychain!', enableTouchId: true }),
    ).rejects.toThrow(/Touch ID|钥匙串/);
  });

  it('auto-locks after idle timeout, zeroes masterKey, and auto-clears clipboard only if unchanged', async () => {
    vi.useFakeTimers();
    const dir = await makeTempDir();
    const clip = createFakeClipboard();

    const vault = new PasswordVaultService({
      userDataPath: dir,
      clipboard: clip,
      autoLockSeconds: 5,
      minIterationsForTest: 1000,
      defaultIterations: 1000,
      now: () => Date.now(),
    });
    activeServices.push(vault);

    await vault.createVault({ masterPassword: 'AutoLock-Password-1!' });
    expect(vault.getStatus().unlocked).toBe(true);

    // Copy secret -> concealed and auto-cleared after 30s
    vault.copySecretWithAutoClear('top-secret-password', 30_000);
    expect(clip.getText()).toBe('top-secret-password');
    expect(vault.isClipboardTextConcealed('top-secret-password')).toBe(true);
    expect(vault.isClipboardTextConcealed('other-text')).toBe(false);

    // Advance 5s -> vault auto-locks
    await vi.advanceTimersByTimeAsync(5_000);
    expect(vault.getStatus().unlocked).toBe(false);
    expect(() => vault.listEntries()).toThrow(VaultLockedError);

    // Advance remaining 25s -> clipboard is cleared because it still holds the secret
    await vi.advanceTimersByTimeAsync(25_000);
    expect(clip.getText()).toBe('');
    expect(vault.isClipboardTextConcealed('top-secret-password')).toBe(false);

    // Copy secret again, but user overwrites clipboard before timer fires -> must NOT clobber user text!
    vault.copySecretWithAutoClear('second-secret', 10_000);
    expect(clip.getText()).toBe('second-secret');
    clip.setExternalText('user-copied-url');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(clip.getText()).toBe('user-copied-url');
  });

  it('maintains 100% backward compatibility with V1.0 legacy entries and roundtrips V1.1 extended fields', async () => {
    const dir = await makeTempDir();
    const clock = 1_700_002_000_000;

    const svc = new PasswordVaultService({
      userDataPath: dir,
      minIterationsForTest: 1000,
      defaultIterations: 1000,
      now: () => clock,
    });
    activeServices.push(svc);

    await svc.createVault({ masterPassword: 'Compat-Master-Password!' });
    const baseEnvelope = svc.getEnvelope()!;
    const masterKey = await deriveVaultMasterKey(
      'Compat-Master-Password!',
      baseEnvelope.kdf.salt,
      baseEnvelope.kdf.iterations,
    );

    // Manually construct a strict V1.0 legacy payload (missing urls, appPackages, totp, customFields, tags, favorite)
    const legacyPayload = {
      id: 'legacy-v1-entry',
      title: 'Legacy V1 SSH Host',
      category: 'ssh',
      username: 'ubuntu',
      password: 'Legacy-V1-Secret-Password!',
      peerIds: ['peer-old-1'],
      peerHosts: ['100.64.0.88'],
      notes: 'Created before Phase 1 upgrade',
      autoSubmit: false,
      createdAt: clock - 5000,
      updatedAt: clock - 1000,
    };
    const encryptedLegacy = encryptVaultBytes(
      masterKey,
      Buffer.from(JSON.stringify(legacyPayload), 'utf8'),
      buildVaultEntryAad(baseEnvelope.vaultId, baseEnvelope.keyEpoch, legacyPayload.id),
    );
    masterKey.fill(0);

    const legacyEnvelope: VaultEnvelope = {
      ...baseEnvelope,
      revision: baseEnvelope.revision + 1,
      entries: [
        {
          id: legacyPayload.id,
          updatedAt: legacyPayload.updatedAt,
          deletedAt: null,
          iv: encryptedLegacy.iv,
          ciphertext: encryptedLegacy.ciphertext,
        },
      ],
    };

    const syncRes = await svc.syncEnvelope(legacyEnvelope);
    expect(syncRes.ok).toBe(true);

    // Upsert a full V1.1 entry with all new fields + favorite pinned
    const fullEntry = await svc.upsertEntry({
      title: 'GitHub Enterprise',
      category: 'web_app',
      username: 'lu@company.dev',
      password: 'GitHub-V11-Super-Password!',
      urls: ['https://github.com', 'https://github.com', 'api.github.com'],
      appPackages: ['com.github.android'],
      totp: {
        secret: 'gezd-gnbv gy3t qojq gezd gnbv gy3t qojq====',
        issuer: 'GitHub',
        account: 'lu@company.dev',
        digits: 6,
        period: 30,
        algorithm: 'SHA1',
      },
      customFields: [
        { label: 'Recovery Code', value: 'REC-9988-7766', hidden: true },
        { label: 'Org', value: 'Spacefold', hidden: false },
      ],
      tags: ['work', 'git', 'work'],
      favorite: true,
    });

    expect(fullEntry.category).toBe('web_app');
    expect(fullEntry.urls).toEqual(['https://github.com', 'api.github.com']);
    expect(fullEntry.appPackages).toEqual(['com.github.android']);
    expect(fullEntry.totp?.secret).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect(fullEntry.tags).toEqual(['work', 'git']);
    expect(fullEntry.favorite).toBe(true);
    expect(fullEntry.customFields).toHaveLength(2);

    // Verify ZERO plaintext TOTP secret / custom field / URL leaks on disk
    const rawDisk = await readFile(svc.envelopePath, 'utf8');
    expect(rawDisk).not.toContain('GEZDGNBVGY3TQOJQ');
    expect(rawDisk).not.toContain('REC-9988-7766');
    expect(rawDisk).not.toContain('github.com');
    expect(rawDisk).not.toContain('GitHub-V11-Super-Password!');

    // Reload from disk and verify both V1.0 legacy and V1.1 full entries decrypt cleanly (favorite pinned first)
    const reloaded = new PasswordVaultService({
      userDataPath: dir,
      minIterationsForTest: 1000,
      defaultIterations: 1000,
    });
    activeServices.push(reloaded);
    await reloaded.unlockWithPassword('Compat-Master-Password!');
    const listed = reloaded.listEntries();
    expect(listed).toHaveLength(2);
    expect(listed[0]?.id).toBe(fullEntry.id);
    expect(listed[0]?.totp?.secret).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect(listed[0]?.customFields[0]).toEqual({
      label: 'Recovery Code',
      value: 'REC-9988-7766',
      hidden: true,
    });

    const decodedLegacy = listed[1]!;
    expect(decodedLegacy.id).toBe('legacy-v1-entry');
    expect(decodedLegacy.urls).toEqual([]);
    expect(decodedLegacy.appPackages).toEqual([]);
    expect(decodedLegacy.totp).toBeNull();
    expect(decodedLegacy.customFields).toEqual([]);
    expect(decodedLegacy.tags).toEqual([]);
    expect(decodedLegacy.favorite).toBe(false);
  });

  it('writes atomic 0600 rolling ciphertext backups, prunes oldest snapshots, preserves unrelated files, and soft-fails IO errors', async () => {
    const dir = await makeTempDir();
    const backupDir = await makeTempDir();
    const unrelatedFile = join(backupDir, 'keep-my-notes.txt');
    await writeFile(unrelatedFile, 'do not touch', 'utf8');

    let clock = 1_766_390_000_000;
    const events: VaultPushEvent[] = [];

    const svc = new PasswordVaultService({
      userDataPath: dir,
      minIterationsForTest: 1000,
      defaultIterations: 1000,
      now: () => clock,
      onEvent: (ev) => events.push(ev),
    });
    activeServices.push(svc);

    await svc.createVault({ masterPassword: 'Backup-Master-Password!' });

    // Enabling without dirPath fails closed
    await expect(svc.updateBackupConfig({ enabled: true })).rejects.toThrow(/备份目录/);

    // Configure rolling backup with maxSnapshots = 3
    const configuredStatus = await svc.updateBackupConfig({
      enabled: true,
      dirPath: backupDir,
      maxSnapshots: 3,
    });
    expect(configuredStatus.autoBackup.enabled).toBe(true);
    expect(configuredStatus.autoBackup.dirPath).toBe(backupDir);
    expect(configuredStatus.autoBackup.maxSnapshots).toBe(3);

    // Config file itself must be 0600
    const cfgStat = await stat(svc.backupConfigPath);
    expect(cfgStat.mode & 0o777).toBe(0o600);

    // Wait for initial auto-backup triggered on enable
    await svc.drainWrites();

    // Perform 4 more mutations so total revisions backed up > maxSnapshots (3)
    for (let i = 1; i <= 4; i += 1) {
      clock += 2_000;
      await svc.upsertEntry({
        title: `Secret Service ${i}`,
        category: 'api_secret',
        username: `svc-${i}`,
        password: `Ultra-Secret-Token-${i}-XYZ!`,
        totp: { secret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ' },
      });
    }
    await svc.drainWrites();

    const files = await readdir(backupDir);
    expect(files).toContain('keep-my-notes.txt');
    expect(files).toContain(PASSWORD_VAULT_BACKUP_LATEST_FILENAME);

    const snapshotFiles = files
      .filter((name) => /^spacefold-vault-\d{8}-\d{6}-r\d+\.sfvault$/.test(name))
      .sort();
    expect(snapshotFiles).toHaveLength(3);
    // Latest 3 revisions (r3, r4, r5) must be retained; older r1/r2 pruned
    expect(snapshotFiles.some((name) => name.includes('-r5.sfvault'))).toBe(true);
    expect(snapshotFiles.some((name) => name.includes('-r4.sfvault'))).toBe(true);
    expect(snapshotFiles.some((name) => name.includes('-r3.sfvault'))).toBe(true);
    expect(snapshotFiles.some((name) => name.includes('-r1.sfvault'))).toBe(false);

    // Verify 0600 mode and ZERO plaintext leakage in latest + snapshot backup files
    const latestPath = join(backupDir, PASSWORD_VAULT_BACKUP_LATEST_FILENAME);
    const latestStat = await stat(latestPath);
    expect(latestStat.mode & 0o777).toBe(0o600);
    const latestRaw = await readFile(latestPath, 'utf8');
    expect(latestRaw).not.toContain('Ultra-Secret-Token-4-XYZ!');
    expect(latestRaw).not.toContain('GEZDGNBVGY3TQOJQ');
    expect(latestRaw).not.toContain('Secret Service 4');
    expect(latestRaw).not.toContain('Backup-Master-Password!');

    const newestSnapPath = join(backupDir, snapshotFiles[snapshotFiles.length - 1]!);
    const snapStat = await stat(newestSnapPath);
    expect(snapStat.mode & 0o777).toBe(0o600);
    const snapRaw = await readFile(newestSnapPath, 'utf8');
    expect(snapRaw).not.toContain('Ultra-Secret-Token-4-XYZ!');

    expect(svc.getStatus().autoBackup.lastBackupError).toBeNull();
    expect(svc.getStatus().autoBackup.lastBackupAt).not.toBeNull();

    // Soft-fail test: point dirPath to an existing regular file so mkdir/stat fails
    const blockingFile = join(dir, 'not-a-directory');
    await writeFile(blockingFile, 'regular file', 'utf8');
    await svc.updateBackupConfig({ dirPath: blockingFile, enabled: true });
    await svc.drainWrites();

    // Primary vault write MUST still succeed even when auto-backup target fails!
    clock += 2_000;
    const savedDespiteBackupError = await svc.upsertEntry({
      title: 'Primary Still Saves',
      category: 'general',
      password: 'Primary-Write-Must-Not-Fail!',
    });
    expect(savedDespiteBackupError.title).toBe('Primary Still Saves');
    await svc.drainWrites();

    const statusAfterErr = svc.getStatus();
    expect(statusAfterErr.entryCount).toBe(5);
    expect(statusAfterErr.autoBackup.lastBackupError).not.toBeNull();
    expect(events.some((ev) => ev.type === 'vault_status_changed' && ev.status.autoBackup.lastBackupError !== null)).toBe(true);

    // Manual runBackupNow rejects cleanly with error
    await expect(svc.runBackupNow()).rejects.toThrow();
  });

  it('tracks isTouchIdPromptActive() accurately while macOS Touch ID prompt is open', async () => {
    const dir = await makeTempDir();
    let resolvePrompt: () => void = () => undefined;
    let sawActiveInsidePrompt = false;

    const svc = new PasswordVaultService({
      userDataPath: dir,
      safeStorage: createFakeSafeStorage(true),
      canPromptTouchId: () => true,
      promptTouchId: () =>
        new Promise<void>((resolve) => {
          sawActiveInsidePrompt = svc.isTouchIdPromptActive();
          resolvePrompt = resolve;
        }),
      minIterationsForTest: 1000,
      defaultIterations: 1000,
    });
    activeServices.push(svc);

    await svc.createVault({ masterPassword: 'TouchId-Hook-Password!', enableTouchId: true });
    svc.lock();
    expect(svc.isTouchIdPromptActive()).toBe(false);

    const unlockPromise = svc.unlockWithTouchId();
    expect(svc.isTouchIdPromptActive()).toBe(true);
    expect(sawActiveInsidePrompt).toBe(true);

    resolvePrompt();
    await unlockPromise;
    expect(svc.isTouchIdPromptActive()).toBe(false);
    expect(svc.getStatus().unlocked).toBe(true);
  });
});
