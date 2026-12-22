import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MacFsBrowserService } from './mac-fs-browser';

describe('MacFsBrowserService', () => {
  const tempDirs: string[] = [];

  async function createTempDir(prefix = 'sf-mac-fs-'): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  it('lists directories strictly within homeDir, prioritizes git repos, skips Library/Applications/dotfiles/node_modules, and fail-closes on traversal or symlink escapes', async () => {
    const fakeHome = await createTempDir();
    const outsideDir = await createTempDir();
    const fakeHomeReal = await realpath(fakeHome);

    const githubDir = join(fakeHome, 'Github');
    const gitRepoDir = join(githubDir, 'alpha-git');
    const plainDir = join(githubDir, 'beta-plain');
    const hiddenDir = join(githubDir, '.secret');
    const nodeModulesDir = join(githubDir, 'node_modules');
    const libraryDir = join(fakeHome, 'Library');
    const appsDir = join(fakeHome, 'Applications');
    const escapeLink = join(githubDir, 'escape-link');
    const plainFile = join(githubDir, 'README.md');

    await Promise.all([
      mkdir(join(gitRepoDir, '.git'), { recursive: true }),
      mkdir(plainDir, { recursive: true }),
      mkdir(hiddenDir, { recursive: true }),
      mkdir(nodeModulesDir, { recursive: true }),
      mkdir(libraryDir, { recursive: true }),
      mkdir(appsDir, { recursive: true }),
    ]);
    await writeFile(plainFile, '# hi', 'utf8');
    await symlink(outsideDir, escapeLink);

    const browser = new MacFsBrowserService({ homeDir: fakeHome });

    // Default listing starts at homeDir with parentPath === null and Github in quickRoots; skips Library & Applications
    const homeRes = await browser.listDirectories();
    expect(homeRes.ok).toBe(true);
    if (homeRes.ok) {
      expect(homeRes.listing.currentPath).toBe(fakeHomeReal);
      expect(homeRes.listing.homePath).toBe(fakeHomeReal);
      expect(homeRes.listing.parentPath).toBeNull();
      expect(homeRes.listing.quickRoots.map((r) => r.name)).toEqual(['~', 'Github']);
      expect(homeRes.listing.entries.map((e) => e.name)).toEqual(['Github']);
    }

    // Listing ~/Github prioritizes git repos first, hides dotfiles, node_modules & escaped symlinks
    const ghRes = await browser.listDirectories('~/Github');
    expect(ghRes.ok).toBe(true);
    if (ghRes.ok) {
      expect(ghRes.listing.parentPath).toBe(fakeHomeReal);
      expect(ghRes.listing.entries.map((e) => e.name)).toEqual(['alpha-git', 'beta-plain']);
      expect(ghRes.listing.entries[0]?.isGitRepo).toBe(true);
      expect(ghRes.listing.entries[1]?.isGitRepo).toBe(false);
    }

    // Traversal outside homeDir must fail closed with 403
    const traversalRes = await browser.listDirectories(`${fakeHome}/..`);
    expect(traversalRes.ok).toBe(false);
    if (!traversalRes.ok) {
      expect(traversalRes.status).toBe(403);
      expect(traversalRes.error).toBe('path_outside_home');
    }

    // Absolute path outside homeDir fails closed with 403
    const outsideRes = await browser.listDirectories(outsideDir);
    expect(outsideRes.ok).toBe(false);
    if (!outsideRes.ok) {
      expect(outsideRes.status).toBe(403);
      expect(outsideRes.error).toBe('path_outside_home');
    }

    // Symlink inside homeDir pointing outside fails closed with 403
    const symlinkRes = await browser.listDirectories(escapeLink);
    expect(symlinkRes.ok).toBe(false);
    if (!symlinkRes.ok) {
      expect(symlinkRes.status).toBe(403);
      expect(symlinkRes.error).toBe('path_outside_home');
    }

    // Relative path & control chars fail closed with 400 invalid_path
    const relativeRes = await browser.listDirectories('Github/alpha-git');
    expect(relativeRes).toMatchObject({ ok: false, status: 400, error: 'invalid_path' });

    const controlRes = await browser.listDirectories(`${fakeHome}\0/Github`);
    expect(controlRes).toMatchObject({ ok: false, status: 400, error: 'invalid_path' });

    // Non-directory file fails closed with 400 not_a_directory
    const fileRes = await browser.listDirectories(plainFile);
    expect(fileRes.ok).toBe(false);
    if (!fileRes.ok) {
      expect(fileRes.status).toBe(400);
      expect(fileRes.error).toBe('not_a_directory');
    }

    // Non-existent folder inside home fails with 404 not_found
    const missingRes = await browser.listDirectories('~/does-not-exist');
    expect(missingRes).toMatchObject({ ok: false, status: 404, error: 'not_found' });
  });

  it('readFilePreview allows brain markdown artifacts & project source files while fail-closing on secrets, userDataDir, binaries, and escapes', async () => {
    const fakeHome = await createTempDir();
    const outsideDir = await createTempDir();
    const userDataDir = join(fakeHome, 'AppData');
    const brainDir = join(fakeHome, '.gemini', 'antigravity', 'brain', 'conv-1');
    const srcDir = join(fakeHome, 'Github', 'demo');
    const sshDir = join(fakeHome, '.ssh');
    await Promise.all([
      mkdir(userDataDir, { recursive: true }),
      mkdir(brainDir, { recursive: true }),
      mkdir(srcDir, { recursive: true }),
      mkdir(sshDir, { recursive: true }),
    ]);

    const artifactMd = join(brainDir, 'review.md');
    await writeFile(artifactMd, '# Review Report\n\nAll good.', 'utf8');
    await writeFile(
      `${artifactMd}.metadata.json`,
      JSON.stringify({ summary: 'Deep code review summary', userFacing: true }),
      'utf8',
    );
    const sourceTs = join(srcDir, 'index.ts');
    await writeFile(sourceTs, 'line1\nline2\nline3\n', 'utf8');
    const emptyTxt = join(srcDir, 'empty.txt');
    await writeFile(emptyTxt, '', 'utf8');
    const largeTxt = join(srcDir, 'large.txt');
    await writeFile(largeTxt, 'a'.repeat(512 * 1024 + 64), 'utf8');

    const envFile = join(srcDir, '.env');
    await writeFile(envFile, 'SECRET=123', 'utf8');
    const sshKey = join(sshDir, 'id_ed25519');
    await writeFile(sshKey, 'PRIVATE KEY', 'utf8');
    const geminiOauth = join(fakeHome, '.gemini', 'oauth_creds.json');
    await writeFile(geminiOauth, '{"token":"secret"}', 'utf8');
    const userDataFile = join(userDataDir, 'prefs.txt');
    await writeFile(userDataFile, 'internal', 'utf8');
    const binFile = join(srcDir, 'img.bin');
    await writeFile(binFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    const outsideFile = join(outsideDir, 'outside.txt');
    await writeFile(outsideFile, 'nope', 'utf8');
    const symlinkOutside = join(srcDir, 'escape-file.txt');
    await symlink(outsideFile, symlinkOutside);
    const symlinkSecret = join(srcDir, 'secret-link.md');
    await symlink(sshKey, symlinkSecret);

    const browser = new MacFsBrowserService({ homeDir: fakeHome, userDataDir });

    // 1. Brain markdown artifact succeeds with artifactSummary
    const mdRes = await browser.readFilePreview(artifactMd);
    expect(mdRes.ok).toBe(true);
    if (mdRes.ok) {
      expect(mdRes.file.language).toBe('markdown');
      expect(mdRes.file.artifactSummary).toBe('Deep code review summary');
      expect(mdRes.file.content).toContain('# Review Report');
      expect(mdRes.file.truncated).toBe(false);
    }

    // 2. Normal project file via ~/ shorthand with line range succeeds
    const tsRes = await browser.readFilePreview('~/Github/demo/index.ts', {
      startLine: 2,
      endLine: 3,
    });
    expect(tsRes.ok).toBe(true);
    if (tsRes.ok) {
      expect(tsRes.file.language).toBe('typescript');
      expect(tsRes.file.startLine).toBe(2);
      expect(tsRes.file.endLine).toBe(3);
      expect(tsRes.file.totalLines).toBe(4);
    }

    // 3. Empty file succeeds cleanly with totalLines === 0
    const emptyRes = await browser.readFilePreview(emptyTxt);
    expect(emptyRes.ok).toBe(true);
    if (emptyRes.ok) {
      expect(emptyRes.file.content).toBe('');
      expect(emptyRes.file.totalLines).toBe(0);
      expect(emptyRes.file.truncated).toBe(false);
    }

    // 4. Oversized text file truncates at 512 KiB with truncated === true
    const largeRes = await browser.readFilePreview(largeTxt);
    expect(largeRes.ok).toBe(true);
    if (largeRes.ok) {
      expect(largeRes.file.truncated).toBe(true);
      expect(Buffer.byteLength(largeRes.file.content, 'utf8')).toBe(512 * 1024);
    }

    // 5. Sensitive files & symlinks to secrets fail closed with 403 sensitive_file_blocked
    for (const secretPath of [envFile, sshKey, geminiOauth, userDataFile, symlinkSecret]) {
      const blocked = await browser.readFilePreview(secretPath);
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) {
        expect(blocked.status).toBe(403);
        expect(blocked.error).toBe('sensitive_file_blocked');
      }
    }

    // 6. Binary file fails closed with 415
    const binRes = await browser.readFilePreview(binFile);
    expect(binRes).toMatchObject({
      ok: false,
      status: 415,
      error: 'binary_file_not_supported',
    });

    // 7. Outside home & symlink escaping home fail closed with 403
    for (const escaped of [outsideFile, symlinkOutside]) {
      const outRes = await browser.readFilePreview(escaped);
      expect(outRes).toMatchObject({
        ok: false,
        status: 403,
        error: 'path_outside_home',
      });
    }

    // 8. Directory target fails with 400 not_a_file; empty path fails with 400 invalid_path
    expect(await browser.readFilePreview(srcDir)).toMatchObject({
      ok: false,
      status: 400,
      error: 'not_a_file',
    });
    expect(await browser.readFilePreview('   ')).toMatchObject({
      ok: false,
      status: 400,
      error: 'invalid_path',
    });
  });
});
