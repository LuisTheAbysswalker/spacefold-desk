import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { resolveResourceSubdir } from './resource-paths';

describe('resolveResourceSubdir', () => {
  it('resolves packaged Contents/Resources/{runtime,bin} even when launched from Finder (cwd=/)', () => {
    const resourcesPath = '/Applications/Spacefold Desk.app/Contents/Resources';
    const appRoot = join(resourcesPath, 'app');
    const existing = new Set<string>([
      join(resourcesPath, 'runtime'),
      join(resourcesPath, 'runtime', 'SpacefoldHost.app'),
      join(resourcesPath, 'bin'),
      join(resourcesPath, 'bin', 'spacefold-tailscaled'),
    ]);

    const runtimeDir = resolveResourceSubdir({
      subdir: 'runtime',
      expectedEntry: 'SpacefoldHost.app',
      appRoot,
      resourcesPath,
      cwd: '/',
      exists: (p) => existing.has(p),
    });
    expect(runtimeDir).toBe(join(resourcesPath, 'runtime'));

    const binDir = resolveResourceSubdir({
      subdir: 'bin',
      expectedEntry: 'spacefold-tailscaled',
      appRoot,
      resourcesPath,
      cwd: '/',
      exists: (p) => existing.has(p),
    });
    expect(binDir).toBe(join(resourcesPath, 'bin'));
  });

  it('falls back to repo resources/ in local dev mode and skips empty candidate directories', () => {
    const electronResources = '/repo/node_modules/electron/dist/Electron.app/Contents/Resources';
    const appRoot = '/repo';
    const existing = new Set<string>([
      join(electronResources, 'runtime'), // empty dir without SpacefoldHost.app
      join(appRoot, 'resources', 'runtime'),
      join(appRoot, 'resources', 'runtime', 'SpacefoldHost.app'),
    ]);

    const runtimeDir = resolveResourceSubdir({
      subdir: 'runtime',
      expectedEntry: 'SpacefoldHost.app',
      appRoot,
      resourcesPath: electronResources,
      cwd: '/repo',
      exists: (p) => existing.has(p),
    });
    expect(runtimeDir).toBe(join(appRoot, 'resources', 'runtime'));
  });

  it('resolves parent Contents/Resources from appRoot even if resourcesPath is omitted', () => {
    const resourcesPath = '/tmp/Spacefold Desk.app/Contents/Resources';
    const appRoot = join(resourcesPath, 'app');
    const existing = new Set<string>([
      join(resourcesPath, 'runtime', 'SpacefoldHost.app'),
    ]);

    const runtimeDir = resolveResourceSubdir({
      subdir: 'runtime',
      expectedEntry: 'SpacefoldHost.app',
      appRoot,
      resourcesPath: undefined,
      cwd: '/',
      exists: (p) => existing.has(p),
    });
    expect(runtimeDir).toBe(join(resourcesPath, 'runtime'));
  });

  it('resolves repo resources/icons including authentic Retina macOS tray template assets', () => {
    const repoRoot = resolve(__dirname, '../../..');
    const iconsDir = resolveResourceSubdir({
      subdir: 'icons',
      expectedEntry: 'trayTemplate.png',
      appRoot: repoRoot,
      resourcesPath: undefined,
      cwd: repoRoot,
    });
    expect(iconsDir).toBe(join(repoRoot, 'resources', 'icons'));
    expect(existsSync(join(iconsDir, 'app-icon.png'))).toBe(true);
    expect(existsSync(join(iconsDir, 'trayTemplate.png'))).toBe(true);
    expect(existsSync(join(iconsDir, 'trayTemplate@2x.png'))).toBe(true);
  });
});
