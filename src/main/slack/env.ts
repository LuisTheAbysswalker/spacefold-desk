import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';

export const DEFAULT_SLACK_ENV_PATH = join(
  homedir(),
  '.config',
  'slack-mcp',
  '.env',
);

export const DEFAULT_SLACK_INBOX_DB_PATH = join(
  homedir(),
  '.gemini',
  'config',
  'sidecars',
  'slack-inbox',
  'inbox.sqlite',
);

const APP_TOKEN_RE = /^xapp-[A-Za-z0-9-]+$/;
const USER_TOKEN_RE = /^(?:xoxe\.)?xoxp-[A-Za-z0-9-]+$/;
const TOKEN_SCRUB_RE = /(?:xapp|xox[a-z]|xoxe\.xox[a-z])-[A-Za-z0-9-]+/gi;
const BEARER_SCRUB_RE = /Bearer\s+[A-Za-z0-9._-]+/gi;

export interface SlackEnvConfig {
  envFilePath: string;
  envFileExists: boolean;
  envFileMtimeMs?: number | null;
  appToken: string | null;
  userToken: string | null;
  appTokenValid: boolean;
  userTokenValid: boolean;
  dbPath: string;
  allowedBotIds: ReadonlySet<string>;
}

const MAX_ENV_FILE_CACHE_ENTRIES = 16;
const envFileParseCache = new Map<
  string,
  { mtimeMs: number; size: number; ino: number; vars: Record<string, string> }
>();

/**
 * Redacts all Slack tokens (xapp-, xoxp-, xoxb-, xoxe.xoxp-, Bearer ...) from logs or error messages.
 */
export function redactSlackTokens(input: string): string {
  return input
    .replace(TOKEN_SCRUB_RE, '[REDACTED_SLACK_TOKEN]')
    .replace(BEARER_SCRUB_RE, 'Bearer [REDACTED]');
}

/**
 * Parses a standard .env file without executing shell code.
 */
export function parseDotEnv(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  const lines = content.split(/\r?\n/);

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.length === 0 || trimmed.startsWith('#')) {
      continue;
    }

    const withoutExport = trimmed.startsWith('export ')
      ? trimmed.slice('export '.length).trim()
      : trimmed;

    const eqIdx = withoutExport.indexOf('=');
    if (eqIdx <= 0) {
      continue;
    }

    const key = withoutExport.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      continue;
    }

    let val = withoutExport.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      const quote = val[0];
      val = val.slice(1, -1);
      if (quote === '"') {
        val = val
          .replace(/\\n/g, '\n')
          .replace(/\\r/g, '\r')
          .replace(/\\"/g, '"')
          .replace(/\\\\/g, '\\');
      }
    } else {
      // Strip trailing inline comment preceded by whitespace
      const commentIdx = val.search(/\s+#/);
      if (commentIdx >= 0) {
        val = val.slice(0, commentIdx).trim();
      }
    }

    result[key] = val;
  }

  return result;
}

export function isValidAppToken(token: string | null | undefined): token is string {
  return typeof token === 'string' && APP_TOKEN_RE.test(token.trim());
}

export function isValidUserToken(token: string | null | undefined): token is string {
  return typeof token === 'string' && USER_TOKEN_RE.test(token.trim());
}

export function expandHomePath(rawPath: string, homeDir: string = homedir()): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~') {
    return homeDir;
  }
  if (trimmed.startsWith('~/') || trimmed.startsWith(`~${sep}`)) {
    return join(homeDir, trimmed.slice(2));
  }
  return resolve(trimmed);
}

export function resolveSlackEnvFilePath(
  customPath?: string | null,
  homeDir?: string,
): string {
  const trimmed = typeof customPath === 'string' ? customPath.trim() : '';
  if (trimmed.length === 0) {
    return homeDir === undefined
      ? DEFAULT_SLACK_ENV_PATH
      : join(homeDir, '.config', 'slack-mcp', '.env');
  }
  if (/[\0\r\n]/.test(trimmed)) {
    throw new Error('Slack 配置文件路径包含非法控制字符');
  }
  return expandHomePath(trimmed, homeDir ?? homedir());
}

export function formatDisplayHomePath(
  absPath: string,
  homeDir: string = homedir(),
): string {
  const normalizedHome = homeDir.replace(/\/+$/, '');
  if (absPath === normalizedHome) {
    return '~';
  }
  if (absPath.startsWith(`${normalizedHome}/`) || absPath.startsWith(`${normalizedHome}${sep}`)) {
    return `~/${absPath.slice(normalizedHome.length + 1)}`;
  }
  return absPath;
}

export interface LoadSlackEnvOptions {
  envFilePath?: string | null;
  processEnv?: NodeJS.ProcessEnv;
  homeDir?: string;
}

/**
 * Dynamically loads Slack credentials and DB path from the configured .env file
 * (defaulting to ~/.config/slack-mcp/.env, falling back to process.env).
 * File values are preferred on reload so token rotation and custom path switches
 * take effect immediately without restarting the app.
 */
export function loadSlackEnv(options: LoadSlackEnvOptions = {}): SlackEnvConfig {
  const envFilePath = resolveSlackEnvFilePath(options.envFilePath, options.homeDir);
  const procEnv = options.processEnv ?? process.env;

  let envFileExists = false;
  let envFileMtimeMs: number | null = null;
  let fileVars: Record<string, string> = {};
  try {
    const stat = statSync(envFilePath);
    if (stat.isFile()) {
      envFileExists = true;
      envFileMtimeMs = stat.mtimeMs;
      const cached = envFileParseCache.get(envFilePath);
      if (
        cached &&
        cached.mtimeMs === stat.mtimeMs &&
        cached.size === stat.size &&
        cached.ino === stat.ino
      ) {
        fileVars = cached.vars;
      } else {
        const raw = readFileSync(envFilePath, 'utf8');
        fileVars = parseDotEnv(raw);
        if (envFileParseCache.size >= MAX_ENV_FILE_CACHE_ENTRIES && !envFileParseCache.has(envFilePath)) {
          const oldest = envFileParseCache.keys().next().value;
          if (oldest !== undefined) {
            envFileParseCache.delete(oldest);
          }
        }
        envFileParseCache.set(envFilePath, {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          ino: stat.ino,
          vars: fileVars,
        });
      }
    } else {
      envFileParseCache.delete(envFilePath);
    }
  } catch {
    envFileExists = false;
    envFileMtimeMs = null;
    fileVars = {};
    envFileParseCache.delete(envFilePath);
  }

  const pick = (key: string): string | null => {
    const fromFile = fileVars[key]?.trim();
    if (fromFile && fromFile.length > 0) {
      return fromFile;
    }
    const fromProc = procEnv[key]?.trim();
    if (fromProc && fromProc.length > 0) {
      return fromProc;
    }
    return null;
  };

  const appToken = pick('SLACK_APP_TOKEN');
  const userToken = pick('SLACK_USER_TOKEN');
  const dbPath = pick('SLACK_INBOX_DB') ?? DEFAULT_SLACK_INBOX_DB_PATH;
  const rawAllowedBots = pick('SLACK_INBOX_ALLOW_BOT_IDS') ?? '';
  const allowedBotIds = new Set(
    rawAllowedBots
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0),
  );

  return {
    envFilePath,
    envFileExists,
    envFileMtimeMs,
    appToken,
    userToken,
    appTokenValid: isValidAppToken(appToken),
    userTokenValid: isValidUserToken(userToken),
    dbPath,
    allowedBotIds,
  };
}
