import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import type { MaintenanceTrackerType } from '../../../shared/maintenance-types';
import {
  GH_CLI_AUTH_ENV_KEYS,
  buildEnrichedEnv,
  resolveCliBinaryPath,
} from '../env-utils';
import type { SafeStorageLike } from '../preferences';

const execFileAsync = promisify(execFile);

const LINEAR_KEY_FILENAME = 'maintenance-linear-key.enc';
const MAX_LINEAR_KEY_LEN = 512;
const DEFAULT_TRACKER_TIMEOUT_MS = 10_000;

const StoredSecretRecordSchema = z.object({
  version: z.literal(1),
  mode: z.enum(['safeStorage', 'plain-fallback']),
  data: z.string().min(1),
});

function isNodeErrno(err: unknown): err is NodeJS.ErrnoException {
  return typeof err === 'object' && err !== null && 'code' in err;
}

/**
 * Sidecar encrypted credential storage for optional Linear API Key.
 * Mirrors PreferencesStore's fail-closed `safeStorage` sidecar pattern (0o600 atomic write).
 * Never exposes the raw key via logs or public DTOs.
 */
export class MaintenanceSecretStore {
  private readonly linearKeyPath: string;
  private readonly safeStorage?: SafeStorageLike;
  private writeQueue: Promise<void> = Promise.resolve();
  private cachedKey: { readonly raw: string; readonly value: string | null } | null = null;
  private failedDecryptRaw: string | null = null;

  constructor(baseDir: string, options: { readonly safeStorage?: SafeStorageLike } = {}) {
    this.linearKeyPath = join(baseDir, LINEAR_KEY_FILENAME);
    this.safeStorage = options.safeStorage;
  }

  get keyPath(): string {
    return this.linearKeyPath;
  }

  async drainWrites(): Promise<void> {
    await this.writeQueue.catch(() => undefined);
  }

  async getLinearApiKey(): Promise<string | null> {
    let raw: string;
    try {
      raw = await readFile(this.linearKeyPath, 'utf8');
    } catch {
      this.cachedKey = null;
      this.failedDecryptRaw = null;
      return null;
    }
    if (this.cachedKey && this.cachedKey.raw === raw) {
      return this.cachedKey.value;
    }
    if (this.failedDecryptRaw === raw) {
      return null;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      return null;
    }
    const parsed = StoredSecretRecordSchema.safeParse(parsedJson);
    if (!parsed.success) {
      return null;
    }
    const buf = Buffer.from(parsed.data.data, 'base64');
    if (buf.length === 0) {
      return null;
    }
    try {
      let decoded: string;
      if (parsed.data.mode === 'safeStorage') {
        if (!this.safeStorage || !this.safeStorage.isEncryptionAvailable()) {
          return null;
        }
        decoded = this.safeStorage.decryptString(buf);
      } else {
        decoded = buf.toString('utf8');
      }
      const trimmed = decoded.trim();
      const value = trimmed.length > 0 ? trimmed : null;
      this.failedDecryptRaw = null;
      this.cachedKey = { raw, value };
      return value;
    } catch {
      this.cachedKey = null;
      this.failedDecryptRaw = raw;
      return null;
    }
  }

  async hasLinearApiKey(): Promise<boolean> {
    const key = await this.getLinearApiKey();
    return key !== null;
  }

  async setLinearApiKey(apiKey: string | null): Promise<boolean> {
    if (apiKey !== null) {
      if (typeof apiKey !== 'string') {
        throw new Error('Linear API Key 必须是字符串');
      }
      if (apiKey.length > MAX_LINEAR_KEY_LEN || /[\0\r\n]/.test(apiKey)) {
        throw new Error('Linear API Key 包含非法字符或超过长度上限');
      }
    }
    const trimmed = apiKey === null ? '' : apiKey.trim();
    let hasKey = false;

    const run = this.writeQueue.then(async () => {
      if (trimmed.length === 0) {
        this.cachedKey = null;
        this.failedDecryptRaw = null;
        await unlink(this.linearKeyPath).catch((err: unknown) => {
          if (!isNodeErrno(err) || err.code !== 'ENOENT') {
            throw err;
          }
        });
        hasKey = false;
        return;
      }

      let encoded:
        | { version: 1; mode: 'safeStorage'; data: string }
        | { version: 1; mode: 'plain-fallback'; data: string };

      if (this.safeStorage !== undefined) {
        if (!this.safeStorage.isEncryptionAvailable()) {
          throw new Error('系统安全钥匙串（safeStorage）当前不可用，拒绝以明文保存 Linear API Key');
        }
        encoded = {
          version: 1,
          mode: 'safeStorage',
          data: this.safeStorage.encryptString(trimmed).toString('base64'),
        };
      } else {
        encoded = {
          version: 1,
          mode: 'plain-fallback',
          data: Buffer.from(trimmed, 'utf8').toString('base64'),
        };
      }

      await mkdir(dirname(this.linearKeyPath), { recursive: true });
      const tmpPath = `${this.linearKeyPath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
      const payload = `${JSON.stringify(encoded)}\n`;
      try {
        await writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
        await chmod(tmpPath, 0o600);
        await rename(tmpPath, this.linearKeyPath);
        this.failedDecryptRaw = null;
        this.cachedKey = { raw: payload, value: trimmed };
        hasKey = true;
      } catch (err: unknown) {
        await unlink(tmpPath).catch(() => undefined);
        throw err;
      }
    });

    this.writeQueue = run.catch(() => undefined);
    await run;
    return hasKey;
  }
}

// ---------------------------------------------------------------------------
// Pluggable Issue Tracker Adapter Interface & Implementations
// ---------------------------------------------------------------------------

export interface TrackerConflictEntry {
  readonly key: string;
  readonly title: string;
  readonly status: string;
  readonly url: string | null;
  readonly files: readonly string[];
  readonly kind: 'pr' | 'issue';
}

export interface TrackerScanContext {
  readonly repoPath: string;
  readonly teamKey: string | null;
  readonly signal: AbortSignal;
}

export interface TrackerScanResult {
  readonly ok: boolean;
  readonly activeEntries: readonly TrackerConflictEntry[];
  readonly warning?: string;
}

export interface IssueTrackerAdapter {
  readonly type: MaintenanceTrackerType;
  scanActiveWork(context: TrackerScanContext): Promise<TrackerScanResult>;
}

export class NoopTrackerAdapter implements IssueTrackerAdapter {
  readonly type: MaintenanceTrackerType = 'none';

  async scanActiveWork(): Promise<TrackerScanResult> {
    return { ok: true, activeEntries: [] };
  }
}

const GhPrListItemSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  url: z.string().optional(),
  state: z.string().optional(),
  files: z
    .array(
      z.object({
        path: z.string(),
      }),
    )
    .optional(),
});

export type RunGhCommandFn = (
  args: readonly string[],
  options: { readonly cwd: string; readonly timeoutMs: number; readonly signal: AbortSignal },
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

async function defaultRunGhCommand(
  args: readonly string[],
  options: { readonly cwd: string; readonly timeoutMs: number; readonly signal: AbortSignal },
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  const home = homedir();
  const ghBin = resolveCliBinaryPath('gh', home);
  const result = await execFileAsync(ghBin, [...args], {
    cwd: options.cwd,
    env: buildEnrichedEnv(home, {
      stripSecrets: true,
      preserveKeys: GH_CLI_AUTH_ENV_KEYS,
      extra: { GIT_TERMINAL_PROMPT: '0' },
    }),
    timeout: options.timeoutMs,
    maxBuffer: 2 * 1024 * 1024,
    signal: options.signal,
    encoding: 'utf8',
  });
  return {
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

export class GitHubGhTrackerAdapter implements IssueTrackerAdapter {
  readonly type: MaintenanceTrackerType = 'github';
  private readonly runGh: RunGhCommandFn;
  private readonly timeoutMs: number;

  constructor(
    deps: { readonly runGh?: RunGhCommandFn; readonly timeoutMs?: number } = {},
  ) {
    this.runGh = deps.runGh ?? defaultRunGhCommand;
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_TRACKER_TIMEOUT_MS;
  }

  async scanActiveWork(context: TrackerScanContext): Promise<TrackerScanResult> {
    if (context.signal.aborted) {
      return { ok: false, activeEntries: [], warning: 'GitHub PR 探测已取消' };
    }
    try {
      const { stdout } = await this.runGh(
        ['pr', 'list', '--state', 'open', '--limit', '30', '--json', 'number,title,url,state,files'],
        {
          cwd: context.repoPath,
          timeoutMs: this.timeoutMs,
          signal: context.signal,
        },
      );
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(stdout.trim() || '[]');
      } catch {
        return {
          ok: false,
          activeEntries: [],
          warning: 'GitHub CLI (gh) 返回了无法解析的 JSON，已跳过 PR 冲突检测',
        };
      }
      const checked = z.array(GhPrListItemSchema).safeParse(parsedJson);
      if (!checked.success) {
        return {
          ok: false,
          activeEntries: [],
          warning: 'GitHub PR 列表字段不匹配，已跳过 PR 冲突检测',
        };
      }

      const activeEntries: TrackerConflictEntry[] = checked.data.map((pr) => ({
        key: `#${pr.number}`,
        title: pr.title.trim(),
        status: pr.state?.trim() || 'OPEN',
        url: pr.url?.trim() || null,
        files: (pr.files ?? []).map((f) => f.path.trim()).filter((p) => p.length > 0),
        kind: 'pr',
      }));
      return { ok: true, activeEntries };
    } catch (err: unknown) {
      if (context.signal.aborted) {
        return { ok: false, activeEntries: [], warning: 'GitHub PR 探测已取消' };
      }
      const isMissing = isNodeErrno(err) && err.code === 'ENOENT';
      return {
        ok: false,
        activeEntries: [],
        warning: isMissing
          ? '未检测到 GitHub CLI (gh)，已跳过 PR 冲突检测'
          : 'GitHub CLI (gh) 查询失败或未登录，已跳过 PR 冲突检测',
      };
    }
  }
}

const LinearGraphqlResponseSchema = z.object({
  data: z
    .object({
      issues: z
        .object({
          nodes: z.array(
            z.object({
              identifier: z.string(),
              title: z.string(),
              url: z.string().nullable().optional(),
              state: z
                .object({
                  name: z.string(),
                  type: z.string().optional(),
                })
                .nullable()
                .optional(),
            }),
          ),
        })
        .nullable()
        .optional(),
    })
    .nullable()
    .optional(),
  errors: z.array(z.object({ message: z.string() })).optional(),
});

const LINEAR_ACTIVE_ISSUES_QUERY = `
  query ActiveTeamIssues($teamKey: String!) {
    issues(
      first: 50
      filter: {
        team: { key: { eq: $teamKey } }
        state: { type: { in: ["started", "unstarted"] } }
      }
    ) {
      nodes {
        identifier
        title
        url
        state {
          name
          type
        }
      }
    }
  }
`;

export type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export class LinearGraphqlTrackerAdapter implements IssueTrackerAdapter {
  readonly type: MaintenanceTrackerType = 'linear';
  private readonly loadApiKey: () => Promise<string | null>;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private readonly endpoint: string;

  constructor(deps: {
    readonly loadApiKey: () => Promise<string | null>;
    readonly fetchImpl?: FetchLike;
    readonly timeoutMs?: number;
    readonly endpoint?: string;
  }) {
    this.loadApiKey = deps.loadApiKey;
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.timeoutMs = deps.timeoutMs ?? DEFAULT_TRACKER_TIMEOUT_MS;
    this.endpoint = deps.endpoint ?? 'https://api.linear.app/graphql';
  }

  async scanActiveWork(context: TrackerScanContext): Promise<TrackerScanResult> {
    const teamKey = context.teamKey?.trim() ?? '';
    if (teamKey.length === 0) {
      return {
        ok: false,
        activeEntries: [],
        warning: '项目未设置 Linear Team Key，已跳过 Linear 工单冲突检测',
      };
    }

    const apiKey = await this.loadApiKey();
    if (!apiKey) {
      return {
        ok: false,
        activeEntries: [],
        warning: '未配置 Linear API Key，已跳过 Linear 工单冲突检测',
      };
    }

    const timeoutController = new AbortController();
    const timer = setTimeout(() => timeoutController.abort(), this.timeoutMs);
    timer.unref();

    const onParentAbort = (): void => {
      timeoutController.abort();
    };
    if (context.signal.aborted) {
      clearTimeout(timer);
      return { ok: false, activeEntries: [], warning: 'Linear 冲突检测已取消' };
    }
    context.signal.addEventListener('abort', onParentAbort, { once: true });

    try {
      const response = await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: apiKey,
        },
        body: JSON.stringify({
          query: LINEAR_ACTIVE_ISSUES_QUERY,
          variables: { teamKey },
        }),
        signal: timeoutController.signal,
      });

      if (!response.ok) {
        return {
          ok: false,
          activeEntries: [],
          warning:
            response.status === 401 || response.status === 403
              ? 'Linear API Key 认证失败，已跳过工单冲突检测'
              : `Linear API 请求失败 (HTTP ${response.status})，已跳过工单冲突检测`,
        };
      }

      const rawJson: unknown = await response.json();
      const parsed = LinearGraphqlResponseSchema.safeParse(rawJson);
      if (!parsed.success) {
        return {
          ok: false,
          activeEntries: [],
          warning: 'Linear GraphQL 响应格式无效，已跳过工单冲突检测',
        };
      }

      if (parsed.data.errors && parsed.data.errors.length > 0) {
        return {
          ok: false,
          activeEntries: [],
          warning: 'Linear GraphQL 返回错误，已跳过工单冲突检测',
        };
      }

      const nodes = parsed.data.data?.issues?.nodes ?? [];
      const activeEntries: TrackerConflictEntry[] = nodes.map((node) => ({
        key: node.identifier.trim(),
        title: node.title.trim(),
        status: node.state?.name?.trim() || 'Active',
        url: node.url?.trim() || null,
        files: [],
        kind: 'issue',
      }));

      return { ok: true, activeEntries };
    } catch {
      return {
        ok: false,
        activeEntries: [],
        warning: timeoutController.signal.aborted
          ? 'Linear API 查询超时（10s），已跳过工单冲突检测'
          : 'Linear API 网络异常，已跳过工单冲突检测',
      };
    } finally {
      clearTimeout(timer);
      context.signal.removeEventListener('abort', onParentAbort);
    }
  }
}

export interface LinearIssueFetcherLike {
  fetchActiveTeamIssues(
    teamKey: string,
    signal: AbortSignal,
  ): Promise<TrackerScanResult>;
}

export function createTrackerAdapter(
  type: MaintenanceTrackerType,
  deps: {
    readonly loadLinearApiKey: () => Promise<string | null>;
    readonly linearOAuthService?: LinearIssueFetcherLike;
    readonly runGh?: RunGhCommandFn;
    readonly fetchImpl?: FetchLike;
  },
): IssueTrackerAdapter {
  switch (type) {
    case 'github':
      return new GitHubGhTrackerAdapter({ runGh: deps.runGh });
    case 'linear':
      if (deps.linearOAuthService) {
        const svc = deps.linearOAuthService;
        return {
          type: 'linear',
          scanActiveWork: (ctx) => svc.fetchActiveTeamIssues(ctx.teamKey ?? '', ctx.signal),
        };
      }
      return new LinearGraphqlTrackerAdapter({
        loadApiKey: deps.loadLinearApiKey,
        fetchImpl: deps.fetchImpl,
      });
    case 'none':
      return new NoopTrackerAdapter();
  }
}
