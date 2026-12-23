import { execFile } from 'node:child_process';
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import {
  validateVaultGitBranch,
  validateVaultGitFileName,
  validateVaultGitRemoteUrl,
  type VaultGitSyncConfig,
} from '../../shared/vault-types';
import { PasswordVaultService } from './password-vault';
import { VaultGitSyncService } from './vault-git-sync';

const execFileAsync = promisify(execFile);

const tempDirs: string[] = [];

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createBareRepo(baseDir: string, name = 'remote.git'): Promise<string> {
  const bareDir = join(baseDir, name);
  await execFileAsync('git', ['init', '--bare', bareDir], {
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return bareDir;
}

async function gitOutput(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', [...args], {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return stdout;
}

function createFastVault(
  userDataPath: string,
  options?: {
    readonly onVaultUpdated?: () => void;
    readonly now?: () => number;
  },
): PasswordVaultService {
  return new PasswordVaultService({
    userDataPath,
    defaultIterations: 1_000,
    minIterationsForTest: 1_000,
    now: options?.now,
    onVaultUpdated: options?.onVaultUpdated,
  });
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('VaultGitSync validation hardening', () => {
  it('accepts generic SSH and HTTPS URLs while rejecting unsafe or credential-embedded URLs', () => {
    expect(validateVaultGitRemoteUrl('git@github.com:your-name/my-private-vault.git')).toEqual({
      ok: true,
      url: 'git@github.com:your-name/my-private-vault.git',
    });
    expect(validateVaultGitRemoteUrl('git@gitlab.example.org:team/sub/vault.git')).toEqual({
      ok: true,
      url: 'git@gitlab.example.org:team/sub/vault.git',
    });
    expect(validateVaultGitRemoteUrl('ssh://git@git.example.net:2222/team/vault.git')).toEqual({
      ok: true,
      url: 'ssh://git@git.example.net:2222/team/vault.git',
    });
    expect(validateVaultGitRemoteUrl('https://git.example.com/team/private-vault.git')).toEqual({
      ok: true,
      url: 'https://git.example.com/team/private-vault.git',
    });

    const rejectedUrls = [
      '-oProxyCommand=touch /tmp/pwned',
      '--upload-pack=sh',
      'https://user:pass@example.com/team/vault.git',
      'https://token-only@example.com/team/vault.git',
      'https://:@example.com/team/vault.git',
      'ssh://user:secret@example.com/team/vault.git',
      'file:///etc/passwd',
      'http://example.com/team/vault.git',
      'git://example.com/team/vault.git',
      'ext::sh -c id',
      'git@example.com:../escape.git',
      'git@example.com:team/vault.git\n--force',
      'git@example.com:team/my vault.git',
      '/tmp/local-bare-repo.git',
    ];
    for (const bad of rejectedUrls) {
      expect(validateVaultGitRemoteUrl(bad).ok, `expected reject for ${bad}`).toBe(false);
    }

    // Even in test-only local mode, file:// and traversal/flag injection stay strictly blocked
    expect(validateVaultGitRemoteUrl('file:///etc/passwd', { allowLocalForTest: true }).ok).toBe(
      false,
    );
    expect(
      validateVaultGitRemoteUrl('/tmp/../etc/passwd', { allowLocalForTest: true }).ok,
    ).toBe(false);
    expect(validateVaultGitRemoteUrl('-oProxyCommand=id', { allowLocalForTest: true }).ok).toBe(
      false,
    );
    expect(
      validateVaultGitRemoteUrl('/tmp/bare-repo.git', { allowLocalForTest: true }),
    ).toEqual({
      ok: true,
      url: '/tmp/bare-repo.git',
    });
  });

  it('strictly validates Git branches and .sfvault filenames', () => {
    expect(validateVaultGitBranch('main')).toEqual({ ok: true, branch: 'main' });
    expect(validateVaultGitBranch('vault/sync-v1')).toEqual({ ok: true, branch: 'vault/sync-v1' });
    for (const badBranch of [
      '',
      '--force',
      '../main',
      '/main',
      'main/',
      'main.lock',
      'feature/.hidden',
      'a..b',
      'main@{0}',
      'branch with space',
    ]) {
      expect(validateVaultGitBranch(badBranch).ok, `expected reject branch ${badBranch}`).toBe(
        false,
      );
    }

    expect(validateVaultGitFileName('spacefold-vault.sfvault')).toEqual({
      ok: true,
      fileName: 'spacefold-vault.sfvault',
    });
    for (const badFile of [
      '',
      '../x.sfvault',
      'plain.txt',
      '.hidden.sfvault',
      '-flag.sfvault',
      'a..b.sfvault',
      'dir/vault.sfvault',
      'vault.sfvault.bak',
    ]) {
      expect(validateVaultGitFileName(badFile).ok, `expected reject file ${badFile}`).toBe(false);
    }
  });
});

describe('VaultGitSyncService — Real bare Git repository integration', () => {
  it('pushes initial E2EE envelope to brand-new bare repo with strict .gitignore, 0700/0600 perms, and zero plaintext', async () => {
    const root = await createTempDir('sf-vault-git-init-');
    const bareRepo = await createBareRepo(root);
    const macADir = join(root, 'mac-a');

    const secretTitle = 'Production Root DB';
    const secretUsername = 'db-super-admin';
    const secretPassword = 'Ultra-Secret-Password-9911!';
    const secretNotes = 'Never commit plaintext notes';

    const vaultA = createFastVault(macADir);
    await vaultA.createVault({ masterPassword: 'Master-Passphrase-2026!' });
    await vaultA.upsertEntry({
      title: secretTitle,
      category: 'ssh',
      username: secretUsername,
      password: secretPassword,
      notes: secretNotes,
    });

    const events: VaultGitSyncConfig[] = [];
    const syncA = new VaultGitSyncService({
      userDataPath: macADir,
      passwordVault: vaultA,
      allowLocalRemoteForTest: true,
      onStatusChanged: (cfg) => events.push(cfg),
    });

    try {
      // Production validation rejects local paths unless allowLocalRemoteForTest is explicitly set
      const prodSync = new VaultGitSyncService({
        userDataPath: join(root, 'prod-check'),
        passwordVault: vaultA,
      });
      await expect(prodSync.updateConfig({ remoteUrl: bareRepo })).rejects.toThrow();
      await prodSync.dispose();

      // Test remote before first push -> reachable, branch not created yet
      const preTest = await syncA.testRemote({ remoteUrl: bareRepo, branch: 'main' });
      expect(preTest.ok).toBe(true);
      if (preTest.ok) {
        expect(preTest.remoteReachable).toBe(true);
        expect(preTest.branchExists).toBe(false);
        expect(preTest.headSha).toBeNull();
      }

      await syncA.updateConfig({
        enabled: true,
        remoteUrl: bareRepo,
        branch: 'main',
        fileName: 'spacefold-vault.sfvault',
      });

      const res = await syncA.syncNow('sync');
      expect(res.ok).toBe(true);
      if (!res.ok) throw new Error(res.message);
      expect(res.pushed).toBe(true);
      expect(res.commitSha).toMatch(/^[0-9a-f]{40}$/);
      expect(res.gitSync.lastSyncState).toBe('synced');
      expect(res.gitSync.lastPushCommit).toBe(res.commitSha);
      expect(events.some((ev) => ev.lastSyncState === 'syncing')).toBe(true);
      expect(events.some((ev) => ev.lastSyncState === 'synced')).toBe(true);

      // Verify directory & config file permissions (0700 / 0600)
      const repoStat = await stat(syncA.localRepoDir);
      expect(repoStat.mode & 0o777).toBe(0o700);
      const cfgStat = await stat(syncA.configFilePath);
      expect(cfgStat.mode & 0o777).toBe(0o600);

      // Drop a stray sensitive file into mirror dir, update vault, and push again -> stray file MUST NOT be staged/pushed
      await writeFile(join(syncA.localRepoDir, 'stray-plaintext.txt'), 'LEAK_CHECK_VALUE', 'utf8');
      await vaultA.upsertEntry({
        title: 'Secondary Entry',
        category: 'general',
        username: 'user2',
        password: 'Another-Password-8822!',
      });
      const res2 = await syncA.syncNow('sync');
      expect(res2.ok).toBe(true);

      // Inspect bare repo tree, .gitignore, ciphertext blob, and commit log
      const treeFiles = (await gitOutput(bareRepo, ['ls-tree', '--name-only', 'refs/heads/main']))
        .trim()
        .split('\n')
        .sort();
      expect(treeFiles).toEqual(['.gitignore', 'spacefold-vault.sfvault']);

      const gitignoreContent = await gitOutput(bareRepo, ['show', 'refs/heads/main:.gitignore']);
      expect(gitignoreContent).toBe('*\n!.gitignore\n!spacefold-vault.sfvault\n');

      const blobContent = await gitOutput(bareRepo, [
        'show',
        'refs/heads/main:spacefold-vault.sfvault',
      ]);
      const commitLog = await gitOutput(bareRepo, ['log', '--format=%s', 'refs/heads/main']);
      const allRepoText = `${blobContent}\n${commitLog}`;

      for (const secret of [
        secretTitle,
        secretUsername,
        secretPassword,
        secretNotes,
        'LEAK_CHECK_VALUE',
      ]) {
        expect(allRepoText).not.toContain(secret);
      }

      const commitMessages = commitLog.trim().split('\n');
      expect(commitMessages.length).toBe(2);
      for (const msg of commitMessages) {
        expect(msg).toMatch(/^vault: sync rev \d+$/);
      }

      // Test remote after push -> branch exists with HEAD SHA
      const postTest = await syncA.testRemote({ remoteUrl: bareRepo, branch: 'main' });
      expect(postTest.ok).toBe(true);
      if (postTest.ok) {
        expect(postTest.branchExists).toBe(true);
        expect(postTest.headSha).toBe(res2.ok ? res2.commitSha : null);
      }
    } finally {
      await syncA.dispose();
      vaultA.dispose();
    }
  });

  it('merges concurrent offline edits across two Macs via E2EE LWW without Git conflicts or ping-pong loops', async () => {
    const root = await createTempDir('sf-vault-git-twomac-');
    const bareRepo = await createBareRepo(root);
    const macADir = join(root, 'mac-a');
    const macBDir = join(root, 'mac-b');
    const masterPw = 'Shared-Master-Passphrase-2026!';

    let clock = 1_750_000_000_000;
    const nextNow = (): number => {
      clock += 1_000;
      return clock;
    };

    const vaultA = createFastVault(macADir, { now: nextNow });
    const vaultB = createFastVault(macBDir, { now: nextNow });
    const syncA = new VaultGitSyncService({
      userDataPath: macADir,
      passwordVault: vaultA,
      allowLocalRemoteForTest: true,
      now: nextNow,
    });
    const syncB = new VaultGitSyncService({
      userDataPath: macBDir,
      passwordVault: vaultB,
      allowLocalRemoteForTest: true,
      now: nextNow,
    });

    try {
      await vaultA.createVault({ masterPassword: masterPw });
      await syncA.updateConfig({ enabled: true, remoteUrl: bareRepo });
      await syncB.updateConfig({ enabled: true, remoteUrl: bareRepo });

      // Mac A pushes baseline, Mac B pulls & unlocks
      expect((await syncA.syncNow('sync')).ok).toBe(true);
      expect((await syncB.syncNow('sync')).ok).toBe(true);
      await vaultB.unlockWithPassword(masterPw);

      // Both Macs edit offline independently
      await vaultA.upsertEntry({
        title: 'Mac A Entry',
        category: 'ssh',
        username: 'alice',
        password: 'MacA-Secret-Password-1!',
      });
      await vaultB.upsertEntry({
        title: 'Mac B Entry',
        category: 'web_app',
        username: 'bob',
        password: 'MacB-Secret-Password-2!',
      });

      // Mac A pushes first
      const pushA = await syncA.syncNow('sync');
      expect(pushA.ok).toBe(true);
      if (pushA.ok) {
        expect(pushA.pushed).toBe(true);
      }

      // Mac B syncs -> pulls Mac A's entry, merges BOTH via E2EE LWW, and pushes merged commit
      const syncBRes = await syncB.syncNow('sync');
      expect(syncBRes.ok).toBe(true);
      if (syncBRes.ok) {
        expect(syncBRes.pulled).toBe(true);
        expect(syncBRes.pushed).toBe(true);
      }

      const entriesB = vaultB.listEntries();
      expect(entriesB.map((e) => e.title).sort()).toEqual(['Mac A Entry', 'Mac B Entry']);

      // Mac A syncs -> pulls merged commit WITHOUT redundant push (convergent, zero ping-pong!)
      const pullA = await syncA.syncNow('sync');
      expect(pullA.ok).toBe(true);
      if (pullA.ok) {
        expect(pullA.pulled).toBe(true);
        expect(pullA.pushed).toBe(false);
      }

      const entriesA = vaultA.listEntries();
      expect(entriesA.map((e) => e.title).sort()).toEqual(['Mac A Entry', 'Mac B Entry']);
      expect(entriesA.find((e) => e.title === 'Mac B Entry')?.password).toBe(
        'MacB-Secret-Password-2!',
      );
    } finally {
      await syncA.dispose();
      await syncB.dispose();
      vaultA.dispose();
      vaultB.dispose();
    }
  });

  it('recovers a brand-new uninitialized Mac from a private bare Git repo and unlocks with Master Password', async () => {
    const root = await createTempDir('sf-vault-git-recovery-');
    const bareRepo = await createBareRepo(root);
    const macADir = join(root, 'mac-a');
    const macCDir = join(root, 'mac-c-fresh');
    const masterPw = 'Recovery-Master-Pass-2026!';

    const vaultA = createFastVault(macADir);
    const syncA = new VaultGitSyncService({
      userDataPath: macADir,
      passwordVault: vaultA,
      allowLocalRemoteForTest: true,
    });

    const vaultC = createFastVault(macCDir);
    const syncC = new VaultGitSyncService({
      userDataPath: macCDir,
      passwordVault: vaultC,
      allowLocalRemoteForTest: true,
    });

    try {
      await vaultA.createVault({ masterPassword: masterPw });
      await vaultA.upsertEntry({
        title: 'Cloud API Key',
        category: 'api_secret',
        username: 'ops',
        password: 'sk-live-secret-token-xyz',
      });
      await syncA.updateConfig({ enabled: true, remoteUrl: bareRepo });
      expect((await syncA.syncNow('sync')).ok).toBe(true);

      // Mac C starts completely uninitialized
      expect(vaultC.getEnvelope()).toBeNull();
      expect(vaultC.getStatus().initialized).toBe(false);

      await syncC.updateConfig({ enabled: true, remoteUrl: bareRepo });
      const recoveryRes = await syncC.syncNow('sync');
      expect(recoveryRes.ok).toBe(true);
      if (recoveryRes.ok) {
        expect(recoveryRes.pulled).toBe(true);
        expect(recoveryRes.pushed).toBe(false);
      }

      expect(vaultC.getStatus().initialized).toBe(true);
      expect(vaultC.getStatus().unlocked).toBe(false);

      await vaultC.unlockWithPassword(masterPw);
      const recoveredEntries = vaultC.listEntries();
      expect(recoveredEntries).toHaveLength(1);
      expect(recoveredEntries[0]?.title).toBe('Cloud API Key');
      expect(recoveredEntries[0]?.password).toBe('sk-live-secret-token-xyz');
    } finally {
      await syncA.dispose();
      await syncC.dispose();
      vaultA.dispose();
      vaultC.dispose();
    }
  });

  it('fails closed on vault_id_mismatch conflict and resolves cleanly via adopt_remote and replace_remote', async () => {
    const root = await createTempDir('sf-vault-git-conflict-');
    const bareRepo = await createBareRepo(root);
    const macADir = join(root, 'mac-a');
    const macDDir = join(root, 'mac-d');
    const macEDir = join(root, 'mac-e');

    const vaultA = createFastVault(macADir);
    const vaultD = createFastVault(macDDir);
    const vaultE = createFastVault(macEDir);

    const syncA = new VaultGitSyncService({
      userDataPath: macADir,
      passwordVault: vaultA,
      allowLocalRemoteForTest: true,
    });
    const syncD = new VaultGitSyncService({
      userDataPath: macDDir,
      passwordVault: vaultD,
      allowLocalRemoteForTest: true,
    });
    const syncE = new VaultGitSyncService({
      userDataPath: macEDir,
      passwordVault: vaultE,
      allowLocalRemoteForTest: true,
    });

    try {
      // Cloud vault from Mac A
      await vaultA.createVault({ masterPassword: 'Cloud-Master-Password-1!' });
      await vaultA.upsertEntry({
        title: 'Cloud Entry',
        category: 'general',
        password: 'Cloud-Entry-Secret-1!',
      });
      await syncA.updateConfig({ enabled: true, remoteUrl: bareRepo });
      const pushA = await syncA.syncNow('sync');
      expect(pushA.ok).toBe(true);
      const cloudVaultId = vaultA.getEnvelope()!.vaultId;
      const headBeforeConflict = (await gitOutput(bareRepo, ['rev-parse', 'refs/heads/main'])).trim();

      // Mac D has an independent vault (different vaultId)
      await vaultD.createVault({ masterPassword: 'Local-D-Password-2!' });
      await vaultD.upsertEntry({
        title: 'Local D Entry',
        category: 'general',
        password: 'Local-D-Secret-2!',
      });
      const localDVaultId = vaultD.getEnvelope()!.vaultId;
      expect(localDVaultId).not.toBe(cloudVaultId);

      await syncD.updateConfig({ enabled: true, remoteUrl: bareRepo });
      const conflictRes = await syncD.syncNow('sync');
      expect(conflictRes.ok).toBe(false);
      if (conflictRes.ok) throw new Error('expected conflict');
      expect(conflictRes.state).toBe('conflict');
      expect(conflictRes.conflict).toBe('vault_id_mismatch');
      expect(conflictRes.remoteVaultId).toBe(cloudVaultId);
      expect(conflictRes.gitSync.lastSyncState).toBe('conflict');
      expect(conflictRes.gitSync.conflictKind).toBe('vault_id_mismatch');
      expect(conflictRes.gitSync.conflictRemoteVaultId).toBe(cloudVaultId);

      // Fail-closed: neither remote nor local D was overwritten
      const headAfterConflict = (await gitOutput(bareRepo, ['rev-parse', 'refs/heads/main'])).trim();
      expect(headAfterConflict).toBe(headBeforeConflict);
      expect(vaultD.getEnvelope()?.vaultId).toBe(localDVaultId);

      // Mac D explicitly chooses adopt_remote -> adopts cloud vault
      const adoptRes = await syncD.syncNow('adopt_remote');
      expect(adoptRes.ok).toBe(true);
      if (adoptRes.ok) {
        expect(adoptRes.replaced).toBe(true);
        expect(adoptRes.pushed).toBe(false);
        expect(adoptRes.gitSync.lastSyncState).toBe('synced');
        expect(adoptRes.gitSync.conflictKind).toBeNull();
      }
      expect(vaultD.getEnvelope()?.vaultId).toBe(cloudVaultId);
      expect(vaultD.getStatus().unlocked).toBe(false);
      await vaultD.unlockWithPassword('Cloud-Master-Password-1!');
      expect(vaultD.listEntries().map((e) => e.title)).toEqual(['Cloud Entry']);

      // Mac E has another independent vault -> hits conflict -> chooses replace_remote
      await vaultE.createVault({ masterPassword: 'Mac-E-Master-Password-3!' });
      await vaultE.upsertEntry({
        title: 'Mac E Authoritative Entry',
        category: 'general',
        password: 'Mac-E-Secret-3!',
      });
      const vaultEId = vaultE.getEnvelope()!.vaultId;
      await syncE.updateConfig({ enabled: true, remoteUrl: bareRepo });

      const conflictE = await syncE.syncNow('sync');
      expect(conflictE.ok).toBe(false);
      if (!conflictE.ok) {
        expect(conflictE.conflict).toBe('vault_id_mismatch');
      }

      const replaceRes = await syncE.syncNow('replace_remote');
      expect(replaceRes.ok).toBe(true);
      if (replaceRes.ok) {
        expect(replaceRes.pushed).toBe(true);
        expect(replaceRes.replaced).toBe(true);
        expect(replaceRes.gitSync.lastSyncState).toBe('synced');
      }

      // Verify remote now carries Mac E's vaultId
      const remoteJson = await gitOutput(bareRepo, [
        'show',
        'refs/heads/main:spacefold-vault.sfvault',
      ]);
      expect(JSON.parse(remoteJson).vaultId).toBe(vaultEId);
    } finally {
      await syncA.dispose();
      await syncD.dispose();
      await syncE.dispose();
      vaultA.dispose();
      vaultD.dispose();
      vaultE.dispose();
    }
  });

  it('propagates keyEpoch + 1 master password rotation cleanly and fails closed on stale-epoch divergence', async () => {
    const root = await createTempDir('sf-vault-git-rotation-');
    const bareRepo = await createBareRepo(root);
    const macADir = join(root, 'mac-a');
    const macBDir = join(root, 'mac-b');
    const oldPw = 'Initial-Master-Password-1!';
    const newPw = 'Rotated-Master-Password-2!';
    const thirdPw = 'Diverged-Master-Password-3!';

    const vaultA = createFastVault(macADir);
    const vaultB = createFastVault(macBDir);
    const syncA = new VaultGitSyncService({
      userDataPath: macADir,
      passwordVault: vaultA,
      allowLocalRemoteForTest: true,
    });
    const syncB = new VaultGitSyncService({
      userDataPath: macBDir,
      passwordVault: vaultB,
      allowLocalRemoteForTest: true,
    });

    try {
      await vaultA.createVault({ masterPassword: oldPw });
      await vaultA.upsertEntry({
        title: 'SSH Prod Bastion',
        category: 'ssh',
        username: 'ops',
        password: 'Bastion-Secret-Value!',
      });
      await syncA.updateConfig({ enabled: true, remoteUrl: bareRepo });
      await syncB.updateConfig({ enabled: true, remoteUrl: bareRepo });

      expect((await syncA.syncNow('sync')).ok).toBe(true);
      expect((await syncB.syncNow('sync')).ok).toBe(true);
      await vaultB.unlockWithPassword(oldPw);
      expect(vaultB.getStatus().keyEpoch).toBe(1);
      expect(vaultB.getStatus().unlocked).toBe(true);

      // Mac A rotates Master Password (keyEpoch 1 -> 2) and pushes
      await vaultA.changeMasterPassword(oldPw, newPw);
      expect(vaultA.getStatus().keyEpoch).toBe(2);

      const pushRotated = await syncA.syncNow('sync');
      expect(pushRotated.ok).toBe(true);
      if (pushRotated.ok) {
        expect(pushRotated.pushed).toBe(true);
      }

      // Mac B pulls -> adopts keyEpoch = 2, auto-locks, old password fails, new password unlocks!
      const pullRotated = await syncB.syncNow('sync');
      expect(pullRotated.ok).toBe(true);
      expect(vaultB.getStatus().keyEpoch).toBe(2);
      expect(vaultB.getStatus().unlocked).toBe(false);

      await expect(vaultB.unlockWithPassword(oldPw)).rejects.toThrow();
      await vaultB.unlockWithPassword(newPw);
      expect(vaultB.listEntries().map((e) => e.title)).toEqual(['SSH Prod Bastion']);
      expect(vaultB.listEntries()[0]?.password).toBe('Bastion-Secret-Value!');

      // Diverged stale-epoch protection: Mac B adds entry & pushes under epoch 2 while Mac A
      // rotates offline to epoch 3 -> Mac A MUST fail closed with vault_key_epoch_stale conflict!
      await vaultB.upsertEntry({
        title: 'Mac B Unmerged Epoch 2 Entry',
        category: 'general',
        password: 'Must-Not-Be-Lost!',
      });
      expect((await syncB.syncNow('sync')).ok).toBe(true);

      await vaultA.changeMasterPassword(newPw, thirdPw);
      expect(vaultA.getStatus().keyEpoch).toBe(3);

      const staleConflict = await syncA.syncNow('sync');
      expect(staleConflict.ok).toBe(false);
      if (staleConflict.ok) throw new Error('expected vault_key_epoch_stale conflict');
      expect(staleConflict.state).toBe('conflict');
      expect(staleConflict.conflict).toBe('vault_key_epoch_stale');
      expect(staleConflict.gitSync.conflictKind).toBe('vault_key_epoch_stale');
      expect(staleConflict.gitSync.conflictRemoteKeyEpoch).toBe(2);
    } finally {
      await syncA.dispose();
      await syncB.dispose();
      vaultA.dispose();
      vaultB.dispose();
    }
  });

  it('auto-syncs debounced local changes without re-entering on internal pull', async () => {
    const root = await createTempDir('sf-vault-git-autosync-');
    const bareRepo = await createBareRepo(root);
    const macADir = join(root, 'mac-a');
    const macBDir = join(root, 'mac-b');
    const masterPw = 'AutoSync-Master-Pass-2026!';

    let syncARef: VaultGitSyncService | null = null;
    const vaultA = createFastVault(macADir, {
      onVaultUpdated: () => {
        syncARef?.notifyLocalVaultChanged();
      },
    });
    const syncA = new VaultGitSyncService({
      userDataPath: macADir,
      passwordVault: vaultA,
      debounceMs: 60,
      allowLocalRemoteForTest: true,
    });
    syncARef = syncA;

    let syncBNotificationCount = 0;
    let syncBRef: VaultGitSyncService | null = null;
    const vaultB = createFastVault(macBDir, {
      onVaultUpdated: () => {
        syncBNotificationCount += 1;
        syncBRef?.notifyLocalVaultChanged();
      },
    });
    const syncB = new VaultGitSyncService({
      userDataPath: macBDir,
      passwordVault: vaultB,
      debounceMs: 60,
      allowLocalRemoteForTest: true,
    });
    syncBRef = syncB;

    try {
      await syncA.updateConfig({
        enabled: true,
        autoSync: true,
        remoteUrl: bareRepo,
        pollIntervalMinutes: 0,
      });
      await vaultA.createVault({ masterPassword: masterPw });
      await vaultA.upsertEntry({
        title: 'Auto-Synced Secret',
        category: 'general',
        password: 'Debounced-Secret-Value!',
      });

      // Wait for debounced auto-sync on Mac A to push
      const deadline = Date.now() + 5_000;
      while (syncA.getStatus().lastSyncState !== 'synced' && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      expect(syncA.getStatus().lastSyncState).toBe('synced');
      const headAfterAutoPush = (await gitOutput(bareRepo, ['rev-parse', 'refs/heads/main'])).trim();
      expect(headAfterAutoPush).toMatch(/^[0-9a-f]{40}$/);

      // Mac B pulls -> onVaultUpdated fires during internal pull, but MUST NOT trigger a push loop
      let trackingPostPullEvents = false;
      let postPullTransitions = 0;
      const syncB2 = new VaultGitSyncService({
        userDataPath: macBDir,
        passwordVault: vaultB,
        debounceMs: 60,
        allowLocalRemoteForTest: true,
        onStatusChanged: () => {
          if (trackingPostPullEvents) {
            postPullTransitions += 1;
          }
        },
      });
      syncBRef = syncB2;
      try {
        await syncB2.updateConfig({
          enabled: true,
          autoSync: true,
          remoteUrl: bareRepo,
          pollIntervalMinutes: 0,
        });
        const pullRes = await syncB2.syncNow('sync');
        expect(pullRes.ok).toBe(true);
        expect(syncBNotificationCount).toBeGreaterThan(0);

        // Wait past debounce window to ensure Mac B did not trigger a second sync
        trackingPostPullEvents = true;
        const commitBeforeWait = (
          await gitOutput(bareRepo, ['rev-list', '--count', 'refs/heads/main'])
        ).trim();
        await new Promise((resolve) => setTimeout(resolve, 180));
        const commitAfterWait = (
          await gitOutput(bareRepo, ['rev-list', '--count', 'refs/heads/main'])
        ).trim();
        expect(commitAfterWait).toBe(commitBeforeWait);
        expect(postPullTransitions).toBe(0);
      } finally {
        await syncB2.dispose();
      }
    } finally {
      await syncA.dispose();
      await syncB.dispose();
      vaultA.dispose();
      vaultB.dispose();
    }
  });

  it('preserves existing README.md on non-empty initial repo and retries 1x on non-fast-forward push race', async () => {
    const root = await createTempDir('sf-vault-git-race-');
    const bareRepo = await createBareRepo(root);
    const seedDir = join(root, 'seed');
    const macADir = join(root, 'mac-a');
    const macBDir = join(root, 'mac-b');
    const masterPw = 'Race-Master-Passphrase-2026!';

    // Seed bare repo with README.md (no .sfvault yet)
    await execFileAsync('git', ['clone', bareRepo, seedDir], {
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
    });
    await gitOutput(seedDir, ['config', 'user.name', 'Seed User']);
    await gitOutput(seedDir, ['config', 'user.email', 'seed@example.local']);
    await gitOutput(seedDir, ['checkout', '-B', 'main']);
    await writeFile(join(seedDir, 'README.md'), '# Private Vault Repo\n', 'utf8');
    await gitOutput(seedDir, ['add', 'README.md']);
    await gitOutput(seedDir, ['commit', '-m', 'docs: add readme']);
    await gitOutput(seedDir, ['push', 'origin', 'HEAD:refs/heads/main']);

    const vaultA = createFastVault(macADir);
    const vaultB = createFastVault(macBDir);
    const syncA = new VaultGitSyncService({
      userDataPath: macADir,
      passwordVault: vaultA,
      allowLocalRemoteForTest: true,
    });

    // Inject a deterministic concurrent push from Mac A right before Mac B's first push attempt
    let injectRace = false;
    const racingVaultB = {
      getEnvelope: () => vaultB.getEnvelope(),
      syncEnvelope: async (
        incoming: Parameters<PasswordVaultService['syncEnvelope']>[0],
        opts?: Parameters<PasswordVaultService['syncEnvelope']>[1],
      ) => {
        const res = await vaultB.syncEnvelope(incoming, opts);
        if (injectRace) {
          injectRace = false;
          // Mac A pushes concurrently after Mac B already fetched origin/main -> forces non-fast-forward!
          const pushA = await syncA.syncNow('sync');
          expect(pushA.ok).toBe(true);
        }
        return res;
      },
    };
    const syncB = new VaultGitSyncService({
      userDataPath: macBDir,
      passwordVault: racingVaultB,
      allowLocalRemoteForTest: true,
    });

    try {
      await vaultA.createVault({ masterPassword: masterPw });
      await syncA.updateConfig({ enabled: true, remoteUrl: bareRepo });
      await syncB.updateConfig({ enabled: true, remoteUrl: bareRepo });

      // Initial push onto README-only repo preserves README.md
      const firstPush = await syncA.syncNow('sync');
      expect(firstPush.ok).toBe(true);
      const filesAfterFirstPush = (
        await gitOutput(bareRepo, ['ls-tree', '--name-only', 'refs/heads/main'])
      )
        .trim()
        .split('\n')
        .sort();
      expect(filesAfterFirstPush).toEqual(['.gitignore', 'README.md', 'spacefold-vault.sfvault']);

      // Sync baseline to Mac B and unlock
      expect((await syncB.syncNow('sync')).ok).toBe(true);
      await vaultB.unlockWithPassword(masterPw);

      // Concurrent offline edits on both Macs
      await vaultA.upsertEntry({
        title: 'Concurrent Race Entry A',
        category: 'ssh',
        password: 'Race-Password-A!',
      });
      await vaultB.upsertEntry({
        title: 'Concurrent Race Entry B',
        category: 'web_app',
        password: 'Race-Password-B!',
      });

      // Trigger non-fast-forward race during Mac B's syncNow -> retries once and merges BOTH!
      injectRace = true;
      const raceRes = await syncB.syncNow('sync');
      expect(raceRes.ok).toBe(true);
      if (raceRes.ok) {
        expect(raceRes.pushed).toBe(true);
        expect(raceRes.pulled).toBe(true);
      }
      expect(vaultB.listEntries().map((e) => e.title).sort()).toEqual([
        'Concurrent Race Entry A',
        'Concurrent Race Entry B',
      ]);

      // Mac A pulls and gets both entries too
      expect((await syncA.syncNow('sync')).ok).toBe(true);
      expect(vaultA.listEntries().map((e) => e.title).sort()).toEqual([
        'Concurrent Race Entry A',
        'Concurrent Race Entry B',
      ]);
    } finally {
      await syncA.dispose();
      await syncB.dispose();
      vaultA.dispose();
      vaultB.dispose();
    }
  });

  it('pushes recoverySlot generate & revoke changes to Git and recovers forgotten password on a second Mac', async () => {
    const root = await createTempDir('sf-vault-git-recovery-slot-');
    const bareRepo = await createBareRepo(root);
    const macADir = join(root, 'mac-a');
    const macBDir = join(root, 'mac-b');
    const originalPw = 'Git-Recovery-Original-1!';
    const resetPw = 'Git-Recovery-Reset-2!';

    let clock = 1_763_000_000_000;
    const nextNow = (): number => {
      clock += 1_000;
      return clock;
    };

    const vaultA = createFastVault(macADir, { now: nextNow });
    const vaultB = createFastVault(macBDir, { now: nextNow });
    const syncA = new VaultGitSyncService({
      userDataPath: macADir,
      passwordVault: vaultA,
      allowLocalRemoteForTest: true,
      now: nextNow,
    });
    const syncB = new VaultGitSyncService({
      userDataPath: macBDir,
      passwordVault: vaultB,
      allowLocalRemoteForTest: true,
      now: nextNow,
    });

    try {
      await vaultA.createVault({ masterPassword: originalPw });
      await vaultA.upsertEntry({
        title: 'Disaster Recovery Secret',
        category: 'ssh',
        username: 'ops',
        password: 'DR-SSH-Secret-Password!',
      });
      await syncA.updateConfig({ enabled: true, remoteUrl: bareRepo });
      await syncB.updateConfig({ enabled: true, remoteUrl: bareRepo });

      // Initial baseline push (recoverySlot = null)
      const initPush = await syncA.syncNow('sync');
      expect(initPush.ok).toBe(true);
      if (initPush.ok) {
        expect(initPush.pushed).toBe(true);
      }

      // Generate Recovery Key on Mac A -> envelopesHaveSameContent MUST detect recoverySlot change & push!
      const generated = await vaultA.generateRecoveryKey();
      const pushWithRecovery = await syncA.syncNow('sync');
      expect(pushWithRecovery.ok).toBe(true);
      if (!pushWithRecovery.ok) throw new Error(pushWithRecovery.message);
      expect(pushWithRecovery.pushed).toBe(true);

      // Bare repo MUST contain recoverySlot ciphertext, NEVER plaintext SFVK-... key!
      const blobWithSlot = await gitOutput(bareRepo, [
        'show',
        'refs/heads/main:spacefold-vault.sfvault',
      ]);
      expect(blobWithSlot).not.toContain(generated.recoveryKey);
      expect(blobWithSlot).not.toContain('SFVK-');
      expect(JSON.parse(blobWithSlot).recoverySlot).not.toBeNull();

      // Fresh Mac B pulls from Git -> forgets master password -> recovers cleanly using Recovery Key!
      const pullB = await syncB.syncNow('sync');
      expect(pullB.ok).toBe(true);
      if (pullB.ok) {
        expect(pullB.pulled).toBe(true);
        expect(pullB.pushed).toBe(false);
      }
      expect(vaultB.getStatus().initialized).toBe(true);
      expect(vaultB.getStatus().unlocked).toBe(false);
      expect(vaultB.getStatus().hasRecoveryKey).toBe(true);

      const resetStatus = await vaultB.resetMasterPasswordWithRecoveryKey(
        generated.recoveryKey,
        resetPw,
      );
      expect(resetStatus.unlocked).toBe(true);
      expect(resetStatus.keyEpoch).toBe(2);
      expect(vaultB.listEntries()[0]?.title).toBe('Disaster Recovery Secret');
      expect(vaultB.listEntries()[0]?.password).toBe('DR-SSH-Secret-Password!');

      // Also verify revoking recoveryKey on Mac A triggers a real Git push (recoverySlot: non-null -> null)
      await vaultA.revokeRecoveryKey();
      const pushRevoke = await syncA.syncNow('sync');
      expect(pushRevoke.ok).toBe(true);
      if (!pushRevoke.ok) throw new Error(pushRevoke.message);
      expect(pushRevoke.pushed).toBe(true);

      const blobAfterRevoke = await gitOutput(bareRepo, [
        'show',
        'refs/heads/main:spacefold-vault.sfvault',
      ]);
      expect(JSON.parse(blobAfterRevoke).recoverySlot).toBeNull();
    } finally {
      await syncA.dispose();
      await syncB.dispose();
      vaultA.dispose();
      vaultB.dispose();
    }
  });
});
