import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

export interface ResolveResourceSubdirOptions {
  readonly subdir: 'bin' | 'runtime' | 'icons';
  readonly expectedEntry?: string;
  readonly appRoot: string;
  readonly resourcesPath?: string;
  readonly cwd?: string;
  readonly exists?: (path: string) => boolean;
}

/**
 * Resolves embedded asset directories (`resources/bin`, `resources/runtime`) consistently across:
 * - Packaged macOS `.app` bundles (`Contents/Resources/{bin,runtime}`, regardless of cwd or `app.isPackaged`)
 * - Local Electron dev/start runs (`<projectRoot>/resources/{bin,runtime}`)
 */
export function resolveResourceSubdir(options: ResolveResourceSubdirOptions): string {
  const {
    subdir,
    expectedEntry,
    appRoot,
    resourcesPath,
    cwd = process.cwd(),
    exists = existsSync,
  } = options;

  const rawCandidates: string[] = [];
  if (resourcesPath && resourcesPath.trim().length > 0) {
    rawCandidates.push(
      join(resourcesPath, subdir),
      join(resourcesPath, 'resources', subdir),
    );
  }
  rawCandidates.push(
    resolve(appRoot, '..', subdir),
    join(appRoot, 'resources', subdir),
    join(cwd, 'resources', subdir),
  );

  const candidates = Array.from(new Set(rawCandidates));

  if (expectedEntry) {
    for (const candidate of candidates) {
      if (exists(join(candidate, expectedEntry))) {
        return candidate;
      }
    }
  }

  for (const candidate of candidates) {
    if (exists(candidate)) {
      return candidate;
    }
  }

  return candidates[0] ?? join(appRoot, 'resources', subdir);
}
