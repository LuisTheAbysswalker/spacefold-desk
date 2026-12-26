/**
 * Pure, zero-dependency GitHub URL parser, extractor, and redundant-wrapper stripper.
 * Shared across Electron main process, preload, and renderer views (Agent IM + Slack Inbox).
 *
 * Strictly accepts HTTPS `https://github.com/<owner>/<repo>[/pull/<N>|/issues/<N>|/commit/<sha>]`
 * links and fails closed on non-GitHub hosts, insecure schemes, or non-entity routes.
 */

export type GitHubLinkKind = 'pull' | 'issue' | 'commit' | 'repo';

export interface ParsedGitHubLink {
  readonly url: string;
  readonly kind: GitHubLinkKind;
  readonly owner: string;
  readonly repo: string;
  readonly number?: number;
  readonly sha?: string;
  readonly key: string;
}

const GITHUB_HOSTS = new Set(['github.com', 'www.github.com']);

const RESERVED_TOP_LEVEL_OWNERS = new Set([
  'about',
  'account',
  'apps',
  'collections',
  'contact',
  'customer-stories',
  'enterprise',
  'events',
  'explore',
  'features',
  'gist',
  'issues',
  'join',
  'login',
  'logout',
  'marketplace',
  'new',
  'notifications',
  'organizations',
  'orgs',
  'pricing',
  'pulls',
  'readme',
  'search',
  'security',
  'sessions',
  'settings',
  'signup',
  'site',
  'sponsors',
  'stars',
  'team',
  'topics',
  'trending',
  'users',
  'watching',
]);

const OWNER_RE = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i;
const REPO_RE = /^[a-z0-9._-]{1,100}$/i;
const POSITIVE_INT_RE = /^[1-9]\d{0,7}$/;
const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/i;

const GITHUB_URL_SCAN_RE =
  /https:\/\/(?:www\.)?github\.com\/[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9._-]{1,100}(?:\/[^\s<>()[\]|"'`）】，。；]*)?/gi;

const CODE_SEGMENT_RE = /(```[\s\S]*?```|`[^`\n]+`)/g;

const GENERIC_GITHUB_LINK_LABELS =
  '(?:查看\\s*PR|查看\\s*Issue|查看\\s*Commit|查看仓库|查看链接|PR\\s*链接|Issue\\s*链接|GitHub\\s*链接|打开\\s*GitHub|View\\s+PR|View\\s+Issue|View\\s+on\\s+GitHub|Open\\s+in\\s+GitHub)';

function cleanRawGitHubUrlCandidate(raw: string): string {
  let cleaned = raw.trim().replace(/&amp;/gi, '&');
  while (cleaned.length > 0 && /[.,;:!?'"）】，。；、>)\]]$/.test(cleaned)) {
    const last = cleaned[cleaned.length - 1];
    if (last === ')' && (cleaned.match(/\(/g)?.length ?? 0) >= (cleaned.match(/\)/g)?.length ?? 0)) {
      break;
    }
    cleaned = cleaned.slice(0, -1);
  }
  return cleaned;
}

/**
 * Strictly parses a GitHub PR, Issue, Commit, or Repository URL.
 * Returns `null` for non-GitHub hosts, non-HTTPS URLs, or unsupported paths (fail-closed).
 */
export function parseGitHubLink(rawUrl: string): ParsedGitHubLink | null {
  const cleaned = cleanRawGitHubUrlCandidate(rawUrl);
  if (cleaned.length === 0 || cleaned.length > 1024) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:' || !GITHUB_HOSTS.has(parsed.hostname.toLowerCase())) {
    return null;
  }

  const segments = parsed.pathname.split('/').filter((seg) => seg.length > 0);
  if (segments.length < 2) {
    return null;
  }

  const owner = segments[0];
  const rawRepo = segments[1];
  if (!owner || !rawRepo) {
    return null;
  }
  if (RESERVED_TOP_LEVEL_OWNERS.has(owner.toLowerCase()) || !OWNER_RE.test(owner)) {
    return null;
  }

  const repo = rawRepo.endsWith('.git') ? rawRepo.slice(0, -4) : rawRepo;
  if (!repo || !REPO_RE.test(repo) || repo === '.' || repo === '..') {
    return null;
  }

  const ownerLower = owner.toLowerCase();
  const repoLower = repo.toLowerCase();

  // Repository homepage: /<owner>/<repo>
  if (segments.length === 2) {
    return {
      url: `https://github.com/${owner}/${repo}`,
      kind: 'repo',
      owner,
      repo,
      key: `repo:${ownerLower}/${repoLower}`,
    };
  }

  const section = segments[2]?.toLowerCase();
  const identifier = segments[3];

  // Pull request: /<owner>/<repo>/pull/<number>[/files|/commits|/checks]
  if (section === 'pull' && identifier && POSITIVE_INT_RE.test(identifier)) {
    const subSection = segments[4]?.toLowerCase();
    const subIdentifier = segments[5];
    if (
      segments.length === 4 ||
      (segments.length === 5 &&
        (subSection === 'files' || subSection === 'commits' || subSection === 'checks')) ||
      (segments.length === 6 &&
        subSection === 'commits' &&
        Boolean(subIdentifier && COMMIT_SHA_RE.test(subIdentifier)))
    ) {
      const prNumber = Number.parseInt(identifier, 10);
      return {
        url: `https://github.com/${owner}/${repo}/pull/${prNumber}`,
        kind: 'pull',
        owner,
        repo,
        number: prNumber,
        key: `pull:${ownerLower}/${repoLower}#${prNumber}`,
      };
    }
    return null;
  }

  // Issue: /<owner>/<repo>/issues/<number>
  if (section === 'issues' && identifier && POSITIVE_INT_RE.test(identifier) && segments.length === 4) {
    const issueNumber = Number.parseInt(identifier, 10);
    return {
      url: `https://github.com/${owner}/${repo}/issues/${issueNumber}`,
      kind: 'issue',
      owner,
      repo,
      number: issueNumber,
      key: `issue:${ownerLower}/${repoLower}#${issueNumber}`,
    };
  }

  // Commit: /<owner>/<repo>/commit/<sha>
  if (section === 'commit' && identifier && COMMIT_SHA_RE.test(identifier) && segments.length === 4) {
    const sha = identifier.toLowerCase();
    return {
      url: `https://github.com/${owner}/${repo}/commit/${sha}`,
      kind: 'commit',
      owner,
      repo,
      sha,
      key: `commit:${ownerLower}/${repoLower}@${sha}`,
    };
  }

  return null;
}

export interface ExtractGitHubLinksOptions {
  readonly maxCount?: number;
}

/**
 * Extracts unique GitHub PR/Issue/Commit/Repo links from Markdown or Slack mrkdwn text,
 * ignoring fenced code blocks and inline code spans.
 */
export function extractGitHubLinksFromText(
  text: string,
  options: ExtractGitHubLinksOptions = {},
): ParsedGitHubLink[] {
  if (!text || !text.includes('github.com/')) {
    return [];
  }

  const maxCount = Math.max(1, Math.min(10, options.maxCount ?? 3));
  const results: ParsedGitHubLink[] = [];
  const seenKeys = new Set<string>();
  const segments = text.split(CODE_SEGMENT_RE);

  for (let i = 0; i < segments.length; i += 1) {
    if (i % 2 === 1) {
      continue;
    }
    const segment = segments[i];
    if (!segment || !segment.includes('github.com/')) {
      continue;
    }

    GITHUB_URL_SCAN_RE.lastIndex = 0;
    let match: RegExpExecArray | null = GITHUB_URL_SCAN_RE.exec(segment);
    while (match !== null) {
      const parsed = parseGitHubLink(match[0]);
      if (parsed && !seenKeys.has(parsed.key)) {
        seenKeys.add(parsed.key);
        results.push(parsed);
        if (results.length >= maxCount) {
          return results;
        }
      }
      match = GITHUB_URL_SCAN_RE.exec(segment);
    }
  }

  return results;
}

function matchesTargetKey(rawUrl: string, targetKeys: ReadonlySet<string>): boolean {
  const parsed = parseGitHubLink(rawUrl);
  return parsed !== null && targetKeys.has(parsed.key);
}

const STANDALONE_GITHUB_LINE_RE = new RegExp(
  `^\\s*(?:[-*•]\\s*)?(?:(?:PR|Issue|Commit|链接|仓库|GitHub|PR\\s*链接|Issue\\s*链接|GitHub\\s*链接)\\s*[:：]\\s*)?(?:\\[${GENERIC_GITHUB_LINK_LABELS}\\]\\((https:\\/\\/(?:www\\.)?github\\.com\\/[^)\\s]+)\\)|<(https:\\/\\/(?:www\\.)?github\\.com\\/[^|>\\s]+)(?:\\|(?:${GENERIC_GITHUB_LINK_LABELS}|\\u200b|\\s*))?>|(https:\\/\\/(?:www\\.)?github\\.com\\/\\S+))\\s*$`,
  'i',
);
const MARKDOWN_GENERIC_GITHUB_LINK_RE = new RegExp(
  `(?:\\s*[·•|｜—–-]\\s*|\\s+)\\[${GENERIC_GITHUB_LINK_LABELS}\\]\\((https:\\/\\/(?:www\\.)?github\\.com\\/[^)\\s]+)\\)`,
  'gi',
);
const PAREN_WRAPPED_GITHUB_LINK_RE =
  /(?<!\])\s*[（(]\s*(?:<(https:\/\/(?:www\.)?github\.com\/[^|>\s]+)(?:\|[^>]*)?>|(https:\/\/(?:www\.)?github\.com\/[^)\s）]+))\s*[）)]/gi;
const SLACK_MRKDWN_GITHUB_GENERIC_RE = new RegExp(
  `<(https:\\/\\/(?:www\\.)?github\\.com\\/[^|>\\s]+)(?:\\|([^>]*))?>`,
  'gi',
);
const GENERIC_GITHUB_LABEL_ONLY_RE = new RegExp(`^\\s*${GENERIC_GITHUB_LINK_LABELS}\\s*$`, 'i');

function stripSegmentRedundantGitHubMarkup(
  segment: string,
  targetKeys: ReadonlySet<string>,
): string {
  const keptLines: string[] = [];
  for (const line of segment.split('\n')) {
    const standalone = STANDALONE_GITHUB_LINE_RE.exec(line);
    if (standalone) {
      const candidate = standalone[1] ?? standalone[2] ?? standalone[3] ?? '';
      if (candidate && matchesTargetKey(candidate, targetKeys)) {
        continue;
      }
    }

    let nextLine = line;

    // Strip trailing generic Markdown link before parenthesized raw URLs
    nextLine = nextLine.replace(MARKDOWN_GENERIC_GITHUB_LINK_RE, (full, url?: string) => {
      return url && matchesTargetKey(url, targetKeys) ? '' : full;
    });

    // Strip inline parenthesized raw GitHub URLs (`（https://github.com/...）`), keeping `[label](url)` intact
    nextLine = nextLine.replace(
      PAREN_WRAPPED_GITHUB_LINK_RE,
      (full, mrkdwnUrl?: string, bareUrl?: string) => {
        const candidate = mrkdwnUrl ?? bareUrl ?? '';
        return candidate && matchesTargetKey(candidate, targetKeys) ? '' : full;
      },
    );

    // Strip invisible or generic Slack mrkdwn links `<url|\u200b>` / `<url|查看 PR>`
    nextLine = nextLine.replace(
      SLACK_MRKDWN_GITHUB_GENERIC_RE,
      (full, url?: string, label?: string) => {
        if (!url || !matchesTargetKey(url, targetKeys)) {
          return full;
        }
        const trimmedLabel = (label ?? '').replace(/\u200b/g, '').trim();
        if (label !== undefined && (trimmedLabel.length === 0 || GENERIC_GITHUB_LABEL_ONLY_RE.test(trimmedLabel))) {
          return '';
        }
        return full;
      },
    );

    nextLine = nextLine.replace(/\s*[·•|｜]\s*$/, '');
    if (/^\s*[-*•]\s*$/.test(nextLine)) {
      continue;
    }

    keptLines.push(nextLine);
  }

  return keptLines.join('\n');
}

/**
 * Strips redundant raw GitHub link wrappers (standalone bare link lines, `（url）`,
 * `· [查看 PR](url)`) while keeping semantic Markdown links like `[#1830 fix(...)](url)`
 * and code blocks completely intact.
 */
export function stripRedundantGitHubLinkMarkup(
  text: string,
  links: readonly ParsedGitHubLink[],
): string {
  if (!text || links.length === 0) {
    return text;
  }

  const targetKeys = new Set(links.map((item) => item.key));
  const segments = text.split(CODE_SEGMENT_RE);
  const rebuilt: string[] = [];

  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i] ?? '';
    if (i % 2 === 1) {
      rebuilt.push(segment);
    } else {
      rebuilt.push(stripSegmentRedundantGitHubMarkup(segment, targetKeys));
    }
  }

  return rebuilt.join('').replace(/\n{3,}/g, '\n\n').trim();
}
