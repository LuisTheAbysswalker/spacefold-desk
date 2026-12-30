import { Fragment, memo, useCallback, useState, type ReactElement, type ReactNode } from 'react';
import {
  decodeSlackEntities,
  formatEnrichedSlackTagsInCode,
  formatSlackLinkLabel,
  formatSlackPlainPreview,
  normalizeSlackControlSeparators,
  replaceSlackEmojiShortcodes,
} from '../../../shared/slack-plain-preview';
import { isSafeHttpUrl } from '../../../shared/url-utils';

export { formatEnrichedSlackTagsInCode, formatSlackPlainPreview };

const CUSTOM_EMOJI_SHORTCODE_RE = /:([a-z0-9_+-]{1,64}):/gi;

const SlackInlineCustomEmoji = memo(function SlackInlineCustomEmoji({
  code,
  url,
  sizeClass = 'h-[1.22em] w-[1.22em] align-[-0.2em]',
}: {
  readonly code: string;
  readonly url: string;
  readonly sizeClass?: string;
}): ReactElement {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  if (failedUrl === url) {
    return <span>:{code}:</span>;
  }
  return (
    <img
      src={url}
      alt={`:${code}:`}
      title={`:${code}:`}
      data-slack-inline-emoji={code}
      loading="lazy"
      decoding="async"
      onError={() => setFailedUrl(url)}
      className={`inline-block ${sizeClass} mx-[1px] shrink-0 rounded-[3px] object-contain`}
    />
  );
});

function renderTextWithCustomEmojis(
  text: string,
  keyPrefix: string,
  customEmojiMap?: Readonly<Record<string, string>>,
  sizeClass?: string,
): ReactNode[] {
  if (!text) return [];
  if (!customEmojiMap || !text.includes(':')) {
    return [text];
  }
  const nodes: ReactNode[] = [];
  CUSTOM_EMOJI_SHORTCODE_RE.lastIndex = 0;
  let cursor = 0;
  let idx = 0;
  let match: RegExpExecArray | null;
  while ((match = CUSTOM_EMOJI_SHORTCODE_RE.exec(text)) !== null) {
    const rawCode = match[1];
    const normalized = rawCode ? rawCode.toLowerCase() : '';
    const url = normalized ? customEmojiMap[normalized] : undefined;
    if (!rawCode || !url || !isSafeHttpUrl(url)) {
      continue;
    }
    if (match.index > cursor) {
      nodes.push(text.slice(cursor, match.index));
    }
    nodes.push(
      <SlackInlineCustomEmoji
        key={`${keyPrefix}-ce-${idx}`}
        code={normalized}
        url={url}
        sizeClass={sizeClass}
      />,
    );
    cursor = match.index + match[0].length;
    idx += 1;
  }
  if (cursor === 0) {
    return [text];
  }
  if (cursor < text.length) {
    nodes.push(text.slice(cursor));
  }
  return nodes;
}

export interface SlackInlinePreviewProps {
  readonly text: string;
  readonly customEmojiMap?: Readonly<Record<string, string>>;
  readonly emptyFallback?: string;
}

/**
 * Renders a compact single/two-line Slack plain preview while upgrading known workspace
 * custom `:shortcode:` emojis (e.g. `:lu-seen:`, `:lu-ship:`) into crisp inline images.
 */
export const SlackInlinePreview = memo(function SlackInlinePreview({
  text,
  customEmojiMap,
  emptyFallback = '',
}: SlackInlinePreviewProps): ReactElement {
  const plain = formatSlackPlainPreview(text).trim();
  if (plain.length === 0) {
    return <>{emptyFallback}</>;
  }
  return (
    <>
      {renderTextWithCustomEmojis(
        plain,
        'slack-preview',
        customEmojiMap,
        'h-[1.18em] w-[1.18em] align-[-0.18em]',
      )}
    </>
  );
});

interface SlackListItemNode {
  readonly bullet: string;
  readonly text: string;
  readonly indent: number;
}

type BlockNode =
  | { readonly kind: 'code'; readonly lang: string; readonly code: string }
  | { readonly kind: 'heading'; readonly level: 1 | 2 | 3; readonly text: string }
  | { readonly kind: 'hr' }
  | { readonly kind: 'quote'; readonly lines: readonly string[] }
  | { readonly kind: 'list'; readonly items: readonly SlackListItemNode[] }
  | { readonly kind: 'paragraph'; readonly lines: readonly string[] };

const LIST_ITEM_RE = /^([ \t]*)([-*•◦▪]|\d+\.)\s+(.+)$/;
const HEADING_RE = /^(#{1,6})\s+(.+)$/;
const HR_RE = /^\s*(?:---+|\*\*\*+|___+)\s*$/;
const QUOTE_MULTI_START_RE = /^(?:>>>|&gt;&gt;&gt;)\s?/;
const QUOTE_SINGLE_START_RE = /^(?:>|&gt;)(?:\s|$)/;
const QUOTE_SINGLE_STRIP_RE = /^(?:>|&gt;)\s?/;
const SLACK_CODE_COLLAPSE_LINES = 16;

function parseListItem(line: string): SlackListItemNode | null {
  const m = LIST_ITEM_RE.exec(line);
  if (!m || !m[2] || !m[3]) {
    return null;
  }
  const lead = m[1] ?? '';
  const rawBullet = m[2];
  const text = m[3];
  const spaces = lead.replace(/\t/g, '  ').length;
  let indent = Math.min(3, Math.floor(spaces / 2));
  if (rawBullet === '◦' && indent === 0) {
    indent = 1;
  } else if (rawBullet === '▪' && indent < 2) {
    indent = 2;
  }
  const bullet =
    rawBullet === '-' || rawBullet === '*'
      ? indent >= 2
        ? '▪'
        : indent === 1
          ? '◦'
          : '•'
      : rawBullet;
  return { bullet, text, indent };
}

function parseSlackBlocks(raw: string): readonly BlockNode[] {
  const normalized = normalizeSlackControlSeparators(raw.replace(/\r\n?/g, '\n'), '\n\n');
  const blocks: BlockNode[] = [];

  // 1. Split out fenced code blocks first so content inside ```...``` is never mutated.
  //    Only capture a language identifier when explicitly followed by a newline so single-line
  //    fences like ```hello world``` never lose their first word.
  const fenceRe = /```(?:([a-zA-Z0-9_+-]+)[ \t]*\n)?([\s\S]*?)```/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  const pushTextSegment = (segment: string): void => {
    const lines = segment.split('\n');
    let i = 0;
    while (i < lines.length) {
      const line = lines[i] ?? '';
      if (line.trim().length === 0) {
        i += 1;
        continue;
      }

      // Horizontal rule
      if (HR_RE.test(line)) {
        blocks.push({ kind: 'hr' });
        i += 1;
        continue;
      }

      // Markdown heading (e.g. Slack `markdown` blocks using `### Heading`)
      const headingMatch = HEADING_RE.exec(line);
      if (headingMatch && headingMatch[1] && headingMatch[2]) {
        const level = Math.min(3, headingMatch[1].length) as 1 | 2 | 3;
        blocks.push({ kind: 'heading', level, text: headingMatch[2].trim() });
        i += 1;
        continue;
      }

      // Multi-line quote `>>>`
      if (QUOTE_MULTI_START_RE.test(line)) {
        const quoteLines: string[] = [line.replace(QUOTE_MULTI_START_RE, '')];
        i += 1;
        while (i < lines.length) {
          quoteLines.push(lines[i] ?? '');
          i += 1;
        }
        blocks.push({ kind: 'quote', lines: quoteLines });
        continue;
      }

      // Single-line quote `> ` or `&gt; `
      if (QUOTE_SINGLE_START_RE.test(line)) {
        const quoteLines: string[] = [];
        while (i < lines.length && QUOTE_SINGLE_START_RE.test(lines[i] ?? '')) {
          quoteLines.push((lines[i] ?? '').replace(QUOTE_SINGLE_STRIP_RE, ''));
          i += 1;
        }
        blocks.push({ kind: 'quote', lines: quoteLines });
        continue;
      }

      // Bullet or numbered list (supports nested `  ◦`, `  ▪`, `  •`, `-`, `*`, `1.`)
      const firstListItem = parseListItem(line);
      if (firstListItem) {
        const items: SlackListItemNode[] = [firstListItem];
        i += 1;
        while (i < lines.length) {
          const nextItem = parseListItem(lines[i] ?? '');
          if (!nextItem) break;
          items.push(nextItem);
          i += 1;
        }
        blocks.push({ kind: 'list', items });
        continue;
      }

      // Normal paragraph lines until blank line / heading / hr / quote / list
      const paraLines: string[] = [];
      while (i < lines.length) {
        const cur = lines[i] ?? '';
        if (
          cur.trim().length === 0 ||
          HR_RE.test(cur) ||
          HEADING_RE.test(cur) ||
          QUOTE_MULTI_START_RE.test(cur) ||
          QUOTE_SINGLE_START_RE.test(cur) ||
          LIST_ITEM_RE.test(cur)
        ) {
          break;
        }
        paraLines.push(cur);
        i += 1;
      }
      if (paraLines.length > 0) {
        blocks.push({ kind: 'paragraph', lines: paraLines });
      }
    }
  };

  while ((match = fenceRe.exec(normalized)) !== null) {
    if (match.index > lastIndex) {
      pushTextSegment(normalized.slice(lastIndex, match.index));
    }
    const lang = (match[1] ?? '').trim();
    const code = decodeSlackEntities(
      formatEnrichedSlackTagsInCode((match[2] ?? '').replace(/^\n+|\n+$/g, '')),
    );
    blocks.push({ kind: 'code', lang, code });
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < normalized.length) {
    pushTextSegment(normalized.slice(lastIndex));
  }

  return blocks;
}

interface InlineRenderOptions {
  readonly onOpenUrl?: (url: string) => void;
  readonly customEmojiMap?: Readonly<Record<string, string>>;
}

const MAX_SLACK_INLINE_DEPTH = 4;
const WHITESPACE_CHAR_RE = /\s/;
const ALNUM_OR_STAR_RE = /[A-Za-z0-9*]/;
const ALNUM_OR_UNDER_RE = /[A-Za-z0-9_]/;
const ALNUM_OR_TILDE_RE = /[A-Za-z0-9~]/;
const PLAIN_URL_AND_MENTION_RE =
  /(https?:\/\/[^\s<>()（）【】《》「」『』，。！？；：、]+)|(^|[\s(（【,，.。:：])(@[A-Za-z0-9\u4e00-\u9fff._-]{1,36})(?=$|[\s.,!?;:)\]}，。！？；：）])/g;
const TRAILING_URL_PUNCT_RE = /[.,!?;:)\]}，。！？；：）】》」』]+$/;

function findInlineCodeEnd(text: string, openIdx: number): number {
  let cursor = openIdx + 1;
  while (cursor < text.length) {
    const ch = text[cursor]!;
    if (ch === '\n') return -1;
    if (ch === '`') {
      return cursor > openIdx + 1 ? cursor : -1;
    }
    cursor += 1;
  }
  return -1;
}

function findAngleTokenEnd(text: string, openIdx: number): number {
  let cursor = openIdx + 1;
  while (cursor < text.length) {
    const ch = text[cursor]!;
    if (ch === '\n' || ch === '<') return -1;
    if (ch === '>') {
      return cursor > openIdx + 1 ? cursor : -1;
    }
    cursor += 1;
  }
  return -1;
}

function matchMarkdownLinkAt(
  text: string,
  start: number,
): { readonly label: string; readonly href: string; readonly endIndex: number } | null {
  if (text[start] !== '[') return null;
  const closeBracket = text.indexOf(']', start + 1);
  if (closeBracket === -1 || closeBracket === start + 1) return null;
  const label = text.slice(start + 1, closeBracket);
  if (label.includes('\n')) return null;
  if (text[closeBracket + 1] !== '(') return null;
  const hrefStart = closeBracket + 2;
  let cursor = hrefStart;
  while (cursor < text.length) {
    const ch = text[cursor]!;
    if (ch === ')') {
      if (cursor === hrefStart) return null;
      return {
        label,
        href: text.slice(hrefStart, cursor),
        endIndex: cursor + 1,
      };
    }
    if (WHITESPACE_CHAR_RE.test(ch)) {
      return null;
    }
    cursor += 1;
  }
  return null;
}

function findClosingDoubleDelim(text: string, startIdx: number, delim: '**' | '~~'): number {
  let i = startIdx;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '\n') return -1;
    if (ch === '`') {
      const codeEnd = findInlineCodeEnd(text, i);
      if (codeEnd !== -1) {
        i = codeEnd + 1;
        continue;
      }
    }
    if (ch === '<') {
      const angleEnd = findAngleTokenEnd(text, i);
      if (angleEnd !== -1) {
        i = angleEnd + 1;
        continue;
      }
    }
    if (ch === '[') {
      const link = matchMarkdownLinkAt(text, i);
      if (link) {
        i = link.endIndex;
        continue;
      }
    }
    if (ch === delim[0] && text[i + 1] === delim[1]) {
      if (i > startIdx && text.slice(startIdx, i).trim().length > 0) {
        return i;
      }
      return -1;
    }
    i += 1;
  }
  return -1;
}

function boundaryReForDelim(delim: '*' | '_' | '~'): RegExp {
  if (delim === '*') return ALNUM_OR_STAR_RE;
  if (delim === '_') return ALNUM_OR_UNDER_RE;
  return ALNUM_OR_TILDE_RE;
}

/**
 * Finds the matching closing Slack emphasis delimiter (`*`, `_`, or `~`) on the same line
 * while skipping nested inline `` `code` `` spans and Slack `<...>` tokens (mentions/links)
 * so delimiters inside code or URLs (e.g. `thread_ts=...`, `` `has_more` ``) never break outer styling.
 */
function findClosingSlackDelim(
  text: string,
  startIdx: number,
  delim: '*' | '_' | '~',
): number {
  const boundaryRe = boundaryReForDelim(delim);
  let i = startIdx;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '\n') {
      return -1;
    }

    if (ch === '`') {
      const codeEnd = findInlineCodeEnd(text, i);
      if (codeEnd !== -1) {
        i = codeEnd + 1;
        continue;
      }
    }

    if (ch === '<') {
      const angleEnd = findAngleTokenEnd(text, i);
      if (angleEnd !== -1) {
        i = angleEnd + 1;
        continue;
      }
    }

    if (ch === '[') {
      const link = matchMarkdownLinkAt(text, i);
      if (link) {
        i = link.endIndex;
        continue;
      }
    }

    if (
      ch === delim &&
      i > startIdx &&
      !WHITESPACE_CHAR_RE.test(text[i - 1]!) &&
      text[i - 1] !== delim &&
      (i + 1 >= text.length || !boundaryRe.test(text[i + 1]!))
    ) {
      return i;
    }

    i += 1;
  }
  return -1;
}

function renderPlainUrlsAndMentions(
  segment: string,
  keyPrefix: string,
  opts: InlineRenderOptions,
): ReactNode[] {
  const decoded = replaceSlackEmojiShortcodes(decodeSlackEntities(segment));
  if (!decoded) return [];

  const nodes: ReactNode[] = [];
  PLAIN_URL_AND_MENTION_RE.lastIndex = 0;
  let cursor = 0;
  let idx = 0;
  let match: RegExpExecArray | null;

  while ((match = PLAIN_URL_AND_MENTION_RE.exec(decoded)) !== null) {
    if (match.index > cursor) {
      nodes.push(
        ...renderTextWithCustomEmojis(
          decoded.slice(cursor, match.index),
          `${keyPrefix}-p-${idx}`,
          opts.customEmojiMap,
        ),
      );
    }

    const bareUrl = match[1];
    const mentionLead = match[2];
    const mentionToken = match[3];

    if (bareUrl) {
      const cleanedUrl = bareUrl.replace(TRAILING_URL_PUNCT_RE, '');
      const trailing = bareUrl.slice(cleanedUrl.length);
      if (isSafeHttpUrl(cleanedUrl)) {
        nodes.push(
          <button
            key={`${keyPrefix}-u-${idx}`}
            type="button"
            title={cleanedUrl}
            onClick={() => opts.onOpenUrl?.(cleanedUrl)}
            className="inline text-left font-medium text-sf-text underline decoration-sf-muted/55 underline-offset-2 transition hover:decoration-sf-text cursor-pointer break-all"
          >
            {formatSlackLinkLabel(cleanedUrl)}
          </button>,
        );
        if (trailing) {
          nodes.push(trailing);
        }
      } else {
        nodes.push(bareUrl);
      }
    } else if (mentionToken) {
      if (mentionLead) {
        nodes.push(mentionLead);
      }
      nodes.push(
        <span
          key={`${keyPrefix}-m-${idx}`}
          className="inline-block rounded-md bg-sf-accent-soft px-1.5 py-0.5 text-[11.5px] font-medium text-sf-text leading-tight"
        >
          {mentionToken}
        </span>,
      );
    }

    cursor = match.index + match[0].length;
    idx += 1;
  }

  if (cursor < decoded.length) {
    nodes.push(
      ...renderTextWithCustomEmojis(
        decoded.slice(cursor),
        `${keyPrefix}-tail`,
        opts.customEmojiMap,
      ),
    );
  }

  return nodes;
}

function renderAngleToken(
  rawMatch: string,
  angleInner: string,
  key: string,
  opts: InlineRenderOptions,
): ReactNode {
  const pipeIdx = angleInner.indexOf('|');
  const target = pipeIdx >= 0 ? angleInner.slice(0, pipeIdx) : angleInner;
  const label = pipeIdx >= 0 ? angleInner.slice(pipeIdx + 1) : undefined;
  const trimmedLabel = label?.trim();

  if (target.startsWith('@')) {
    const name = trimmedLabel ? `@${trimmedLabel.replace(/^@/, '')}` : `@${target.slice(1)}`;
    return (
      <span
        key={key}
        className="inline-block rounded-md bg-sf-accent-soft px-1.5 py-0.5 text-[11.5px] font-medium text-sf-text leading-tight"
      >
        {decodeSlackEntities(name)}
      </span>
    );
  }
  if (target.startsWith('#')) {
    const ch = trimmedLabel ? `#${trimmedLabel.replace(/^#/, '')}` : `#${target.slice(1)}`;
    return (
      <span
        key={key}
        className="inline-block rounded-md bg-sf-accent-soft px-1.5 py-0.5 text-[11.5px] font-medium text-sf-text leading-tight"
      >
        {decodeSlackEntities(ch)}
      </span>
    );
  }
  if (target.startsWith('!')) {
    const isBroadcast =
      target === '!here' || target === '!channel' || target === '!everyone';
    const subteamId = target.startsWith('!subteam^') ? target.slice('!subteam^'.length) : null;
    const subteamUnresolved = subteamId !== null && (!trimmedLabel || trimmedLabel.length === 0);
    if (target.startsWith('!date^')) {
      return trimmedLabel ? decodeSlackEntities(trimmedLabel) : null;
    }
    const display =
      target === '!here'
        ? '@here'
        : target === '!channel'
          ? '@channel'
          : target === '!everyone'
            ? '@everyone'
            : subteamId !== null
              ? trimmedLabel && trimmedLabel.length > 0
                ? trimmedLabel.startsWith('@')
                  ? trimmedLabel
                  : `@${trimmedLabel}`
                : subteamId
                  ? `@${subteamId}`
                  : '@team'
              : trimmedLabel ?? target.slice(1);
    return (
      <span
        key={key}
        title={
          subteamUnresolved && subteamId
            ? `Slack 用户组 ${subteamId}（在 Slack App 添加 usergroups:read 权限并同步即可显示组名）`
            : undefined
        }
        className={`inline-block rounded-md px-1.5 py-0.5 text-[11.5px] font-medium leading-tight ${
          isBroadcast
            ? 'bg-[var(--sf-amber-soft)] text-sf-amber'
            : 'bg-sf-accent-soft text-sf-text'
        }`}
      >
        {decodeSlackEntities(display)}
      </span>
    );
  }
  if (target.startsWith('mailto:')) {
    const addr = trimmedLabel || target.slice('mailto:'.length);
    return (
      <span
        key={key}
        className="font-mono text-[11.5px] text-sf-text underline decoration-sf-muted/45 underline-offset-2"
      >
        {decodeSlackEntities(addr)}
      </span>
    );
  }
  if (target.startsWith('tel:')) {
    const phone = trimmedLabel || target.slice('tel:'.length);
    return (
      <span
        key={key}
        className="font-mono text-[11.5px] text-sf-text underline decoration-sf-muted/45 underline-offset-2"
      >
        {decodeSlackEntities(phone)}
      </span>
    );
  }
  if (isSafeHttpUrl(target)) {
    return (
      <button
        key={key}
        type="button"
        title={target}
        onClick={() => opts.onOpenUrl?.(target)}
        className="inline text-left font-medium text-sf-text underline decoration-sf-muted/55 underline-offset-2 transition hover:decoration-sf-text cursor-pointer break-all"
      >
        {formatSlackLinkLabel(target, label)}
      </button>
    );
  }
  return decodeSlackEntities(rawMatch);
}

function renderInlineMrkdwn(
  line: string,
  keyPrefix: string,
  opts: InlineRenderOptions,
  depth: number = 0,
): ReactNode[] {
  if (!line) return [];

  const nodes: ReactNode[] = [];
  let plainStart = 0;
  let i = 0;
  let idx = 0;

  const flushPlain = (end: number): void => {
    if (end > plainStart) {
      nodes.push(
        ...renderPlainUrlsAndMentions(line.slice(plainStart, end), `${keyPrefix}-t-${idx}`, opts),
      );
      idx += 1;
    }
  };

  while (i < line.length) {
    const ch = line[i]!;

    // 1. Inline code (`code`) — contents are literal
    if (ch === '`') {
      const codeEnd = findInlineCodeEnd(line, i);
      if (codeEnd !== -1) {
        flushPlain(i);
        const inlineCode = line.slice(i + 1, codeEnd);
        nodes.push(
          <code
            key={`${keyPrefix}-c-${idx}`}
            className="rounded-md border border-[var(--sf-border-subtle)] bg-sf-recessed px-1.5 py-[1px] font-mono text-[0.88em] text-sf-text"
          >
            {decodeSlackEntities(formatEnrichedSlackTagsInCode(inlineCode))}
          </code>,
        );
        idx += 1;
        i = codeEnd + 1;
        plainStart = i;
        continue;
      }
    }

    // 1b. Markdown link `[label](url)` (commonly emitted by Slack `markdown` blocks)
    if (ch === '[') {
      const link = matchMarkdownLinkAt(line, i);
      if (link) {
        const cleanHref = decodeSlackEntities(link.href);
        if (isSafeHttpUrl(cleanHref)) {
          flushPlain(i);
          nodes.push(
            <button
              key={`${keyPrefix}-ml-${idx}`}
              type="button"
              title={cleanHref}
              onClick={() => opts.onOpenUrl?.(cleanHref)}
              className="inline text-left font-medium text-sf-text underline decoration-sf-muted/55 underline-offset-2 transition hover:decoration-sf-text cursor-pointer break-all"
            >
              {formatSlackLinkLabel(cleanHref, decodeSlackEntities(link.label))}
            </button>,
          );
          idx += 1;
          i = link.endIndex;
          plainStart = i;
          continue;
        }
        i = link.endIndex;
        continue;
      }
    }

    // 2. Slack angle-bracket token (<@U|name>, <#C|ch>, <!here>, <url|label>, <mailto:...>, <tel:...>)
    if (ch === '<') {
      const angleEnd = findAngleTokenEnd(line, i);
      if (angleEnd !== -1) {
        flushPlain(i);
        const rawMatch = line.slice(i, angleEnd + 1);
        const angleInner = line.slice(i + 1, angleEnd);
        const rendered = renderAngleToken(rawMatch, angleInner, `${keyPrefix}-a-${idx}`, opts);
        if (rendered !== null) {
          nodes.push(rendered);
        }
        idx += 1;
        i = angleEnd + 1;
        plainStart = i;
        continue;
      }
    }

    // 2b. Markdown double-delimiter **bold** and ~~strike~~ (from Slack `markdown` blocks)
    if (
      ((ch === '*' && line[i + 1] === '*') || (ch === '~' && line[i + 1] === '~')) &&
      depth < MAX_SLACK_INLINE_DEPTH
    ) {
      const doubleDelim: '**' | '~~' = ch === '*' ? '**' : '~~';
      const closeIdx = findClosingDoubleDelim(line, i + 2, doubleDelim);
      if (closeIdx !== -1) {
        flushPlain(i);
        const inner = line.slice(i + 2, closeIdx);
        const childPrefix = `${keyPrefix}-${doubleDelim === '**' ? 'mb' : 'ms'}-${idx}`;
        const children = renderInlineMrkdwn(inner, childPrefix, opts, depth + 1);
        if (doubleDelim === '**') {
          nodes.push(
            <strong key={childPrefix} className="font-semibold text-sf-text">
              {children}
            </strong>,
          );
        } else {
          nodes.push(
            <del key={childPrefix} className="line-through text-sf-muted">
              {children}
            </del>,
          );
        }
        idx += 1;
        i = closeIdx + 2;
        plainStart = i;
        continue;
      }
    }

    // 3. Nested Slack *bold*, _italic_, ~strike~ (supports wrapping `code`, <@user>, <url|label>, etc.)
    if (
      (ch === '*' || ch === '_' || ch === '~') &&
      depth < MAX_SLACK_INLINE_DEPTH &&
      i + 1 < line.length &&
      line[i + 1] !== ch &&
      !WHITESPACE_CHAR_RE.test(line[i + 1]!) &&
      (i === 0 || !boundaryReForDelim(ch).test(line[i - 1]!))
    ) {
      const closeIdx = findClosingSlackDelim(line, i + 1, ch);
      if (closeIdx !== -1) {
        flushPlain(i);
        const inner = line.slice(i + 1, closeIdx);
        const childPrefix = `${keyPrefix}-${ch === '*' ? 'b' : ch === '_' ? 'i' : 's'}-${idx}`;
        const children = renderInlineMrkdwn(inner, childPrefix, opts, depth + 1);
        if (ch === '*') {
          nodes.push(
            <strong key={childPrefix} className="font-semibold text-sf-text">
              {children}
            </strong>,
          );
        } else if (ch === '_') {
          nodes.push(
            <em key={childPrefix} className="italic">
              {children}
            </em>,
          );
        } else {
          nodes.push(
            <del key={childPrefix} className="line-through text-sf-muted">
              {children}
            </del>,
          );
        }
        idx += 1;
        i = closeIdx + 1;
        plainStart = i;
        continue;
      }
    }

    i += 1;
  }

  flushPlain(line.length);
  return nodes;
}

const SlackCodeBlock = memo(function SlackCodeBlock({
  lang,
  code,
}: {
  readonly lang: string;
  readonly code: string;
}): ReactElement {
  const [expanded, setExpanded] = useState(false);
  const lineCount = code ? code.split('\n').length : 0;
  const isCollapsible = lineCount > SLACK_CODE_COLLAPSE_LINES;
  const toggle = useCallback(() => setExpanded((prev) => !prev), []);

  return (
    <div className="overflow-hidden rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed">
      {lang || isCollapsible ? (
        <div className="flex items-center justify-between gap-2 border-b border-[var(--sf-border-subtle)] px-3 py-1 text-[10px] text-sf-muted">
          <span className="font-mono">
            {lang ? <span className="uppercase">{lang}</span> : 'code'}
            {lineCount > 1 ? <span className="ml-1.5 opacity-75 sf-tabular">· {lineCount} 行</span> : null}
          </span>
          {isCollapsible ? (
            <button
              type="button"
              aria-expanded={expanded}
              onClick={toggle}
              className="rounded px-1.5 py-0.5 font-medium text-sf-muted transition hover:bg-sf-accent-soft hover:text-sf-text cursor-pointer"
            >
              {expanded ? '收起' : `展开全部 (${lineCount} 行)`}
            </button>
          ) : null}
        </div>
      ) : null}
      <pre
        className={`overflow-x-auto px-3 py-2 font-mono text-[11.5px] leading-relaxed text-sf-text/90 ${
          isCollapsible && !expanded ? 'max-h-[300px] overflow-y-hidden' : ''
        }`}
      >
        <code>{code}</code>
      </pre>
    </div>
  );
});

export interface SlackMessageContentProps {
  readonly text: string;
  readonly customEmojiMap?: Readonly<Record<string, string>>;
  readonly onOpenUrl?: (url: string) => void;
  readonly className?: string;
}

/**
 * Renders Slack `mrkdwn` (and Slack `markdown` block syntax) safely into styled monochrome React nodes:
 * code blocks (with collapse cap), headings, horizontal rules, inline code, blockquotes, nested lists,
 * clickable links (`<url|label>` and `[label](url)`), `<tel:>`/`<mailto:>`, `@mentions`, `#channels`,
 * `<!here>`/`<!channel>`, nested `*bold*`/`**bold**`/`_italic_`/`~strike~`/`~~strike~~`, and `:emoji:`.
 */
export const SlackMessageContent = memo(function SlackMessageContent({
  text,
  customEmojiMap,
  onOpenUrl,
  className = '',
}: SlackMessageContentProps): ReactElement {
  const blocks = parseSlackBlocks(text);
  const opts: InlineRenderOptions = { onOpenUrl, customEmojiMap };

  if (blocks.length === 0) {
    return <p className={`text-sf-muted italic ${className}`.trim()}>(无文本内容)</p>;
  }

  return (
    <div className={`space-y-2 break-words leading-relaxed ${className}`.trim()}>
      {blocks.map((block, bIdx) => {
        switch (block.kind) {
          case 'code':
            return <SlackCodeBlock key={`b-${bIdx}`} lang={block.lang} code={block.code} />;

          case 'heading': {
            const cls =
              block.level === 1
                ? 'border-b border-[var(--sf-border-subtle)] pb-1 pt-1 text-[14.5px] font-semibold text-sf-text'
                : block.level === 2
                  ? 'pt-0.5 text-[13.5px] font-semibold text-sf-text'
                  : 'text-[13px] font-semibold text-sf-text';
            return (
              <p key={`b-${bIdx}`} className={cls}>
                {renderInlineMrkdwn(block.text, `h-${bIdx}`, opts)}
              </p>
            );
          }

          case 'hr':
            return <hr key={`b-${bIdx}`} className="border-[var(--sf-border)] my-1" />;

          case 'quote':
            return (
              <blockquote
                key={`b-${bIdx}`}
                className="space-y-1 rounded-r-lg border-l-[3px] border-[var(--sf-border-strong)] bg-sf-recessed py-1.5 pl-3 pr-2.5 text-sf-muted"
              >
                {block.lines.map((line, lIdx) => (
                  <p key={`q-${bIdx}-${lIdx}`}>
                    {renderInlineMrkdwn(line, `q-${bIdx}-${lIdx}`, opts)}
                  </p>
                ))}
              </blockquote>
            );

          case 'list':
            return (
              <ul key={`b-${bIdx}`} className="space-y-1 pl-1">
                {block.items.map((item, lIdx) => (
                  <li
                    key={`li-${bIdx}-${lIdx}`}
                    className="flex items-start gap-2"
                    style={item.indent > 0 ? { paddingLeft: `${item.indent * 16}px` } : undefined}
                  >
                    <span className="shrink-0 select-none text-sf-muted sf-tabular">
                      {item.bullet}
                    </span>
                    <span className="min-w-0 flex-1">
                      {renderInlineMrkdwn(item.text, `li-${bIdx}-${lIdx}`, opts)}
                    </span>
                  </li>
                ))}
              </ul>
            );

          case 'paragraph':
            return (
              <p key={`b-${bIdx}`}>
                {block.lines.map((line, lIdx) => (
                  <Fragment key={`p-${bIdx}-${lIdx}`}>
                    {lIdx > 0 ? <br /> : null}
                    {renderInlineMrkdwn(line, `p-${bIdx}-${lIdx}`, opts)}
                  </Fragment>
                ))}
              </p>
            );
        }
      })}
    </div>
  );
});
