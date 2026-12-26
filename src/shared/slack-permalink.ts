/**
 * Pure, zero-dependency Slack message permalink parser, extractor, and redundant-wrapper stripper.
 * Shared across Electron main process, preload, and renderer views (Agent IM + Slack Inbox).
 *
 * Strictly accepts only HTTPS `https://<workspace>.slack.com/archives/<channelId>/p<digits>`
 * message permalinks and fails closed on non-Slack or malformed URLs.
 */

export interface ParsedSlackPermalink {
  readonly permalink: string;
  readonly workspaceSlug: string;
  readonly channelId: string;
  readonly messageTs: string;
  readonly threadTs: string | null;
  readonly key: string;
}

const SLACK_WORKSPACE_HOST_RE = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)?slack\.com$/i;
const RESERVED_NON_WORKSPACE_HOSTS = new Set([
  'api.slack.com',
  'app.slack.com',
  'files.slack.com',
  'hooks.slack.com',
  'status.slack.com',
]);
const SLACK_ARCHIVE_PATH_RE = /^\/archives\/([CGD][A-Z0-9]{4,20})\/p(\d{10})(\d{3,10})\/?$/i;
const SLACK_TS_RE = /^\d{10}\.\d{3,10}$/;

const SLACK_PERMALINK_SCAN_RE =
  /https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)?slack\.com\/archives\/[CGD][A-Z0-9]{4,20}\/p\d{13,20}(?:\?[^\s<>()[\]|"'`）】，。；]+)?/gi;

const CODE_SEGMENT_RE = /(```[\s\S]*?```|`[^`\n]+`)/g;

const GENERIC_LINK_LABELS =
  '(?:查看原消息|查看原帖|查看线程|查看消息|原消息|原帖|原始消息|消息链接|打开\\s*Slack|Slack\\s*原消息|Slack\\s*消息|Slack\\s*链接|Thread|View\\s+message|Open\\s+in\\s+Slack)';

export function buildSlackPermalinkCacheKey(ref: {
  readonly channelId: string;
  readonly messageTs: string;
  readonly threadTs?: string | null;
}): string {
  return `${ref.channelId.trim().toUpperCase()}:${ref.messageTs.trim()}:${ref.threadTs?.trim() ?? ''}`;
}

function cleanRawUrlCandidate(raw: string): string {
  let cleaned = raw.trim().replace(/&amp;/gi, '&');
  // Strip trailing unbalanced or CJK sentence punctuation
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
 * Strictly parses a Slack message permalink (`https://<workspace>.slack.com/archives/<ch>/p<ts>`).
 * Returns `null` for non-Slack URLs, file URLs, or malformed paths (fail-closed).
 */
export function parseSlackPermalink(rawUrl: string): ParsedSlackPermalink | null {
  const cleaned = cleanRawUrlCandidate(rawUrl);
  if (cleaned.length === 0 || cleaned.length > 1024) {
    return null;
  }

  let parsed: URL;
  try {
    parsed = new URL(cleaned);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:') {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  if (RESERVED_NON_WORKSPACE_HOSTS.has(host) || !SLACK_WORKSPACE_HOST_RE.test(host)) {
    return null;
  }

  const pathMatch = SLACK_ARCHIVE_PATH_RE.exec(parsed.pathname);
  if (!pathMatch) {
    return null;
  }

  const rawChannelId = pathMatch[1];
  const secPart = pathMatch[2];
  const fracRaw = pathMatch[3];
  if (!rawChannelId || !secPart || !fracRaw) {
    return null;
  }

  const channelId = rawChannelId.toUpperCase();
  const fracPart = fracRaw.length < 6 ? fracRaw.padEnd(6, '0') : fracRaw.slice(0, 6);
  const messageTs = `${secPart}.${fracPart}`;

  const rawThreadTs = parsed.searchParams.get('thread_ts')?.trim() ?? '';
  const threadTs = SLACK_TS_RE.test(rawThreadTs) ? rawThreadTs : null;
  const workspaceSlug = host === 'slack.com' ? 'slack' : host.slice(0, host.indexOf('.slack.com'));

  // Build normalized permalink preserving only safe archive query params
  const canonicalUrl = new URL(`https://${host}/archives/${channelId}/p${secPart}${fracPart}`);
  if (threadTs) {
    canonicalUrl.searchParams.set('thread_ts', threadTs);
    canonicalUrl.searchParams.set('cid', channelId);
  }

  return {
    permalink: canonicalUrl.toString(),
    workspaceSlug,
    channelId,
    messageTs,
    threadTs,
    key: buildSlackPermalinkCacheKey({ channelId, messageTs, threadTs }),
  };
}

export interface ExtractSlackPermalinksOptions {
  readonly maxCount?: number;
  readonly excludeChannelId?: string;
  readonly excludeMessageTs?: string;
}

/**
 * Extracts unique Slack message permalinks from Markdown or Slack mrkdwn text,
 * ignoring fenced code blocks and inline code spans.
 */
export function extractSlackPermalinksFromText(
  text: string,
  options: ExtractSlackPermalinksOptions = {},
): ParsedSlackPermalink[] {
  if (!text || !text.includes('slack.com/archives/')) {
    return [];
  }

  const maxCount = Math.max(1, Math.min(10, options.maxCount ?? 3));
  const excludeChannel = options.excludeChannelId?.trim().toUpperCase() ?? null;
  const excludeTs = options.excludeMessageTs?.trim() ?? null;

  const results: ParsedSlackPermalink[] = [];
  const seenKeys = new Set<string>();
  const segments = text.split(CODE_SEGMENT_RE);

  for (let i = 0; i < segments.length; i += 1) {
    // Odd indices are fenced/inline code blocks matched by CODE_SEGMENT_RE
    if (i % 2 === 1) {
      continue;
    }
    const segment = segments[i];
    if (!segment || !segment.includes('slack.com/archives/')) {
      continue;
    }

    SLACK_PERMALINK_SCAN_RE.lastIndex = 0;
    let match: RegExpExecArray | null = SLACK_PERMALINK_SCAN_RE.exec(segment);
    while (match !== null) {
      const parsed = parseSlackPermalink(match[0]);
      if (parsed) {
        const isSelf =
          excludeChannel !== null &&
          excludeTs !== null &&
          parsed.channelId === excludeChannel &&
          parsed.messageTs === excludeTs;
        const msgIdentity = `${parsed.channelId}:${parsed.messageTs}`;
        if (!isSelf && !seenKeys.has(msgIdentity)) {
          seenKeys.add(msgIdentity);
          results.push(parsed);
          if (results.length >= maxCount) {
            return results;
          }
        }
      }
      match = SLACK_PERMALINK_SCAN_RE.exec(segment);
    }
  }

  return results;
}

function buildTargetIdentitySet(permalinks: readonly ParsedSlackPermalink[]): ReadonlySet<string> {
  const set = new Set<string>();
  for (const item of permalinks) {
    set.add(`${item.channelId}:${item.messageTs}`);
  }
  return set;
}

function matchesTargetIdentity(rawUrl: string, targetIdentities: ReadonlySet<string>): boolean {
  const parsed = parseSlackPermalink(rawUrl);
  if (!parsed) {
    return false;
  }
  return targetIdentities.has(`${parsed.channelId}:${parsed.messageTs}`);
}

const SLACK_MRKDWN_LINK_RE =
  /<(https:\/\/(?:[a-z0-9-]+\.)?slack\.com\/archives\/[^|>\s]+)(?:\|([^>]*))?>/gi;
const MARKDOWN_GENERIC_LINK_RE = new RegExp(
  `(?:\\s*[·•|｜—–-]\\s*|\\s+)\\[${GENERIC_LINK_LABELS}\\]\\((https:\\/\\/(?:[a-z0-9-]+\\.)?slack\\.com\\/archives\\/[^)\\s]+)\\)`,
  'gi',
);
const PAREN_WRAPPED_LINK_RE =
  /(?<!\])\s*[（(]\s*(?:<(https:\/\/(?:[a-z0-9-]+\.)?slack\.com\/archives\/[^|>\s]+)(?:\|[^>]*)?>|(https:\/\/(?:[a-z0-9-]+\.)?slack\.com\/archives\/[^)\s）]+))\s*[）)]/gi;
const STANDALONE_LINK_LINE_RE = new RegExp(
  `^\\s*(?:[-*•]\\s*)?(?:(?:原消息|原帖|原始消息|消息链接|链接|Thread|Slack\\s*链接|Slack\\s*原消息|查看原消息)\\s*[:：]\\s*)?(?:\\[[^\\]]*\\]\\((https:\\/\\/(?:[a-z0-9-]+\\.)?slack\\.com\\/archives\\/[^)\\s]+)\\)|<(https:\\/\\/(?:[a-z0-9-]+\\.)?slack\\.com\\/archives\\/[^|>\\s]+)(?:\\|[^>]*)?>|(https:\\/\\/(?:[a-z0-9-]+\\.)?slack\\.com\\/archives\\/\\S+))\\s*$`,
  'i',
);
const GENERIC_LABEL_ONLY_RE = new RegExp(`^\\s*${GENERIC_LINK_LABELS}\\s*$`, 'i');

function stripSegmentRedundantMarkup(
  segment: string,
  targetIdentities: ReadonlySet<string>,
): string {
  // 1. Remove standalone permalink-only lines (e.g. `- 消息链接：https://...` or bare permalink lines)
  const keptLines: string[] = [];
  for (const line of segment.split('\n')) {
    const standalone = STANDALONE_LINK_LINE_RE.exec(line);
    if (standalone) {
      const candidate = standalone[1] ?? standalone[2] ?? standalone[3] ?? '';
      if (candidate && matchesTargetIdentity(candidate, targetIdentities)) {
        continue;
      }
    }

    let nextLine = line;

    // 2. Remove trailing generic Markdown links e.g. ` · [查看原消息](https://...)` BEFORE paren stripping
    nextLine = nextLine.replace(MARKDOWN_GENERIC_LINK_RE, (full, url?: string) => {
      return url && matchesTargetIdentity(url, targetIdentities) ? '' : full;
    });

    // 3. Remove inline parenthesized raw Slack permalinks e.g. `（https://...）` or `(https://...)`
    //    Negative lookbehind `(?<!\])` ensures custom Markdown `[label](url)` links are preserved intact.
    nextLine = nextLine.replace(
      PAREN_WRAPPED_LINK_RE,
      (full, mrkdwnUrl?: string, bareUrl?: string) => {
        const candidate = mrkdwnUrl ?? bareUrl ?? '';
        return candidate && matchesTargetIdentity(candidate, targetIdentities) ? '' : full;
      },
    );

    // 4. Remove invisible / generic Slack mrkdwn links `<url|\u200b>`, `<url|查看原消息>`, or bare `<url>`
    nextLine = nextLine.replace(SLACK_MRKDWN_LINK_RE, (full, url?: string, label?: string) => {
      if (!url || !matchesTargetIdentity(url, targetIdentities)) {
        return full;
      }
      const trimmedLabel = (label ?? '').replace(/\u200b/g, '').trim();
      if (trimmedLabel.length === 0 || GENERIC_LABEL_ONLY_RE.test(trimmedLabel)) {
        return '';
      }
      return full;
    });

    // Clean leftover trailing separator if an inline generic link was removed
    nextLine = nextLine.replace(/\s*[·•|｜]\s*$/, '');
    // Drop a line if it became purely an empty bullet or empty label after stripping
    if (/^\s*[-*•]\s*$/.test(nextLine)) {
      continue;
    }

    keptLines.push(nextLine);
  }

  return keptLines.join('\n');
}

/**
 * Strips redundant raw Slack permalink wrappers (standalone link lines, `· [查看原消息](url)`,
 * `（url）`, `<url|\u200b>`) for links already rendered as Slack quote cards, while preserving
 * code blocks and meaningful mid-sentence text.
 */
export function stripRedundantSlackPermalinkMarkup(
  text: string,
  permalinks: readonly ParsedSlackPermalink[],
): string {
  if (!text || permalinks.length === 0) {
    return text;
  }

  const targetIdentities = buildTargetIdentitySet(permalinks);
  const segments = text.split(CODE_SEGMENT_RE);
  const rebuilt: string[] = [];

  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i] ?? '';
    if (i % 2 === 1) {
      rebuilt.push(segment);
    } else {
      rebuilt.push(stripSegmentRedundantMarkup(segment, targetIdentities));
    }
  }

  return rebuilt.join('').replace(/\n{3,}/g, '\n\n').trim();
}

export interface SlackTodoRefLike {
  readonly channelId: string;
  readonly messageTs: string;
  readonly threadTs: string | null;
}

/**
 * Matches a parsed Slack permalink against a local Slack Todo list:
 * exact `(channelId, messageTs)` match first, then same-thread match (`threadTs` or root).
 */
export function findMatchingSlackTodoByPermalink<T extends SlackTodoRefLike>(
  items: readonly T[],
  parsed: ParsedSlackPermalink,
): T | null {
  const exact = items.find(
    (item) => item.channelId === parsed.channelId && item.messageTs === parsed.messageTs,
  );
  if (exact) {
    return exact;
  }
  const threadRoot = parsed.threadTs ?? parsed.messageTs;
  return (
    items.find(
      (item) =>
        item.channelId === parsed.channelId &&
        (item.threadTs === threadRoot || item.messageTs === threadRoot),
    ) ?? null
  );
}
