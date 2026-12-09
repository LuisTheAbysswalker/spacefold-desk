import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  isBrainArtifactPath,
  isPathInsideRoot,
  isSensitiveLocalPath,
} from './safe-file-preview';

describe('safe-file-preview', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn) await fn();
    }
  });

  it('correctly evaluates isPathInsideRoot including legitimate ..foo filenames and rejecting traversals', () => {
    const root = '/Users/alice/workspace';
    expect(isPathInsideRoot(root, root)).toBe(true);
    expect(isPathInsideRoot('/Users/alice/workspace/src/index.ts', root)).toBe(true);
    expect(isPathInsideRoot('/Users/alice/workspace/..foo.ts', root)).toBe(true);
    expect(isPathInsideRoot('/Users/alice/workspace/..hidden/bar.ts', root)).toBe(true);

    expect(isPathInsideRoot('/Users/alice', root)).toBe(false);
    expect(isPathInsideRoot('/Users/alice/workspace-evil/index.ts', root)).toBe(false);
    expect(isPathInsideRoot('/etc/passwd', root)).toBe(false);
  });

  it('blocks userDataDir, Spacefold Application Support, sensitive home directories, extensions, and basenames', () => {
    const homeDir = '/Users/alice';
    const userDataDir = '/Users/alice/custom-spacefold-data';
    const opts = { homeDir, userDataDir };

    const blockedPaths = [
      // userDataDir & macOS Application Support Spacefold paths
      join(userDataDir, 'spacefold-desk.json'),
      join(userDataDir, 'nested', 'cache.txt'),
      join(homeDir, 'Library', 'Application Support', 'Spacefold Desk', 'preferences.json'),
      join(homeDir, 'Library', 'Application Support', 'spacefold-desk', 'maintenance.sqlite'),
      join(homeDir, 'Library', 'Application Support', 'Spacefold', 'tokens.txt'),
      // Sensitive home dirs & history / dotfiles
      join(homeDir, '.spacefold-desk', 'config.json'),
      join(homeDir, '.ssh', 'config'),
      join(homeDir, '.aws', 'credentials'),
      join(homeDir, '.gnupg', 'secring.gpg'),
      join(homeDir, '.kube', 'config'),
      join(homeDir, '.config', 'gh', 'hosts.yml'),
      join(homeDir, '.docker', 'config.json'),
      join(homeDir, '.netrc'),
      join(homeDir, '.npmrc'),
      join(homeDir, '.pypirc'),
      join(homeDir, '.git-credentials'),
      join(homeDir, '.zsh_history'),
      join(homeDir, '.bash_history'),
      // ~/.gemini outside brain & .system_generated inside brain
      join(homeDir, '.gemini', 'oauth.json'),
      join(homeDir, '.gemini', 'oauth_creds.json'),
      join(homeDir, '.gemini', 'antigravity', 'config.json'),
      join(homeDir, '.gemini', 'antigravity', 'brain', 'conv-1', '.system_generated', 'logs', 'transcript.jsonl'),
      // Sensitive extensions
      join(homeDir, 'repo', 'linear-token.enc'),
      join(homeDir, 'repo', 'data.sqlite'),
      join(homeDir, 'repo', 'data.sqlite3'),
      join(homeDir, 'repo', 'data.sqlite-wal'),
      join(homeDir, 'repo', 'data.sqlite-shm'),
      join(homeDir, 'repo', 'app.db'),
      join(homeDir, 'repo', 'app.db-wal'),
      join(homeDir, 'repo', 'app.db-shm'),
      join(homeDir, 'repo', 'cert.pem'),
      join(homeDir, 'repo', 'private.key'),
      join(homeDir, 'repo', 'bundle.p12'),
      join(homeDir, 'repo', 'bundle.pfx'),
      join(homeDir, 'repo', 'release.jks'),
      join(homeDir, 'repo', 'upload.keystore'),
      // Env files & SSH keys & Spacefold secret JSONs
      join(homeDir, 'repo', '.env'),
      join(homeDir, 'repo', '.env.local'),
      join(homeDir, 'repo', '.env.production'),
      join(homeDir, 'repo', 'id_rsa'),
      join(homeDir, 'repo', 'id_ed25519'),
      join(homeDir, 'repo', 'id_ecdsa'),
      join(homeDir, 'repo', 'id_dsa'),
      join(homeDir, 'repo', 'authorized_keys'),
      join(homeDir, 'repo', 'mobile-companion-devices.json'),
      join(homeDir, 'repo', 'spacefold-desk.json'),
      // Home root itself
      homeDir,
    ];

    for (const blocked of blockedPaths) {
      expect(isSensitiveLocalPath(blocked, opts), `expected blocked: ${blocked}`).toBe(true);
    }
  });

  it('allows normal repository source files, ..foo.ts, .env.example, and brain artifacts', () => {
    const homeDir = '/Users/alice';
    const userDataDir = '/Users/alice/Library/Application Support/Spacefold Desk';
    const opts = { homeDir, userDataDir };

    const allowedPaths = [
      join(homeDir, 'Github', 'spacefold-desk', 'src', 'main', 'index.ts'),
      join(homeDir, 'Github', 'spacefold-desk', 'src', 'auth', 'token-helper.ts'),
      join(homeDir, 'Github', 'spacefold-desk', 'src', '..foo.ts'),
      join(homeDir, 'Github', 'spacefold-desk', '.env.example'),
      join(homeDir, '.gemini', 'antigravity', 'brain', 'conv-123', 'plan.md'),
      join(homeDir, '.gemini', 'antigravity', 'brain', 'conv-123', 'walkthrough.md'),
    ];

    for (const allowed of allowedPaths) {
      expect(isSensitiveLocalPath(allowed, opts), `expected allowed: ${allowed}`).toBe(false);
    }

    expect(
      isBrainArtifactPath(
        homeDir,
        join(homeDir, '.gemini', 'antigravity', 'brain', 'conv-123', 'plan.md'),
      ),
    ).toBe(true);
    expect(
      isBrainArtifactPath(
        homeDir,
        join(homeDir, '.gemini', 'antigravity', 'brain', 'conv-123', '.system_generated', 'log.txt'),
      ),
    ).toBe(false);
  });

  it('blocks symlink escapes pointing to sensitive files or outside homeDir', async () => {
    const workRoot = await mkdtemp(join(tmpdir(), 'sf-safe-preview-'));
    cleanups.push(() => rm(workRoot, { recursive: true, force: true }));

    const fakeHome = join(workRoot, 'home');
    const userDataDir = join(workRoot, 'user-data');
    const repoDir = join(fakeHome, 'repo');
    const outsideDir = join(workRoot, 'outside');
    const sshDir = join(fakeHome, '.ssh');

    await Promise.all([
      mkdir(repoDir, { recursive: true }),
      mkdir(userDataDir, { recursive: true }),
      mkdir(outsideDir, { recursive: true }),
      mkdir(sshDir, { recursive: true }),
    ]);

    const secretInUserData = join(userDataDir, 'prefs.txt');
    const sshKey = join(sshDir, 'id_ed25519');
    const outsideFile = join(outsideDir, 'etc-like.txt');
    const normalFile = join(repoDir, '..foo.ts');

    await Promise.all([
      writeFile(secretInUserData, 'top-secret', 'utf8'),
      writeFile(sshKey, 'PRIVATE KEY', 'utf8'),
      writeFile(outsideFile, 'outside', 'utf8'),
      writeFile(normalFile, 'export const ok = true;\n', 'utf8'),
    ]);

    const linkToUserData = join(repoDir, 'innocent-userdata.md');
    const linkToSsh = join(repoDir, 'innocent-ssh.md');
    const linkOutside = join(repoDir, 'innocent-outside.md');
    await Promise.all([
      symlink(secretInUserData, linkToUserData),
      symlink(sshKey, linkToSsh),
      symlink(outsideFile, linkOutside),
    ]);

    const opts = { homeDir: fakeHome, userDataDir };
    expect(isSensitiveLocalPath(normalFile, opts)).toBe(false);
    expect(isSensitiveLocalPath(linkToUserData, opts)).toBe(true);
    expect(isSensitiveLocalPath(linkToSsh, opts)).toBe(true);
    expect(isSensitiveLocalPath(linkOutside, opts)).toBe(true);
  });
});
