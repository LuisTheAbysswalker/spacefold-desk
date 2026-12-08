import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import {
  MobileDropStore,
  buildContentDisposition,
  sanitizeDropFileName,
} from './mobile-drop-store';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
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

describe('MobileDropStore', () => {
  it('sanitizes untrusted filenames and builds injection-safe Content-Disposition headers', () => {
    expect(sanitizeDropFileName('../../etc/passwd')).toBe('passwd');
    expect(sanitizeDropFileName('C:\\Users\\evil\\..\\secret.txt')).toBe('secret.txt');
    expect(sanitizeDropFileName(encodeURIComponent('屏幕截图 2026.png'))).toBe('屏幕截图 2026.png');
    expect(sanitizeDropFileName('...hidden\r\nname.txt')).toBe('hiddenname.txt');
    expect(sanitizeDropFileName('', 'image/png', 1700000000000)).toBe('drop-1700000000000.png');

    const header = buildContentDisposition('报告 "v1"\r\nX-Injected: bad.pdf');
    expect(header).not.toContain('\r');
    expect(header).not.toContain('\n');
    expect(header).toContain("filename*=UTF-8''");
  });

  it('creates text and URL drops, auto-detects URLs, and rejects unsafe protocols', async () => {
    const root = await makeTempDir('spacefold-drop-text-');
    const store = new MobileDropStore({
      storageDir: join(root, 'storage'),
      downloadsDir: join(root, 'downloads'),
    });

    const urlRes = await store.createTextDrop({
      direction: 'mac_to_mobile',
      text: 'https://example.com/docs/intro',
    });
    expect(urlRes.ok).toBe(true);
    if (!urlRes.ok) throw new Error('expected ok');
    expect(urlRes.item.kind).toBe('url');
    expect(urlRes.item.title).toContain('example.com');

    const badUrl = await store.createTextDrop({
      direction: 'mobile_to_mac',
      kind: 'url',
      text: 'javascript:alert(1)',
    });
    expect(badUrl.ok).toBe(false);
    if (!badUrl.ok) {
      expect(badUrl.status).toBe(400);
    }

    const tooBig = await store.createTextDrop({
      direction: 'mac_to_mobile',
      text: 'a'.repeat(256 * 1024 + 10),
    });
    expect(tooBig.ok).toBe(false);
    if (!tooBig.ok) {
      expect(tooBig.status).toBe(413);
    }

    // Persists across reload
    const reloaded = new MobileDropStore({
      storageDir: join(root, 'storage'),
      downloadsDir: join(root, 'downloads'),
    });
    expect(reloaded.listItems()).toHaveLength(1);
    expect(reloaded.listItems()[0]?.id).toBe(urlRes.item.id);
  });

  it('streams inbound mobile files to downloadsDir with SHA-256, collision deduplication, and size cap', async () => {
    const root = await makeTempDir('spacefold-drop-inbound-');
    const downloadsDir = join(root, 'downloads');
    const store = new MobileDropStore({
      storageDir: join(root, 'storage'),
      downloadsDir,
      maxFileBytes: 1024,
    });

    const payload1 = Buffer.from('hello-mobile-file-payload-1', 'utf8');
    const sha1 = createHash('sha256').update(payload1).digest('hex');

    const first = await store.saveInboundMobileFileStream(Readable.from([payload1]), {
      rawFileName: encodeURIComponent('../nested/照片.png'),
      contentType: 'image/png',
    });
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error('expected first ok');
    expect(first.item.direction).toBe('mobile_to_mac');
    expect(first.item.kind).toBe('image');
    expect(first.item.fileName).toBe('照片.png');
    expect(first.item.sha256).toBe(sha1);
    expect(first.item.size).toBe(payload1.length);
    expect(first.item.savedPath).toBeDefined();
    expect(await readFile(first.item.savedPath!)).toEqual(payload1);

    // Same filename deduplicates cleanly without overwriting first file
    const payload2 = Buffer.from('second-photo-bytes', 'utf8');
    const second = await store.saveInboundMobileFileStream(Readable.from([payload2]), {
      rawFileName: encodeURIComponent('照片.png'),
      contentType: 'image/png',
    });
    expect(second.ok).toBe(true);
    if (!second.ok) throw new Error('expected second ok');
    expect(second.item.fileName).toBe('照片 (1).png');
    expect(await readFile(first.item.savedPath!)).toEqual(payload1);
    expect(await readFile(second.item.savedPath!)).toEqual(payload2);

    // Oversized stream fails closed with 413 and leaves no orphan temp files
    const huge = Buffer.alloc(1500, 0x41);
    const tooLarge = await store.saveInboundMobileFileStream(
      Readable.from([huge.subarray(0, 600), huge.subarray(600)]),
      { rawFileName: 'big.bin' },
    );
    expect(tooLarge.ok).toBe(false);
    if (!tooLarge.ok) {
      expect(tooLarge.status).toBe(413);
    }

    // Empty upload fails closed with 400
    const emptyRes = await store.saveInboundMobileFileStream(Readable.from([]), {
      rawFileName: 'empty.txt',
    });
    expect(emptyRes.ok).toBe(false);
    if (!emptyRes.ok) {
      expect(emptyRes.status).toBe(400);
    }
  });

  it('auto-evicts oldest staged files beyond maxItems and blocks symlink escapes via realpath', async () => {
    const root = await makeTempDir('spacefold-drop-evict-');
    const outsideDir = await makeTempDir('spacefold-drop-outside-');
    let clock = 1_700_000_000_000;
    const store = new MobileDropStore({
      storageDir: join(root, 'storage'),
      downloadsDir: join(root, 'downloads'),
      maxItems: 3,
      now: () => {
        clock += 1000;
        return clock;
      },
    });

    const stagedPaths: string[] = [];
    for (let i = 0; i < 4; i += 1) {
      const res = await store.stageBufferForMobile({
        buffer: Buffer.from(`file-body-${i}`, 'utf8'),
        fileName: `doc-${i}.txt`,
        mime: 'text/plain',
      });
      expect(res.ok).toBe(true);
      if (res.ok && res.item.savedPath) {
        stagedPaths.push(res.item.savedPath);
      }
    }

    expect(store.listItems()).toHaveLength(3);
    // Oldest staged file (index 0) must have been cleaned up automatically
    await expect(stat(stagedPaths[0]!)).rejects.toThrow();
    // Newer staged files remain intact
    await expect(stat(stagedPaths[3]!)).resolves.toBeDefined();

    // Symlink escape guard on download & reveal
    const latestItem = store.listItems()[0]!;
    const secretFile = join(outsideDir, 'secret.txt');
    await writeFile(secretFile, 'top-secret');
    await rm(latestItem.savedPath!);
    await symlink(secretFile, latestItem.savedPath!);

    const dlBlocked = await store.resolveFileForDownload(latestItem.id);
    expect(dlBlocked.ok).toBe(false);
    if (!dlBlocked.ok) {
      expect(dlBlocked.status).toBe(403);
    }

    const revealBlocked = await store.resolveFileForReveal(latestItem.id);
    expect(revealBlocked.ok).toBe(false);
  });

  it('stages local Mac files, rejects directories, and deletes staged files on deleteDrop', async () => {
    const root = await makeTempDir('spacefold-drop-local-');
    const srcDir = join(root, 'src');
    await mkdir(srcDir, { recursive: true });
    const srcFile = join(srcDir, 'notes.md');
    const content = Buffer.from('# Spacefold Drop\n', 'utf8');
    await writeFile(srcFile, content);

    const store = new MobileDropStore({
      storageDir: join(root, 'storage'),
      downloadsDir: join(root, 'downloads'),
    });

    const dirRejected = await store.stageLocalFileForMobile(srcDir);
    expect(dirRejected.ok).toBe(false);

    const staged = await store.stageLocalFileForMobile(srcFile);
    expect(staged.ok).toBe(true);
    if (!staged.ok) throw new Error('expected staged ok');
    expect(staged.item.fileName).toBe('notes.md');
    expect(staged.item.sha256).toBe(createHash('sha256').update(content).digest('hex'));

    const resolved = await store.resolveFileForDownload(staged.item.id);
    expect(resolved.ok).toBe(true);

    const del = await store.deleteDrop(staged.item.id);
    expect(del.deleted).toBe(true);
    await expect(stat(staged.item.savedPath!)).rejects.toThrow();
    // Original user file is untouched
    expect(await readFile(srcFile)).toEqual(content);
  });

  it('rolls back in-memory state and cleans up renamed target file if index persistence fails', async () => {
    const root = await makeTempDir('spacefold-drop-rollback-');
    const storageDir = join(root, 'storage');
    const downloadsDir = join(root, 'downloads');
    const store = new MobileDropStore({ storageDir, downloadsDir });

    // Force persistIndexLocked() rename to fail by turning the index file path into a non-empty directory
    const indexPath = join(storageDir, 'index.json');
    await mkdir(join(indexPath, 'blocker'), { recursive: true });

    const payload = Buffer.from('should-be-cleaned-up', 'utf8');
    const res = await store.saveInboundMobileFileStream(
      (async function* () {
        yield payload;
      })(),
      {
        rawFileName: 'orphan-test.txt',
        contentType: 'text/plain',
      },
    );

    expect(res.ok).toBe(false);
    expect(store.listItems()).toHaveLength(0);
    await expect(stat(join(downloadsDir, 'orphan-test.txt'))).rejects.toThrow();
  });
});
