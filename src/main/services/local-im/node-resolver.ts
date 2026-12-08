import { execFile } from 'node:child_process';
import { access, readdir } from 'node:fs/promises';
import { homedir as osHomedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const MIN_NODE_MAJOR = 22;

export interface NodeResolutionResult {
  readonly ok: true;
  readonly nodePath: string;
  readonly version: string;
  readonly major: number;
}

export interface NodeResolutionFailure {
  readonly ok: false;
  readonly message: string;
}

export type NodeVersionProbe = (nodePath: string, env: NodeJS.ProcessEnv) => Promise<string | null>;

async function fileExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

function parseNodeMajor(rawVersion: string): number | null {
  const m = /^v?(\d+)\./.exec(rawVersion.trim());
  if (!m) {
    return null;
  }
  const major = Number(m[1]);
  return Number.isInteger(major) && major > 0 ? major : null;
}

function compareSemverDesc(a: string, b: string): number {
  const pa = a
    .replace(/^v/i, '')
    .split('.')
    .map((n) => Number.parseInt(n, 10) || 0);
  const pb = b
    .replace(/^v/i, '')
    .split('.')
    .map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i += 1) {
    const diff = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (diff !== 0) {
      return diff;
    }
  }
  return 0;
}

export async function defaultProbeNodeVersion(
  nodePath: string,
  env: NodeJS.ProcessEnv,
): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(nodePath, ['-v'], {
      env,
      timeout: 3_000,
    });
    const first = stdout.trim().split(/\r?\n/)[0]?.trim() ?? '';
    return first.length > 0 ? first : null;
  } catch {
    return null;
  }
}

export function buildEnrichedNodeEnv(
  homeDir: string,
  nodePath: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const extraDirs = [
    dirname(nodePath),
    join(homeDir, '.local', 'bin'),
    join(homeDir, '.volta', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ];
  const currentPath = baseEnv.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin';
  const merged = [...extraDirs, ...currentPath.split(':').filter((p) => p.length > 0)];
  return {
    ...baseEnv,
    PATH: Array.from(new Set(merged)).join(':'),
    ADMIN_ENABLED: baseEnv.ADMIN_ENABLED || 'true',
    LOCAL_IM_ENABLED: baseEnv.LOCAL_IM_ENABLED || 'true',
  };
}

export async function resolveNode22Binary(options?: {
  readonly homeDir?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly probeNodeVersion?: NodeVersionProbe;
}): Promise<NodeResolutionResult | NodeResolutionFailure> {
  const homeDir = options?.homeDir ?? osHomedir();
  const env = options?.env ?? process.env;
  const probe = options?.probeNodeVersion ?? defaultProbeNodeVersion;

  const candidates: string[] = [
    '/opt/homebrew/bin/node',
    '/usr/local/bin/node',
    join(homeDir, '.volta', 'bin', 'node'),
    join(homeDir, '.fnm', 'current', 'bin', 'node'),
    join(homeDir, '.asdf', 'shims', 'node'),
  ];

  // Discover nvm installed Node versions (highest semver first)
  const nvmDir = join(homeDir, '.nvm', 'versions', 'node');
  try {
    const entries = await readdir(nvmDir);
    const sorted = entries.filter((e) => /^v?\d+\./.test(e)).sort(compareSemverDesc);
    for (const ver of sorted) {
      candidates.push(join(nvmDir, ver, 'bin', 'node'));
    }
  } catch {
    // No nvm directory
  }

  // Append entries from PATH
  const pathEnv = env.PATH ?? '';
  for (const dir of pathEnv.split(':')) {
    const trimmed = dir.trim();
    if (trimmed.length > 0) {
      candidates.push(join(trimmed, 'node'));
    }
  }

  const seen = new Set<string>();
  let highestOlder: { version: string; major: number } | null = null;

  for (const candidate of candidates) {
    if (seen.has(candidate)) {
      continue;
    }
    seen.add(candidate);
    if (!(await fileExists(candidate))) {
      continue;
    }
    const version = await probe(candidate, env);
    if (!version) {
      continue;
    }
    const major = parseNodeMajor(version);
    if (major === null) {
      continue;
    }
    if (major >= MIN_NODE_MAJOR) {
      return { ok: true, nodePath: candidate, version, major };
    }
    if (!highestOlder || major > highestOlder.major) {
      highestOlder = { version, major };
    }
  }

  if (highestOlder) {
    return {
      ok: false,
      message: `仅检测到 Node ${highestOlder.version}，local-im-agent 需要 Node ${MIN_NODE_MAJOR}+（请先升级 Node）`,
    };
  }
  return {
    ok: false,
    message: `未在本机找到 Node ${MIN_NODE_MAJOR}+ 可执行文件（已排查 Homebrew / nvm / volta / PATH）`,
  };
}

/**
 * Caches a resolved Node >= 22 binary path across restarts after verifying it still exists on disk.
 */
export class CachedNode22Resolver {
  private cached: { readonly nodePath: string; readonly version: string; readonly major: number } | null =
    null;

  constructor(
    private readonly homeDir: string,
    private readonly env: NodeJS.ProcessEnv,
    private readonly probeNodeVersion: NodeVersionProbe = defaultProbeNodeVersion,
  ) {}

  getCachedPath(): string | null {
    return this.cached?.nodePath ?? null;
  }

  invalidate(): void {
    this.cached = null;
  }

  async resolve(): Promise<NodeResolutionResult | NodeResolutionFailure> {
    if (this.cached && (await fileExists(this.cached.nodePath))) {
      return {
        ok: true,
        nodePath: this.cached.nodePath,
        version: this.cached.version,
        major: this.cached.major,
      };
    }
    const res = await resolveNode22Binary({
      homeDir: this.homeDir,
      env: this.env,
      probeNodeVersion: this.probeNodeVersion,
    });
    if (!res.ok) {
      this.cached = null;
      return res;
    }
    this.cached = {
      nodePath: res.nodePath,
      version: res.version,
      major: res.major,
    };
    return res;
  }
}
