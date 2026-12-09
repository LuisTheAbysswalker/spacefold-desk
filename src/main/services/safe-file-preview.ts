import { realpathSync } from 'node:fs';
import { basename, extname, isAbsolute, relative, resolve, sep } from 'node:path';

export interface SensitiveLocalPathOptions {
  readonly homeDir: string;
  readonly userDataDir?: string;
}

const SENSITIVE_DIR_SEGMENTS = new Set([
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.docker',
  '.password-store',
  '.spacefold-desk',
  'keychains',
]);

const SPACEFOLD_APP_SUPPORT_DIRS = new Set([
  'spacefold desk',
  'spacefold-desk',
  'spacefold',
]);

const SENSITIVE_BASENAMES = new Set([
  '.netrc',
  '.npmrc',
  '.pypirc',
  '.git-credentials',
  '.zsh_history',
  '.bash_history',
  'authorized_keys',
  'credentials',
  'credentials.json',
  'secrets.json',
  'secrets.yaml',
  'secrets.yml',
  'mobile-companion-devices.json',
  'spacefold-desk.json',
  'spacefold_slack_companion.json',
  'remotedesk_all_in_one.json',
]);

const SENSITIVE_EXTENSIONS = new Set([
  '.enc',
  '.sqlite',
  '.sqlite3',
  '.sqlite-wal',
  '.sqlite-shm',
  '.sqlite-journal',
  '.sqlite3-wal',
  '.sqlite3-shm',
  '.db',
  '.db-wal',
  '.db-shm',
  '.db-journal',
  '.pem',
  '.key',
  '.p12',
  '.pfx',
  '.jks',
  '.keystore',
]);

const SSH_PRIVATE_KEY_PREFIXES = ['id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa'] as const;

function tryRealpathSync(targetPath: string): string | null {
  try {
    return realpathSync(targetPath);
  } catch {
    return null;
  }
}

/**
 * Checks whether `candidate` stays strictly inside `root` (or equals `root`).
 * Correctly allows legitimate dotfiles/filenames starting with `..` (such as `..foo.ts`)
 * while rejecting `..` and `../...` traversal paths.
 */
export function isPathInsideRoot(candidate: string, root: string): boolean {
  const rel = relative(root, candidate);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * Returns `true` when `targetPath` points to an Antigravity brain artifact under
 * `~/.gemini/antigravity/brain/<...>` (excluding `.system_generated`).
 */
export function isBrainArtifactPath(homeDir: string, targetPath: string): boolean {
  const homeRoot = tryRealpathSync(homeDir) ?? resolve(homeDir);
  const resolvedTarget = tryRealpathSync(targetPath) ?? resolve(targetPath);
  if (!isPathInsideRoot(resolvedTarget, homeRoot)) {
    return false;
  }
  const relParts = relative(homeRoot, resolvedTarget)
    .split(sep)
    .filter((segment) => segment.length > 0);
  return (
    relParts.length >= 4 &&
    relParts[0]?.toLowerCase() === '.gemini' &&
    relParts[1]?.toLowerCase() === 'antigravity' &&
    relParts[2]?.toLowerCase() === 'brain' &&
    !relParts.some((segment) => segment.toLowerCase() === '.system_generated')
  );
}

function isSensitiveSinglePath(
  candidatePath: string,
  homeRoot: string,
  userDataRoot: string | null,
): boolean {
  if (userDataRoot !== null && isPathInsideRoot(candidatePath, userDataRoot)) {
    return true;
  }

  const insideHome = isPathInsideRoot(candidatePath, homeRoot);
  if (insideHome) {
    const relParts = relative(homeRoot, candidatePath)
      .split(sep)
      .filter((segment) => segment.length > 0);

    // Reject previewing the home directory root itself
    if (relParts.length === 0) {
      return true;
    }

    const firstLower = relParts[0]?.toLowerCase() ?? '';
    const secondLower = relParts[1]?.toLowerCase() ?? '';
    const thirdLower = relParts[2]?.toLowerCase() ?? '';

    // Block macOS Spacefold Desk Application Support directories
    if (
      relParts.length >= 3 &&
      firstLower === 'library' &&
      secondLower === 'application support' &&
      SPACEFOLD_APP_SUPPORT_DIRS.has(thirdLower)
    ) {
      return true;
    }

    // Block ~/.config/gh (GitHub CLI credentials)
    if (relParts.length >= 2 && firstLower === '.config' && secondLower === 'gh') {
      return true;
    }

    // Inside ~/.gemini, ONLY allow read-only brain artifacts (still blocking .system_generated)
    if (firstLower === '.gemini') {
      const isBrain =
        relParts.length >= 4 &&
        secondLower === 'antigravity' &&
        thirdLower === 'brain' &&
        !relParts.some((segment) => segment.toLowerCase() === '.system_generated');
      if (!isBrain) {
        return true;
      }
    }
  }

  // Check every path segment for sensitive directories regardless of home containment
  const allSegments = candidatePath.split(sep).filter((segment) => segment.length > 0);
  for (const segment of allSegments) {
    if (SENSITIVE_DIR_SEGMENTS.has(segment.toLowerCase())) {
      return true;
    }
  }

  // Also catch nested .config/gh even if checked against a non-home root
  for (let i = 0; i < allSegments.length - 1; i += 1) {
    if (
      allSegments[i]?.toLowerCase() === '.config' &&
      allSegments[i + 1]?.toLowerCase() === 'gh'
    ) {
      return true;
    }
  }

  const baseLower = basename(candidatePath).toLowerCase();
  if (baseLower.length === 0) {
    return true;
  }
  if (SENSITIVE_BASENAMES.has(baseLower)) {
    return true;
  }
  if ((baseLower === '.env' || baseLower.startsWith('.env.')) && baseLower !== '.env.example') {
    return true;
  }
  for (const prefix of SSH_PRIVATE_KEY_PREFIXES) {
    if (baseLower.startsWith(prefix)) {
      return true;
    }
  }
  const ext = extname(baseLower);
  if (SENSITIVE_EXTENSIONS.has(ext)) {
    return true;
  }

  return false;
}

/**
 * Unified fail-closed sensitivity guard for local file preview across Desktop IPC
 * and Mobile Companion / AGY ACP bridge.
 */
export function isSensitiveLocalPath(
  resolvedPath: string,
  options: SensitiveLocalPathOptions,
): boolean {
  const lexicalTarget = resolve(resolvedPath);
  const lexicalHome = resolve(options.homeDir);
  const realHome = tryRealpathSync(lexicalHome) ?? lexicalHome;
  const lexicalUserData =
    options.userDataDir && options.userDataDir.trim().length > 0
      ? resolve(options.userDataDir)
      : null;
  const realUserData =
    lexicalUserData !== null ? (tryRealpathSync(lexicalUserData) ?? lexicalUserData) : null;

  // Check lexical path against both lexical and canonical roots
  if (isSensitiveSinglePath(lexicalTarget, lexicalHome, lexicalUserData)) {
    return true;
  }
  if (realHome !== lexicalHome || realUserData !== lexicalUserData) {
    if (isSensitiveSinglePath(lexicalTarget, realHome, realUserData)) {
      return true;
    }
  }

  // If the path exists on disk (including symlinks), resolve realpath and check fail-closed
  const realTarget = tryRealpathSync(lexicalTarget);
  if (realTarget !== null) {
    const startedInsideHome =
      isPathInsideRoot(lexicalTarget, lexicalHome) || isPathInsideRoot(lexicalTarget, realHome);
    if (startedInsideHome && !isPathInsideRoot(realTarget, realHome)) {
      // Symlink escaped outside homeDir
      return true;
    }
    if (isSensitiveSinglePath(realTarget, realHome, realUserData)) {
      return true;
    }
  }

  return false;
}
