import { homedir } from 'node:os';
import { z } from 'zod';
import { parseGitHubLink, type ParsedGitHubLink } from '../../shared/github-link';
import {
  formatFirstZodIssue,
  GitHubLinkDetailInputSchema,
  GitHubLinkResolveInputSchema,
  type GitHubChangedFileItem,
  type GitHubCheckRunItem,
  type GitHubCiStatus,
  type GitHubCiSummary,
  type GitHubCommentItem,
  type GitHubLabel,
  type GitHubLinkDetail,
  type GitHubLinkDetailResult,
  type GitHubLinkPreview,
  type GitHubLinkPreviewResult,
  type GitHubLinkState,
  type GitHubReviewItem,
} from '../../shared/types';
import { BoundedTtlCache } from '../utils/bounded-ttl-cache';
import { spawnCliWithStdinAndTimeout } from './cli-process';
import { buildEnrichedEnv, GH_CLI_AUTH_ENV_KEYS, resolveCliBinaryPath } from './env-utils';

const GITHUB_API_BASE = 'https://api.github.com';
const GITHUB_API_TIMEOUT_MS = 10_000;
const GH_TOKEN_CLI_TIMEOUT_MS = 4_000;
const TOKEN_POSITIVE_TTL_MS = 10 * 60 * 1000;
const TOKEN_NEGATIVE_TTL_MS = 2 * 60 * 1000;
const PREVIEW_CACHE_MAX_ENTRIES = 200;
const PREVIEW_CACHE_TTL_MS = 3 * 60 * 1000;
const DETAIL_CACHE_MAX_ENTRIES = 64;
const DETAIL_CACHE_TTL_MS = 60 * 1000;
const MAX_BODY_CHARS = 12_000;
const MAX_COMMENT_CHARS = 2_000;
const MAX_DETAIL_COMMENTS = 12;

const GITHUB_TOKEN_REDACT_RE = /\b(?:gh[opsu]_[A-Za-z0-9_]{12,}|github_pat_[A-Za-z0-9_]{16,})\b/g;

export function redactGitHubTokens(input: string): string {
  return input.replace(GITHUB_TOKEN_REDACT_RE, '[REDACTED_GH_TOKEN]');
}

export function isSafeGitHubAvatarUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) {
    return null;
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') {
      return null;
    }
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'avatars.githubusercontent.com' ||
      host.endsWith('.githubusercontent.com') ||
      host === 'github.com'
    ) {
      return parsed.toString();
    }
    return null;
  } catch {
    return null;
  }
}

export function isSafeGitHubExternalUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) {
    return null;
  }
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

const GhUserSchema = z
  .object({
    login: z.string().optional(),
    avatar_url: z.string().optional(),
  })
  .nullable()
  .optional();

const GhLabelSchema = z.object({
  name: z.string().optional(),
  color: z.string().optional(),
});

const GhPullResponseSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  body: z.string().nullable().optional(),
  state: z.string(),
  draft: z.boolean().optional(),
  merged: z.boolean().optional(),
  html_url: z.string().optional(),
  updated_at: z.string().optional(),
  user: GhUserSchema,
  head: z
    .object({
      ref: z.string().optional(),
      sha: z.string().optional(),
    })
    .optional(),
  base: z
    .object({
      ref: z.string().optional(),
    })
    .optional(),
  additions: z.number().int().nonnegative().optional(),
  deletions: z.number().int().nonnegative().optional(),
  changed_files: z.number().int().nonnegative().optional(),
  comments: z.number().int().nonnegative().optional(),
  review_comments: z.number().int().nonnegative().optional(),
  labels: z.array(GhLabelSchema).optional(),
});

const GhIssueResponseSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  body: z.string().nullable().optional(),
  state: z.string(),
  state_reason: z.string().nullable().optional(),
  html_url: z.string().optional(),
  updated_at: z.string().optional(),
  user: GhUserSchema,
  comments: z.number().int().nonnegative().optional(),
  labels: z.array(GhLabelSchema).optional(),
  pull_request: z.unknown().optional(),
});

const GhCommitFileSchema = z.object({
  filename: z.string(),
  status: z.string().optional(),
  additions: z.number().int().nonnegative().optional(),
  deletions: z.number().int().nonnegative().optional(),
});

const GhCommitResponseSchema = z.object({
  sha: z.string(),
  html_url: z.string().optional(),
  author: GhUserSchema,
  commit: z.object({
    message: z.string(),
    author: z
      .object({
        name: z.string().optional(),
        date: z.string().optional(),
      })
      .nullable()
      .optional(),
  }),
  stats: z
    .object({
      additions: z.number().int().nonnegative().optional(),
      deletions: z.number().int().nonnegative().optional(),
    })
    .optional(),
  files: z.array(GhCommitFileSchema).optional(),
});

const GhRepoResponseSchema = z.object({
  full_name: z.string(),
  description: z.string().nullable().optional(),
  html_url: z.string().optional(),
  private: z.boolean().optional(),
  language: z.string().nullable().optional(),
  stargazers_count: z.number().int().nonnegative().optional(),
  forks_count: z.number().int().nonnegative().optional(),
  open_issues_count: z.number().int().nonnegative().optional(),
  default_branch: z.string().optional(),
  updated_at: z.string().optional(),
  topics: z.array(z.string()).optional(),
  license: z
    .object({
      spdx_id: z.string().nullable().optional(),
      name: z.string().nullable().optional(),
    })
    .nullable()
    .optional(),
  owner: GhUserSchema,
});

const GhCheckRunsResponseSchema = z.object({
  check_runs: z
    .array(
      z.object({
        name: z.string(),
        status: z.string(),
        conclusion: z.string().nullable().optional(),
        details_url: z.string().nullable().optional(),
        html_url: z.string().nullable().optional(),
      }),
    )
    .optional(),
});

const GhReviewsResponseSchema = z.array(
  z.object({
    user: GhUserSchema,
    state: z.string(),
    submitted_at: z.string().optional(),
  }),
);

const GhCommentsResponseSchema = z.array(
  z.object({
    id: z.number().int().positive(),
    user: GhUserSchema,
    body: z.string().nullable().optional(),
    created_at: z.string(),
    html_url: z.string().optional(),
  }),
);

const GhPullFilesResponseSchema = z.array(GhCommitFileSchema);

const GhReadmeResponseSchema = z.object({
  content: z.string().optional(),
  encoding: z.string().optional(),
});

export interface GitHubFetchResponseLike {
  readonly ok: boolean;
  readonly status: number;
  readonly headers: { get(name: string): string | null };
  json(): Promise<unknown>;
  text(): Promise<string>;
}

export type GitHubFetchLike = (
  url: string,
  init: {
    readonly method: 'GET';
    readonly headers: Readonly<Record<string, string>>;
    readonly signal: AbortSignal;
  },
) => Promise<GitHubFetchResponseLike>;

export interface GitHubLinkServiceOptions {
  readonly fetchImpl?: GitHubFetchLike;
  readonly resolveAuthToken?: () => Promise<string | null>;
  readonly now?: () => number;
  readonly homeDir?: string;
}

type ApiFetchResult<T> =
  | { readonly ok: true; readonly data: T }
  | {
      readonly ok: false;
      readonly code: 'auth_required' | 'not_found' | 'rate_limited' | 'api_error';
      readonly message: string;
    };

function normalizeLabels(raw: readonly z.infer<typeof GhLabelSchema>[] | undefined): GitHubLabel[] {
  if (!raw || raw.length === 0) {
    return [];
  }
  const out: GitHubLabel[] = [];
  for (const item of raw) {
    const name = item.name?.trim();
    if (!name) continue;
    const color = item.color && /^[0-9a-f]{6}$/i.test(item.color) ? item.color : undefined;
    out.push(color ? { name, color } : { name });
    if (out.length >= 6) break;
  }
  return out;
}

function summarizeCheckRuns(
  rawRuns: readonly {
    readonly name: string;
    readonly status: string;
    readonly conclusion?: string | null;
    readonly details_url?: string | null;
    readonly html_url?: string | null;
  }[],
): { readonly summary: GitHubCiSummary | null; readonly checks: GitHubCheckRunItem[] } {
  if (rawRuns.length === 0) {
    return { summary: null, checks: [] };
  }

  // Deduplicate reruns by check name keeping the latest entry
  const latestByName = new Map<string, GitHubCheckRunItem>();
  for (const run of rawRuns) {
    latestByName.set(run.name, {
      name: run.name,
      status: run.status,
      conclusion: run.conclusion ?? null,
      detailsUrl: isSafeGitHubExternalUrl(run.html_url ?? run.details_url),
    });
  }

  const checks = Array.from(latestByName.values());
  let passed = 0;
  let failed = 0;
  let pending = 0;

  for (const check of checks) {
    if (check.status !== 'completed') {
      pending += 1;
    } else if (
      check.conclusion === 'failure' ||
      check.conclusion === 'timed_out' ||
      check.conclusion === 'action_required' ||
      check.conclusion === 'cancelled'
    ) {
      failed += 1;
    } else if (check.conclusion === 'success') {
      passed += 1;
    }
  }

  const status: GitHubCiStatus =
    failed > 0 ? 'failure' : pending > 0 ? 'pending' : passed > 0 ? 'success' : 'neutral';

  return {
    summary: {
      status,
      passed,
      failed,
      pending,
      total: checks.length,
    },
    checks: checks.slice(0, 20),
  };
}

function summarizeReviews(
  rawReviews: readonly z.infer<typeof GhReviewsResponseSchema>[number][],
): GitHubReviewItem[] {
  const latestByReviewer = new Map<string, GitHubReviewItem>();
  for (const review of rawReviews) {
    const login = review.user?.login?.trim();
    if (!login) continue;
    const state = review.state.toUpperCase();
    if (state === 'PENDING' || state === 'DISMISSED') continue;
    latestByReviewer.set(login.toLowerCase(), {
      authorLogin: login,
      authorAvatarUrl: isSafeGitHubAvatarUrl(review.user?.avatar_url),
      state,
      ...(review.submitted_at ? { submittedAt: review.submitted_at } : {}),
    });
  }
  return Array.from(latestByReviewer.values()).slice(0, 12);
}

function mapChangedFiles(
  rawFiles: readonly z.infer<typeof GhCommitFileSchema>[] | undefined,
): GitHubChangedFileItem[] {
  if (!rawFiles || rawFiles.length === 0) {
    return [];
  }
  return rawFiles.slice(0, 25).map((file) => ({
    filename: file.filename,
    status: file.status ?? 'modified',
    additions: file.additions ?? 0,
    deletions: file.deletions ?? 0,
  }));
}

function mapComments(
  rawComments: readonly z.infer<typeof GhCommentsResponseSchema>[number][],
): GitHubCommentItem[] {
  const tail = rawComments.slice(-MAX_DETAIL_COMMENTS);
  return tail.map((item) => {
    const rawBody = (item.body ?? '').trim();
    const body =
      rawBody.length > MAX_COMMENT_CHARS ? `${rawBody.slice(0, MAX_COMMENT_CHARS)}…` : rawBody;
    return {
      id: item.id,
      authorLogin: item.user?.login?.trim() || 'github',
      authorAvatarUrl: isSafeGitHubAvatarUrl(item.user?.avatar_url),
      body: body || '(空评论)',
      createdAt: item.created_at,
      ...(item.html_url ? { url: isSafeGitHubExternalUrl(item.html_url) ?? undefined } : {}),
    };
  });
}

function trimBodyText(raw: string | null | undefined): string {
  const cleaned = (raw ?? '').trim();
  if (cleaned.length <= MAX_BODY_CHARS) {
    return cleaned;
  }
  return `${cleaned.slice(0, MAX_BODY_CHARS)}\n\n…（内容过长，点击右上角在 GitHub 查看全文）`;
}

/**
 * Resolves GitHub PR / Issue / Commit / Repository link previews and quick-drawer details
 * using local `gh auth token` (or GH_TOKEN/GITHUB_TOKEN) for seamless private repo support,
 * falling back cleanly to public GitHub API when unauthenticated.
 */
export class GitHubLinkService {
  private readonly fetchImpl: GitHubFetchLike;
  private readonly customTokenResolver?: () => Promise<string | null>;
  private readonly now: () => number;
  private readonly homeDir: string;

  private cachedToken: { readonly value: string | null; readonly expiresAt: number } | null = null;
  private tokenInFlight: Promise<string | null> | null = null;

  private readonly previewCache = new BoundedTtlCache<GitHubLinkPreview>(
    PREVIEW_CACHE_MAX_ENTRIES,
    PREVIEW_CACHE_TTL_MS,
  );
  private readonly previewInFlight = new Map<string, Promise<GitHubLinkPreviewResult>>();

  private readonly detailCache = new BoundedTtlCache<GitHubLinkDetail>(
    DETAIL_CACHE_MAX_ENTRIES,
    DETAIL_CACHE_TTL_MS,
  );
  private readonly detailInFlight = new Map<string, Promise<GitHubLinkDetailResult>>();

  constructor(options: GitHubLinkServiceOptions = {}) {
    this.fetchImpl =
      options.fetchImpl ??
      (async (url, init) => {
        const res = await fetch(url, init);
        return {
          ok: res.ok,
          status: res.status,
          headers: res.headers,
          json: () => res.json(),
          text: () => res.text(),
        };
      });
    this.customTokenResolver = options.resolveAuthToken;
    this.now = options.now ?? (() => Date.now());
    this.homeDir = options.homeDir ?? homedir();
  }

  private async resolveToken(forceRefresh = false): Promise<string | null> {
    if (!forceRefresh && this.cachedToken && this.cachedToken.expiresAt > this.now()) {
      return this.cachedToken.value;
    }
    if (this.tokenInFlight) {
      return this.tokenInFlight;
    }

    const loader = (async (): Promise<string | null> => {
      if (this.customTokenResolver) {
        try {
          const token = (await this.customTokenResolver())?.trim() || null;
          this.cachedToken = {
            value: token,
            expiresAt: this.now() + (token ? TOKEN_POSITIVE_TTL_MS : TOKEN_NEGATIVE_TTL_MS),
          };
          return token;
        } catch {
          this.cachedToken = { value: null, expiresAt: this.now() + TOKEN_NEGATIVE_TTL_MS };
          return null;
        }
      }

      const envToken = (process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN ?? '').trim();
      if (envToken.length > 0) {
        this.cachedToken = { value: envToken, expiresAt: this.now() + TOKEN_POSITIVE_TTL_MS };
        return envToken;
      }

      const controller = new AbortController();
      try {
        const ghBin = resolveCliBinaryPath('gh', this.homeDir);
        const res = await spawnCliWithStdinAndTimeout({
          binPath: ghBin,
          args: ['auth', 'token'],
          cwd: this.homeDir,
          env: buildEnrichedEnv(this.homeDir, {
            stripSecrets: true,
            preserveKeys: GH_CLI_AUTH_ENV_KEYS,
          }),
          timeoutMs: GH_TOKEN_CLI_TIMEOUT_MS,
          signal: controller.signal,
          maxBufferBytes: 16 * 1024,
        });
        const token = res.stdout.trim();
        const valid = token.length > 0 ? token : null;
        this.cachedToken = {
          value: valid,
          expiresAt: this.now() + (valid ? TOKEN_POSITIVE_TTL_MS : TOKEN_NEGATIVE_TTL_MS),
        };
        return valid;
      } catch {
        this.cachedToken = { value: null, expiresAt: this.now() + TOKEN_NEGATIVE_TTL_MS };
        return null;
      }
    })().finally(() => {
      this.tokenInFlight = null;
    });

    this.tokenInFlight = loader;
    return loader;
  }

  private async requestGitHubJson<T>(
    apiPath: string,
    schema: z.ZodType<T>,
  ): Promise<ApiFetchResult<T>> {
    const attemptFetch = async (token: string | null): Promise<GitHubFetchResponseLike> => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), GITHUB_API_TIMEOUT_MS);
      const headers: Record<string, string> = {
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'Spacefold-Desk',
      };
      if (token) {
        headers.Authorization = `Bearer ${token}`;
      }
      try {
        return await this.fetchImpl(`${GITHUB_API_BASE}${apiPath}`, {
          method: 'GET',
          headers,
          signal: controller.signal,
        });
      } finally {
        clearTimeout(timer);
      }
    };

    try {
      let token = await this.resolveToken(false);
      let res = await attemptFetch(token);

      // If cached gh token expired (401), refresh once; if still 401, retry unauthenticated for public repos
      if (res.status === 401 && token !== null) {
        token = await this.resolveToken(true);
        res = await attemptFetch(token);
        if (res.status === 401 && token !== null) {
          res = await attemptFetch(null);
        }
      }

      if (res.status === 404) {
        return {
          ok: false,
          code: token ? 'not_found' : 'auth_required',
          message: token
            ? '未找到对应 GitHub 资源（可能已删除或当前账号无权限）'
            : '私有仓库或资源不存在，请先在本机执行 gh auth login',
        };
      }
      if (res.status === 401) {
        return {
          ok: false,
          code: 'auth_required',
          message: 'GitHub 认证已失效，请在本机重新执行 gh auth login',
        };
      }
      if (res.status === 403) {
        const remaining = res.headers.get('x-ratelimit-remaining');
        if (remaining === '0') {
          return {
            ok: false,
            code: 'rate_limited',
            message: 'GitHub API 触发速率限制，请稍后重试',
          };
        }
        return {
          ok: false,
          code: 'auth_required',
          message: '无权限访问该 GitHub 仓库或资源',
        };
      }
      if (!res.ok) {
        return {
          ok: false,
          code: 'api_error',
          message: `GitHub API 请求失败 (HTTP ${res.status})`,
        };
      }

      const rawJson: unknown = await res.json();
      const parsed = schema.safeParse(rawJson);
      if (!parsed.success) {
        return {
          ok: false,
          code: 'api_error',
          message: `GitHub 响应格式解析失败: ${formatFirstZodIssue(parsed.error)}`,
        };
      }
      return { ok: true, data: parsed.data };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        code: 'api_error',
        message: redactGitHubTokens(msg || 'GitHub API 网络请求失败'),
      };
    }
  }

  private async fetchPreviewUncached(parsed: ParsedGitHubLink): Promise<GitHubLinkPreviewResult> {
    const encodedOwner = encodeURIComponent(parsed.owner);
    const encodedRepo = encodeURIComponent(parsed.repo);
    const fullRepo = `${parsed.owner}/${parsed.repo}`;

    if (parsed.kind === 'pull' && parsed.number !== undefined) {
      const prRes = await this.requestGitHubJson(
        `/repos/${encodedOwner}/${encodedRepo}/pulls/${parsed.number}`,
        GhPullResponseSchema,
      );
      if (!prRes.ok) {
        return prRes;
      }
      const pr = prRes.data;
      const headSha = pr.head?.sha;
      let ci: GitHubCiSummary | null = null;
      if (headSha) {
        const checksRes = await this.requestGitHubJson(
          `/repos/${encodedOwner}/${encodedRepo}/commits/${encodeURIComponent(headSha)}/check-runs?per_page=30`,
          GhCheckRunsResponseSchema,
        );
        if (checksRes.ok) {
          ci = summarizeCheckRuns(checksRes.data.check_runs ?? []).summary;
        }
      }

      const state: GitHubLinkState = pr.draft
        ? 'draft'
        : pr.merged
          ? 'merged'
          : pr.state === 'closed'
            ? 'closed'
            : 'open';

      return {
        ok: true,
        preview: {
          url: isSafeGitHubExternalUrl(pr.html_url) ?? parsed.url,
          kind: 'pull',
          owner: parsed.owner,
          repo: parsed.repo,
          fullRepo,
          number: pr.number,
          title: pr.title,
          state,
          authorLogin: pr.user?.login,
          authorAvatarUrl: isSafeGitHubAvatarUrl(pr.user?.avatar_url),
          updatedAt: pr.updated_at,
          headRef: pr.head?.ref,
          baseRef: pr.base?.ref,
          additions: pr.additions,
          deletions: pr.deletions,
          changedFiles: pr.changed_files,
          commentsCount: (pr.comments ?? 0) + (pr.review_comments ?? 0),
          labels: normalizeLabels(pr.labels),
          ci,
        },
      };
    }

    if (parsed.kind === 'issue' && parsed.number !== undefined) {
      const issueRes = await this.requestGitHubJson(
        `/repos/${encodedOwner}/${encodedRepo}/issues/${parsed.number}`,
        GhIssueResponseSchema,
      );
      if (!issueRes.ok) {
        return issueRes;
      }
      const issue = issueRes.data;
      const state: GitHubLinkState =
        issue.state === 'open'
          ? 'open'
          : issue.state_reason === 'not_planned'
            ? 'closed_not_planned'
            : 'closed';

      return {
        ok: true,
        preview: {
          url: isSafeGitHubExternalUrl(issue.html_url) ?? parsed.url,
          kind: 'issue',
          owner: parsed.owner,
          repo: parsed.repo,
          fullRepo,
          number: issue.number,
          title: issue.title,
          state,
          authorLogin: issue.user?.login,
          authorAvatarUrl: isSafeGitHubAvatarUrl(issue.user?.avatar_url),
          updatedAt: issue.updated_at,
          commentsCount: issue.comments ?? 0,
          labels: normalizeLabels(issue.labels),
        },
      };
    }

    if (parsed.kind === 'commit' && parsed.sha) {
      const commitRes = await this.requestGitHubJson(
        `/repos/${encodedOwner}/${encodedRepo}/commits/${encodeURIComponent(parsed.sha)}`,
        GhCommitResponseSchema,
      );
      if (!commitRes.ok) {
        return commitRes;
      }
      const c = commitRes.data;
      const subject = c.commit.message.split(/\r?\n/)[0]?.trim() || c.sha.slice(0, 7);
      return {
        ok: true,
        preview: {
          url: isSafeGitHubExternalUrl(c.html_url) ?? parsed.url,
          kind: 'commit',
          owner: parsed.owner,
          repo: parsed.repo,
          fullRepo,
          sha: c.sha.slice(0, 7),
          title: subject,
          authorLogin: c.author?.login ?? c.commit.author?.name,
          authorAvatarUrl: isSafeGitHubAvatarUrl(c.author?.avatar_url),
          updatedAt: c.commit.author?.date,
          additions: c.stats?.additions,
          deletions: c.stats?.deletions,
          changedFiles: c.files?.length,
        },
      };
    }

    // Repo homepage
    const repoRes = await this.requestGitHubJson(
      `/repos/${encodedOwner}/${encodedRepo}`,
      GhRepoResponseSchema,
    );
    if (!repoRes.ok) {
      return repoRes;
    }
    const r = repoRes.data;
    return {
      ok: true,
      preview: {
        url: isSafeGitHubExternalUrl(r.html_url) ?? parsed.url,
        kind: 'repo',
        owner: parsed.owner,
        repo: parsed.repo,
        fullRepo: r.full_name,
        title: r.full_name,
        subtitle: r.description?.trim() || undefined,
        authorLogin: r.owner?.login,
        authorAvatarUrl: isSafeGitHubAvatarUrl(r.owner?.avatar_url),
        updatedAt: r.updated_at,
        language: r.language ?? null,
        stars: r.stargazers_count ?? 0,
        forks: r.forks_count ?? 0,
        isPrivate: r.private ?? false,
      },
    };
  }

  private async fetchDetailUncached(parsed: ParsedGitHubLink): Promise<GitHubLinkDetailResult> {
    const encodedOwner = encodeURIComponent(parsed.owner);
    const encodedRepo = encodeURIComponent(parsed.repo);
    const fullRepo = `${parsed.owner}/${parsed.repo}`;

    if (parsed.kind === 'pull' && parsed.number !== undefined) {
      const prRes = await this.requestGitHubJson(
        `/repos/${encodedOwner}/${encodedRepo}/pulls/${parsed.number}`,
        GhPullResponseSchema,
      );
      if (!prRes.ok) {
        return prRes;
      }
      const pr = prRes.data;
      const headSha = pr.head?.sha;

      const [checksRes, reviewsRes, commentsRes, filesRes] = await Promise.all([
        headSha
          ? this.requestGitHubJson(
              `/repos/${encodedOwner}/${encodedRepo}/commits/${encodeURIComponent(headSha)}/check-runs?per_page=30`,
              GhCheckRunsResponseSchema,
            )
          : Promise.resolve<ApiFetchResult<z.infer<typeof GhCheckRunsResponseSchema>>>({
              ok: true,
              data: { check_runs: [] },
            }),
        this.requestGitHubJson(
          `/repos/${encodedOwner}/${encodedRepo}/pulls/${parsed.number}/reviews?per_page=20`,
          GhReviewsResponseSchema,
        ),
        this.requestGitHubJson(
          `/repos/${encodedOwner}/${encodedRepo}/issues/${parsed.number}/comments?per_page=20`,
          GhCommentsResponseSchema,
        ),
        this.requestGitHubJson(
          `/repos/${encodedOwner}/${encodedRepo}/pulls/${parsed.number}/files?per_page=25`,
          GhPullFilesResponseSchema,
        ),
      ]);

      const checkStats = checksRes.ok
        ? summarizeCheckRuns(checksRes.data.check_runs ?? [])
        : { summary: null, checks: [] };

      const state: GitHubLinkState = pr.draft
        ? 'draft'
        : pr.merged
          ? 'merged'
          : pr.state === 'closed'
            ? 'closed'
            : 'open';

      const preview: GitHubLinkPreview = {
        url: isSafeGitHubExternalUrl(pr.html_url) ?? parsed.url,
        kind: 'pull',
        owner: parsed.owner,
        repo: parsed.repo,
        fullRepo,
        number: pr.number,
        title: pr.title,
        state,
        authorLogin: pr.user?.login,
        authorAvatarUrl: isSafeGitHubAvatarUrl(pr.user?.avatar_url),
        updatedAt: pr.updated_at,
        headRef: pr.head?.ref,
        baseRef: pr.base?.ref,
        additions: pr.additions,
        deletions: pr.deletions,
        changedFiles: pr.changed_files,
        commentsCount: (pr.comments ?? 0) + (pr.review_comments ?? 0),
        labels: normalizeLabels(pr.labels),
        ci: checkStats.summary,
      };
      this.previewCache.set(parsed.key, preview, this.now());

      return {
        ok: true,
        detail: {
          preview,
          body: trimBodyText(pr.body),
          checks: checkStats.checks,
          reviews: reviewsRes.ok ? summarizeReviews(reviewsRes.data) : [],
          files: filesRes.ok ? mapChangedFiles(filesRes.data) : [],
          comments: commentsRes.ok ? mapComments(commentsRes.data) : [],
        },
      };
    }

    if (parsed.kind === 'issue' && parsed.number !== undefined) {
      const [issueRes, commentsRes] = await Promise.all([
        this.requestGitHubJson(
          `/repos/${encodedOwner}/${encodedRepo}/issues/${parsed.number}`,
          GhIssueResponseSchema,
        ),
        this.requestGitHubJson(
          `/repos/${encodedOwner}/${encodedRepo}/issues/${parsed.number}/comments?per_page=20`,
          GhCommentsResponseSchema,
        ),
      ]);
      if (!issueRes.ok) {
        return issueRes;
      }
      const issue = issueRes.data;
      const state: GitHubLinkState =
        issue.state === 'open'
          ? 'open'
          : issue.state_reason === 'not_planned'
            ? 'closed_not_planned'
            : 'closed';
      const preview: GitHubLinkPreview = {
        url: isSafeGitHubExternalUrl(issue.html_url) ?? parsed.url,
        kind: 'issue',
        owner: parsed.owner,
        repo: parsed.repo,
        fullRepo,
        number: issue.number,
        title: issue.title,
        state,
        authorLogin: issue.user?.login,
        authorAvatarUrl: isSafeGitHubAvatarUrl(issue.user?.avatar_url),
        updatedAt: issue.updated_at,
        commentsCount: issue.comments ?? 0,
        labels: normalizeLabels(issue.labels),
      };
      this.previewCache.set(parsed.key, preview, this.now());

      return {
        ok: true,
        detail: {
          preview,
          body: trimBodyText(issue.body),
          comments: commentsRes.ok ? mapComments(commentsRes.data) : [],
        },
      };
    }

    if (parsed.kind === 'commit' && parsed.sha) {
      const commitRes = await this.requestGitHubJson(
        `/repos/${encodedOwner}/${encodedRepo}/commits/${encodeURIComponent(parsed.sha)}`,
        GhCommitResponseSchema,
      );
      if (!commitRes.ok) {
        return commitRes;
      }
      const c = commitRes.data;
      const lines = c.commit.message.split(/\r?\n/);
      const subject = lines[0]?.trim() || c.sha.slice(0, 7);
      const restBody = lines.slice(1).join('\n').trim();
      const preview: GitHubLinkPreview = {
        url: isSafeGitHubExternalUrl(c.html_url) ?? parsed.url,
        kind: 'commit',
        owner: parsed.owner,
        repo: parsed.repo,
        fullRepo,
        sha: c.sha.slice(0, 7),
        title: subject,
        authorLogin: c.author?.login ?? c.commit.author?.name,
        authorAvatarUrl: isSafeGitHubAvatarUrl(c.author?.avatar_url),
        updatedAt: c.commit.author?.date,
        additions: c.stats?.additions,
        deletions: c.stats?.deletions,
        changedFiles: c.files?.length,
      };
      this.previewCache.set(parsed.key, preview, this.now());

      return {
        ok: true,
        detail: {
          preview,
          body: trimBodyText(restBody),
          files: mapChangedFiles(c.files),
        },
      };
    }

    const [repoRes, readmeRes] = await Promise.all([
      this.requestGitHubJson(`/repos/${encodedOwner}/${encodedRepo}`, GhRepoResponseSchema),
      this.requestGitHubJson(
        `/repos/${encodedOwner}/${encodedRepo}/readme`,
        GhReadmeResponseSchema,
      ),
    ]);
    if (!repoRes.ok) {
      return repoRes;
    }
    const r = repoRes.data;
    let readmeBody = '';
    if (readmeRes.ok && readmeRes.data.content && readmeRes.data.encoding === 'base64') {
      try {
        readmeBody = Buffer.from(readmeRes.data.content.replace(/\s+/g, ''), 'base64').toString(
          'utf8',
        );
      } catch {
        readmeBody = '';
      }
    }
    const preview: GitHubLinkPreview = {
      url: isSafeGitHubExternalUrl(r.html_url) ?? parsed.url,
      kind: 'repo',
      owner: parsed.owner,
      repo: parsed.repo,
      fullRepo: r.full_name,
      title: r.full_name,
      subtitle: r.description?.trim() || undefined,
      authorLogin: r.owner?.login,
      authorAvatarUrl: isSafeGitHubAvatarUrl(r.owner?.avatar_url),
      updatedAt: r.updated_at,
      language: r.language ?? null,
      stars: r.stargazers_count ?? 0,
      forks: r.forks_count ?? 0,
      isPrivate: r.private ?? false,
    };
    this.previewCache.set(parsed.key, preview, this.now());

    const licenseRaw = r.license?.spdx_id ?? r.license?.name ?? null;
    return {
      ok: true,
      detail: {
        preview,
        body: trimBodyText(readmeBody || r.description),
        topics: (r.topics ?? []).slice(0, 10),
        defaultBranch: r.default_branch,
        licenseName: licenseRaw && licenseRaw !== 'NOASSERTION' ? licenseRaw : null,
        openIssuesCount: r.open_issues_count ?? 0,
      },
    };
  }

  async resolvePreview(rawInput: unknown): Promise<GitHubLinkPreviewResult> {
    const parsedInput = GitHubLinkResolveInputSchema.safeParse(rawInput);
    if (!parsedInput.success) {
      return {
        ok: false,
        code: 'invalid_url',
        message: formatFirstZodIssue(parsedInput.error),
      };
    }

    const parsedLink = parseGitHubLink(parsedInput.data.url);
    if (!parsedLink) {
      return {
        ok: false,
        code: 'invalid_url',
        message: '不支持的 GitHub 链接格式',
      };
    }

    const cached = this.previewCache.get(parsedLink.key, this.now());
    if (cached) {
      return { ok: true, preview: cached };
    }

    let pending = this.previewInFlight.get(parsedLink.key);
    if (!pending) {
      pending = this.fetchPreviewUncached(parsedLink)
        .then((res) => {
          if (res.ok) {
            this.previewCache.set(parsedLink.key, res.preview, this.now());
          }
          return res;
        })
        .finally(() => {
          this.previewInFlight.delete(parsedLink.key);
        });
      this.previewInFlight.set(parsedLink.key, pending);
    }

    return pending;
  }

  async getDetail(rawInput: unknown): Promise<GitHubLinkDetailResult> {
    const parsedInput = GitHubLinkDetailInputSchema.safeParse(rawInput);
    if (!parsedInput.success) {
      return {
        ok: false,
        code: 'invalid_url',
        message: formatFirstZodIssue(parsedInput.error),
      };
    }

    const parsedLink = parseGitHubLink(parsedInput.data.url);
    if (!parsedLink) {
      return {
        ok: false,
        code: 'invalid_url',
        message: '不支持的 GitHub 链接格式',
      };
    }

    const forceRefresh = parsedInput.data.forceRefresh === true;
    if (!forceRefresh) {
      const cached = this.detailCache.get(parsedLink.key, this.now());
      if (cached) {
        return { ok: true, detail: cached };
      }
    }

    let pending = this.detailInFlight.get(parsedLink.key);
    if (!pending) {
      pending = this.fetchDetailUncached(parsedLink)
        .then((res) => {
          if (res.ok) {
            this.detailCache.set(parsedLink.key, res.detail, this.now());
          }
          return res;
        })
        .finally(() => {
          this.detailInFlight.delete(parsedLink.key);
        });
      this.detailInFlight.set(parsedLink.key, pending);
    }

    return pending;
  }
}
