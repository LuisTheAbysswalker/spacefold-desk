import { existsSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Auth environment variables needed by AI review CLIs (`claude`, `codex`, `agy`).
 * Preserved by default when `stripSecrets: true` so unrelated app secrets are stripped
 * while the invoked CLI can still authenticate.
 */
export const AI_CLI_AUTH_ENV_KEYS = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'OPENAI_API_KEY',
  'CODEX_API_KEY',
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_GENAI_API_KEY',
] as const;

/**
 * Auth environment variables optionally used by GitHub CLI (`gh`).
 */
export const GH_CLI_AUTH_ENV_KEYS = [
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
] as const;

const SECRET_ENV_KEY_RE =
  /(?:^DATABASE_URL$|^REDIS_URL$|(?:_API_KEY|_TOKEN|_SECRET|_PASSWORD|_PASSWD|_PRIVATE_KEY|_AUTH_KEY)$|^(?:SLACK|LINEAR|TELEGRAM|DISCORD)_)/i;

export interface BuildEnrichedEnvOptions {
  readonly stripSecrets?: boolean;
  readonly preserveKeys?: readonly string[];
  readonly extra?: Readonly<Record<string, string>>;
  readonly baseEnv?: NodeJS.ProcessEnv;
}

/**
 * Builds an enriched subprocess environment suitable for packaged macOS `.app` launches
 * (where Finder inherits only `/usr/bin:/bin:/usr/sbin:/sbin`), optionally stripping
 * unrelated sensitive environment variables.
 */
export function buildEnrichedEnv(
  homeDir: string,
  options: BuildEnrichedEnvOptions = {},
): NodeJS.ProcessEnv {
  const sourceEnv = options.baseEnv ?? process.env;
  const extraDirs = [
    join(homeDir, '.local', 'bin'),
    join(homeDir, '.volta', 'bin'),
    join(homeDir, '.npm-global', 'bin'),
    '/opt/homebrew/bin',
    '/opt/homebrew/sbin',
    '/usr/local/bin',
    '/usr/local/sbin',
  ];
  const currentPath = sourceEnv.PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin';
  const mergedPath = [...extraDirs, ...currentPath.split(':').filter((p) => p.length > 0)];

  const result: NodeJS.ProcessEnv = {};
  const preserved = options.stripSecrets
    ? new Set<string>((options.preserveKeys ?? AI_CLI_AUTH_ENV_KEYS).map((k) => k.toUpperCase()))
    : null;

  for (const [key, value] of Object.entries(sourceEnv)) {
    if (value === undefined) continue;
    if (preserved !== null && SECRET_ENV_KEY_RE.test(key) && !preserved.has(key.toUpperCase())) {
      continue;
    }
    result[key] = value;
  }

  result.PATH = Array.from(new Set(mergedPath)).join(':');

  if (options.extra) {
    for (const [key, value] of Object.entries(options.extra)) {
      result[key] = value;
    }
  }

  return result;
}

/**
 * Resolves a CLI binary across standard macOS user/Homebrew/system install paths
 * so packaged `.app` bundles work reliably when launched from Finder.
 */
export function resolveCliBinaryPath(
  binaryName: string,
  homeDir: string,
  fileExists: (path: string) => boolean = existsSync,
): string {
  const candidates = [
    join(homeDir, '.local', 'bin', binaryName),
    `/opt/homebrew/bin/${binaryName}`,
    `/usr/local/bin/${binaryName}`,
  ];
  for (const candidate of candidates) {
    if (fileExists(candidate)) {
      return candidate;
    }
  }
  return binaryName;
}
