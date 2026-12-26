import { describe, expect, it, vi } from 'vitest';
import {
  GitHubLinkService,
  isSafeGitHubAvatarUrl,
  redactGitHubTokens,
  type GitHubFetchLike,
  type GitHubFetchResponseLike,
} from './github-link-service';

function makeJsonResponse(
  body: unknown,
  options: { status?: number; headers?: Record<string, string> } = {},
): GitHubFetchResponseLike {
  const status = options.status ?? 200;
  const map = new Map<string, string>();
  for (const [k, v] of Object.entries(options.headers ?? {})) {
    map.set(k.toLowerCase(), v);
  }
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (name: string) => map.get(name.toLowerCase()) ?? null,
    },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

describe('GitHubLinkService', () => {
  it('redacts GitHub tokens and enforces avatar URL allowlist', () => {
    expect(redactGitHubTokens('failed with gho_1234567890abcdef123456')).toBe(
      'failed with [REDACTED_GH_TOKEN]',
    );
    expect(redactGitHubTokens('pat github_pat_11ABCDEF1234567890_xyz')).toBe(
      'pat [REDACTED_GH_TOKEN]',
    );

    expect(isSafeGitHubAvatarUrl('https://avatars.githubusercontent.com/u/12345?v=4')).toBe(
      'https://avatars.githubusercontent.com/u/12345?v=4',
    );
    expect(isSafeGitHubAvatarUrl('http://avatars.githubusercontent.com/u/12345')).toBeNull();
    expect(isSafeGitHubAvatarUrl('https://evil.example.com/avatar.png')).toBeNull();
  });

  it('resolves PR preview with CI summary, singleflight dedup, and TTL cache', async () => {
    let releasePr!: () => void;
    const prGate = new Promise<void>((resolve) => {
      releasePr = resolve;
    });
    const fetchMock = vi.fn<GitHubFetchLike>(async (rawUrl) => {
      if (rawUrl.endsWith('/repos/acme/demo-app/pulls/42')) {
        await prGate;
        return makeJsonResponse({
          number: 42,
          title: 'fix(auth): handle concurrent refresh',
          state: 'closed',
          merged: true,
          draft: false,
          html_url: 'https://github.com/acme/demo-app/pull/42',
          updated_at: '2026-12-26T05:00:00Z',
          user: {
            login: 'alice',
            avatar_url: 'https://avatars.githubusercontent.com/u/1?v=4',
          },
          head: { ref: 'fix/auth-refresh', sha: 'deadbeef1234' },
          base: { ref: 'main' },
          additions: 64,
          deletions: 18,
          changed_files: 4,
          comments: 2,
          review_comments: 3,
          labels: [{ name: 'bug', color: 'd73a4a' }],
        });
      }
      if (rawUrl.includes('/commits/deadbeef1234/check-runs')) {
        return makeJsonResponse({
          check_runs: [
            { name: 'CI / test', status: 'completed', conclusion: 'success' },
            { name: 'CI / lint', status: 'completed', conclusion: 'success' },
          ],
        });
      }
      return makeJsonResponse({}, { status: 404 });
    });

    const service = new GitHubLinkService({
      fetchImpl: fetchMock,
      resolveAuthToken: async () => 'gho_synthetic_token_value_12345',
    });

    const p1 = service.resolvePreview({ url: 'https://github.com/acme/demo-app/pull/42' });
    const p2 = service.resolvePreview({ url: 'https://github.com/acme/demo-app/pull/42/files' });
    releasePr!();
    const [r1, r2] = await Promise.all([p1, p2]);

    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    if (r1.ok) {
      expect(r1.preview.state).toBe('merged');
      expect(r1.preview.fullRepo).toBe('acme/demo-app');
      expect(r1.preview.commentsCount).toBe(5);
      expect(r1.preview.ci).toEqual({
        status: 'success',
        passed: 2,
        failed: 0,
        pending: 0,
        total: 2,
      });
    }

    // Subsequent call served from TTL cache (only 2 upstream fetches total: PR + check-runs)
    const r3 = await service.resolvePreview({ url: 'https://github.com/acme/demo-app/pull/42' });
    expect(r3.ok).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('loads PR detail with checks, latest reviews per reviewer, changed files, and comments', async () => {
    const fetchMock = vi.fn<GitHubFetchLike>(async (rawUrl) => {
      if (rawUrl.endsWith('/pulls/42')) {
        return makeJsonResponse({
          number: 42,
          title: 'feat(im): add GitHub cards',
          body: '## Summary\nAdds GitHub cards.',
          state: 'open',
          merged: false,
          draft: false,
          head: { ref: 'feat/gh-cards', sha: 'abc1234' },
          base: { ref: 'main' },
          additions: 120,
          deletions: 10,
          changed_files: 2,
          user: { login: 'alice' },
        });
      }
      if (rawUrl.includes('/check-runs')) {
        return makeJsonResponse({
          check_runs: [
            { name: 'unit', status: 'completed', conclusion: 'failure' },
            { name: 'unit', status: 'completed', conclusion: 'success' },
          ],
        });
      }
      if (rawUrl.includes('/reviews')) {
        return makeJsonResponse([
          { user: { login: 'bob' }, state: 'CHANGES_REQUESTED', submitted_at: '2026-12-26T04:00:00Z' },
          { user: { login: 'bob' }, state: 'APPROVED', submitted_at: '2026-12-26T05:00:00Z' },
        ]);
      }
      if (rawUrl.includes('/issues/42/comments')) {
        return makeJsonResponse([
          { id: 1, user: { login: 'bob' }, body: 'Looks solid!', created_at: '2026-12-26T05:05:00Z' },
        ]);
      }
      if (rawUrl.includes('/pulls/42/files')) {
        return makeJsonResponse([
          { filename: 'src/shared/github-link.ts', status: 'added', additions: 120, deletions: 0 },
        ]);
      }
      return makeJsonResponse({}, { status: 404 });
    });

    const service = new GitHubLinkService({
      fetchImpl: fetchMock,
      resolveAuthToken: async () => null,
    });

    const res = await service.getDetail({ url: 'https://github.com/acme/demo-app/pull/42' });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.detail.body).toContain('Adds GitHub cards.');
      // Deduplicated rerun keeps latest success
      expect(res.detail.checks).toHaveLength(1);
      expect(res.detail.checks?.[0]?.conclusion).toBe('success');
      // Deduplicated reviewer keeps latest APPROVED
      expect(res.detail.reviews).toHaveLength(1);
      expect(res.detail.reviews?.[0]?.state).toBe('APPROVED');
      expect(res.detail.files?.[0]?.filename).toBe('src/shared/github-link.ts');
      expect(res.detail.comments?.[0]?.body).toBe('Looks solid!');
    }
  });

  it('refreshes expired token on 401 and falls back cleanly to public API', async () => {
    let tokenCalls = 0;
    const fetchMock = vi.fn<GitHubFetchLike>(async (_url, init) => {
      if (init.headers.Authorization) {
        return makeJsonResponse({ message: 'Bad credentials' }, { status: 401 });
      }
      return makeJsonResponse({
        full_name: 'acme/public-lib',
        description: 'Open source library',
        private: false,
        language: 'TypeScript',
        stargazers_count: 1500,
        forks_count: 120,
      });
    });

    const service = new GitHubLinkService({
      fetchImpl: fetchMock,
      resolveAuthToken: async () => {
        tokenCalls += 1;
        return 'gho_expired_token_1234567890';
      },
    });

    const res = await service.resolvePreview({ url: 'https://github.com/acme/public-lib' });
    expect(res.ok).toBe(true);
    expect(tokenCalls).toBe(2);
    if (res.ok) {
      expect(res.preview.kind).toBe('repo');
      expect(res.preview.stars).toBe(1500);
    }
  });
});
