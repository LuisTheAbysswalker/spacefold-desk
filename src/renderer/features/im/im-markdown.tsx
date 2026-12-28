import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';
import { isSafeHttpUrl } from '../../../shared/url-utils';
import { CosmicIcon } from '../../components/ui';

export interface ImMarkdownContentProps {
  readonly text: string;
  readonly onOpenUrl?: (url: string) => void;
  readonly onOpenFileChip?: (fileUrl: string, label: string) => void;
  readonly onCopyCode?: (code: string) => void;
  readonly className?: string;
}

type MarkdownBlock =
  | { readonly kind: 'code'; readonly lang: string; readonly code: string }
  | { readonly kind: 'heading'; readonly level: 1 | 2 | 3; readonly text: string }
  | { readonly kind: 'hr' }
  | { readonly kind: 'quote'; readonly lines: readonly string[] }
  | {
      readonly kind: 'list';
      readonly items: readonly {
        readonly bullet: string;
        readonly text: string;
        readonly indent: number;
        readonly continuations?: readonly string[];
        readonly checked?: boolean;
      }[];
    }
  | {
      readonly kind: 'table';
      readonly headers: readonly string[];
      readonly rows: readonly (readonly string[])[];
    }
  | { readonly kind: 'paragraph'; readonly lines: readonly string[] };

// Module-scope hoisted regexes (zero per-frame regex compilation)
const CRLF_RE = /\r\n?/g;
const CLOSED_FENCE_RE = /```(?:([a-zA-Z0-9_+-]+)[ \t]*\n)?([\s\S]*?)```/g;
const OPEN_FENCE_RE = /```([a-zA-Z0-9_+-]*)[ \t]*(?:\n([\s\S]*))?$/;
const HR_RE = /^\s*(?:---+|\*\*\*+|___+)\s*$/;
const HEADING_RE = /^(#{1,6})\s+(.+)$/;
const HEADING_START_RE = /^#{1,6}\s+/;
const TABLE_SEP_RE = /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?$/;
const QUOTE_RE = /^>\s?/;
const LIST_ITEM_RE = /^([ \t]*)([-*•◦▪]|\d+\.)\s+(.+)$/;
const INDENTED_CONTINUATION_RE = /^(?: {2,}|\t+)\S/;
const TASK_ITEM_RE = /^\[(x|X| )\]\s+(.+)$/;
const CODE_COLLAPSE_LINE_THRESHOLD = 16;
const FILE_SCHEME_PREFIX_RE = /^file:\/\//;
const TRAILING_SLASH_RE = /\/$/;
const LEADING_PIPE_RE = /^\|/;
const TRAILING_PIPE_RE = /\|$/;
const EDGE_NEWLINES_RE = /^\n+|\n+$/g;
const LEADING_NEWLINES_RE = /^\n+/;
const TRAILING_URL_PUNCT_RE = /[.,!?;:)\]}，。！？；：）】》」』]+$/;
const ALNUM_OR_STAR_RE = /[A-Za-z0-9*]/;
const WHITESPACE_CHAR_RE = /\s/;
const BARE_URL_STOP_RE = /[\s<>()（）【】《》「」『』，。！？；：、]/;

const PLAIN_FENCE_RE = /```(?:[a-zA-Z0-9_+-]+[ \t]*\n)?([\s\S]*?)```/g;
const PLAIN_LINK_RE = /\[([^\]]+)\]\(([^)]+)\)/g;
const PLAIN_HEADING_RE = /^#{1,6}\s+/gm;
const PLAIN_QUOTE_RE = /^>\s?/gm;
const PLAIN_BOLD_RE = /\*\*([^*]+)\*\*/g;
const PLAIN_STRIKE_RE = /~~([^~]+)~~/g;
const PLAIN_CODE_RE = /`([^`\n]+)`/g;
const PLAIN_WS_RE = /\s+/g;

const MAX_INLINE_DEPTH = 4;

export function isFileSchemeUrl(raw: string): boolean {
  return raw.startsWith('file:///') && raw.length > 'file:///'.length;
}

export function extractFileChipLabel(fileUrl: string, explicitLabel?: string): string {
  if (explicitLabel && explicitLabel.trim().length > 0) {
    return explicitLabel.trim();
  }
  const clean = fileUrl.replace(FILE_SCHEME_PREFIX_RE, '');
  try {
    const decoded = decodeURIComponent(clean);
    const segments = decoded.split('/').filter(Boolean);
    if (segments.length >= 2) {
      return `${segments[segments.length - 2]}/${segments[segments.length - 1]}`;
    }
    return segments[segments.length - 1] ?? decoded;
  } catch {
    const segments = clean.split('/').filter(Boolean);
    return segments[segments.length - 1] ?? clean;
  }
}

function formatHttpLinkLabel(url: string, explicitLabel?: string): string {
  if (explicitLabel && explicitLabel.trim().length > 0) {
    return explicitLabel.trim();
  }
  try {
    const parsed = new URL(url);
    const compact = `${parsed.host}${parsed.pathname}${parsed.search}`.replace(
      TRAILING_SLASH_RE,
      '',
    );
    return compact.length > 60 ? `${compact.slice(0, 57)}…` : compact;
  } catch {
    return url.length > 60 ? `${url.slice(0, 57)}…` : url;
  }
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(LEADING_PIPE_RE, '').replace(TRAILING_PIPE_RE, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('-')) {
    return false;
  }
  return TABLE_SEP_RE.test(trimmed);
}

function parseImListItemHeader(line: string): {
  readonly bullet: string;
  readonly text: string;
  readonly indent: number;
  readonly checked?: boolean;
} | null {
  const lm = LIST_ITEM_RE.exec(line);
  if (!lm || !lm[2] || !lm[3]) {
    return null;
  }
  const lead = lm[1] ?? '';
  const rawBullet = lm[2];
  const body = lm[3];
  const spaces = lead.replace(/\t/g, '  ').length;
  let indent = Math.min(3, Math.floor(spaces / 2));
  if (rawBullet === '◦' && indent === 0) {
    indent = 1;
  } else if (rawBullet === '▪' && indent < 2) {
    indent = 2;
  }

  const taskMatch = TASK_ITEM_RE.exec(body);
  if (taskMatch && taskMatch[2]) {
    return {
      bullet: '•',
      text: taskMatch[2],
      indent,
      checked: taskMatch[1]?.toLowerCase() === 'x',
    };
  }

  const bullet =
    rawBullet === '-' || rawBullet === '*'
      ? indent >= 2
        ? '▪'
        : indent === 1
          ? '◦'
          : '•'
      : rawBullet;
  return { bullet, text: body, indent };
}

function isListContinuationLine(line: string): boolean {
  return (
    INDENTED_CONTINUATION_RE.test(line) &&
    !LIST_ITEM_RE.test(line) &&
    !HEADING_START_RE.test(line) &&
    !QUOTE_RE.test(line) &&
    !HR_RE.test(line)
  );
}

/**
 * Splits a non-fenced Markdown text segment into individual raw block strings so
 * completed blocks stay strictly equal (`===`) across 60fps streaming frames and
 * can be frozen behind `React.memo`.
 */
function pushRawTextBlocks(segment: string, out: string[]): void {
  const lines = segment.split('\n');
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? '';
    if (line.trim().length === 0) {
      i += 1;
      continue;
    }

    if (HR_RE.test(line)) {
      out.push(line);
      i += 1;
      continue;
    }

    if (HEADING_RE.test(line)) {
      out.push(line);
      i += 1;
      continue;
    }

    if (
      line.includes('|') &&
      i + 1 < lines.length &&
      isTableSeparatorLine(lines[i + 1] ?? '')
    ) {
      const start = i;
      i += 2;
      while (i < lines.length) {
        const cur = lines[i] ?? '';
        if (cur.trim().length === 0 || !cur.includes('|')) {
          break;
        }
        i += 1;
      }
      out.push(lines.slice(start, i).join('\n'));
      continue;
    }

    if (QUOTE_RE.test(line)) {
      const start = i;
      while (i < lines.length && QUOTE_RE.test(lines[i] ?? '')) {
        i += 1;
      }
      out.push(lines.slice(start, i).join('\n'));
      continue;
    }

    if (LIST_ITEM_RE.test(line)) {
      const start = i;
      i += 1;
      while (i < lines.length) {
        const cur = lines[i] ?? '';
        if (LIST_ITEM_RE.test(cur) || isListContinuationLine(cur)) {
          i += 1;
          continue;
        }
        // Keep separated list items in one list block only when immediately followed by another list item after a single blank line
        if (cur.trim().length === 0 && i + 1 < lines.length && LIST_ITEM_RE.test(lines[i + 1] ?? '')) {
          i += 1;
          continue;
        }
        break;
      }
      out.push(lines.slice(start, i).join('\n'));
      continue;
    }

    const start = i;
    while (i < lines.length) {
      const cur = lines[i] ?? '';
      if (
        cur.trim().length === 0 ||
        HEADING_START_RE.test(cur) ||
        QUOTE_RE.test(cur) ||
        HR_RE.test(cur) ||
        LIST_ITEM_RE.test(cur) ||
        (cur.includes('|') &&
          i + 1 < lines.length &&
          isTableSeparatorLine(lines[i + 1] ?? ''))
      ) {
        break;
      }
      i += 1;
    }
    if (i > start) {
      out.push(lines.slice(start, i).join('\n'));
    }
  }
}

function splitRawMarkdownBlocks(raw: string): readonly string[] {
  if (!raw) return [];
  const normalized = raw.includes('\r') ? raw.replace(CRLF_RE, '\n') : raw;
  const out: string[] = [];
  CLOSED_FENCE_RE.lastIndex = 0;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = CLOSED_FENCE_RE.exec(normalized)) !== null) {
    if (match.index > lastIndex) {
      pushRawTextBlocks(normalized.slice(lastIndex, match.index), out);
    }
    out.push(match[0]);
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < normalized.length) {
    const remaining = normalized.slice(lastIndex);
    const openFence = OPEN_FENCE_RE.exec(remaining);
    if (openFence && openFence.index !== undefined) {
      if (openFence.index > 0) {
        pushRawTextBlocks(remaining.slice(0, openFence.index), out);
      }
      out.push(remaining.slice(openFence.index));
    } else {
      pushRawTextBlocks(remaining, out);
    }
  }

  return out;
}

function parseMarkdownBlocks(raw: string): readonly MarkdownBlock[] {
  const normalized = raw.includes('\r') ? raw.replace(CRLF_RE, '\n') : raw;
  const blocks: MarkdownBlock[] = [];
  CLOSED_FENCE_RE.lastIndex = 0;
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

      // Heading (H1–H6, visual level clamped to 1–3)
      const headingMatch = HEADING_RE.exec(line);
      if (headingMatch && headingMatch[1] && headingMatch[2]) {
        const level = Math.min(3, headingMatch[1].length) as 1 | 2 | 3;
        blocks.push({ kind: 'heading', level, text: headingMatch[2].trim() });
        i += 1;
        continue;
      }

      // Markdown table
      if (
        line.includes('|') &&
        i + 1 < lines.length &&
        isTableSeparatorLine(lines[i + 1] ?? '')
      ) {
        const headers = splitTableRow(line);
        i += 2;
        const rows: string[][] = [];
        while (i < lines.length) {
          const cur = lines[i] ?? '';
          if (cur.trim().length === 0 || !cur.includes('|')) {
            break;
          }
          rows.push(splitTableRow(cur));
          i += 1;
        }
        blocks.push({ kind: 'table', headers, rows });
        continue;
      }

      // Blockquote
      if (QUOTE_RE.test(line)) {
        const quoteLines: string[] = [];
        while (i < lines.length && QUOTE_RE.test(lines[i] ?? '')) {
          quoteLines.push((lines[i] ?? '').replace(QUOTE_RE, ''));
          i += 1;
        }
        blocks.push({ kind: 'quote', lines: quoteLines });
        continue;
      }

      // List (bullet, nested bullet, numbered, task list, with indented continuation lines)
      const firstListItem = parseImListItemHeader(line);
      if (firstListItem) {
        const items: {
          readonly bullet: string;
          readonly text: string;
          readonly indent: number;
          continuations: string[];
          readonly checked?: boolean;
        }[] = [{ ...firstListItem, continuations: [] }];
        i += 1;
        while (i < lines.length) {
          const cur = lines[i] ?? '';
          const parsedItem = parseImListItemHeader(cur);
          if (parsedItem) {
            items.push({ ...parsedItem, continuations: [] });
            i += 1;
            continue;
          }
          if (isListContinuationLine(cur)) {
            items[items.length - 1]?.continuations.push(cur.trim());
            i += 1;
            continue;
          }
          if (
            cur.trim().length === 0 &&
            i + 1 < lines.length &&
            LIST_ITEM_RE.test(lines[i + 1] ?? '')
          ) {
            i += 1;
            continue;
          }
          break;
        }
        blocks.push({
          kind: 'list',
          items: items.map((it) => ({
            bullet: it.bullet,
            text: it.text,
            indent: it.indent,
            ...(it.continuations.length > 0 ? { continuations: it.continuations } : {}),
            ...(it.checked !== undefined ? { checked: it.checked } : {}),
          })),
        });
        continue;
      }

      // Paragraph
      const paraLines: string[] = [];
      while (i < lines.length) {
        const cur = lines[i] ?? '';
        if (
          cur.trim().length === 0 ||
          HEADING_START_RE.test(cur) ||
          QUOTE_RE.test(cur) ||
          HR_RE.test(cur) ||
          LIST_ITEM_RE.test(cur) ||
          (cur.includes('|') &&
            i + 1 < lines.length &&
            isTableSeparatorLine(lines[i + 1] ?? ''))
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

  while ((match = CLOSED_FENCE_RE.exec(normalized)) !== null) {
    if (match.index > lastIndex) {
      pushTextSegment(normalized.slice(lastIndex, match.index));
    }
    const lang = (match[1] ?? '').trim();
    const code = (match[2] ?? '').replace(EDGE_NEWLINES_RE, '');
    blocks.push({ kind: 'code', lang, code });
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < normalized.length) {
    // Handle both multi-line and single-line unclosed streaming code fences cleanly
    const remaining = normalized.slice(lastIndex);
    const openFence = OPEN_FENCE_RE.exec(remaining);
    if (openFence && openFence.index !== undefined) {
      if (openFence.index > 0) {
        pushTextSegment(remaining.slice(0, openFence.index));
      }
      blocks.push({
        kind: 'code',
        lang: (openFence[1] ?? '').trim(),
        code: (openFence[2] ?? '').replace(LEADING_NEWLINES_RE, ''),
      });
    } else {
      pushTextSegment(remaining);
    }
  }

  return blocks;
}

interface InlineOptions {
  readonly onOpenUrl?: (url: string) => void;
  readonly onOpenFileChip?: (fileUrl: string, label: string) => void;
}

function renderFileChip(
  fileUrl: string,
  explicitLabel: string | undefined,
  key: string,
  opts: InlineOptions,
): ReactElement {
  const label = extractFileChipLabel(fileUrl, explicitLabel);
  return (
    <button
      key={key}
      type="button"
      title={fileUrl}
      onClick={() => opts.onOpenFileChip?.(fileUrl, label)}
      className="mx-0.5 inline-flex max-w-full items-center gap-1 rounded-md border border-[var(--sf-border-strong)] bg-sf-elevated px-1.5 py-0.5 align-baseline font-mono text-[11px] font-medium text-sf-text transition hover:bg-sf-accent-soft cursor-pointer"
    >
      <CosmicIcon glyph="stellarVault" size={11} className="shrink-0 text-sf-muted" />
      <span className="truncate max-w-[260px]">{label}</span>
    </button>
  );
}

interface ParsedMarkdownLink {
  readonly label: string;
  readonly href: string;
  readonly endIndex: number;
}

function matchMarkdownLinkAt(text: string, start: number): ParsedMarkdownLink | null {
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

function findSlackAngleTokenEnd(text: string, openIdx: number): number {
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

function renderSlackAngleTokenInIm(
  angleInner: string,
  key: string,
  opts: InlineOptions,
): ReactNode | null {
  const pipeIdx = angleInner.indexOf('|');
  const target = (pipeIdx >= 0 ? angleInner.slice(0, pipeIdx) : angleInner).trim();
  const label = pipeIdx >= 0 ? angleInner.slice(pipeIdx + 1).replace(/\u200b/g, '').trim() : '';

  if (/^@[UW][A-Z0-9]{4,}$/.test(target)) {
    const display = label ? `@${label.replace(/^@/, '')}` : target;
    return (
      <span
        key={key}
        className="inline-block rounded-md bg-sf-accent-soft px-1.5 py-0.5 text-[0.86em] font-medium text-sf-text leading-tight"
      >
        {display}
      </span>
    );
  }
  if (/^#[CGD][A-Z0-9]{4,}$/.test(target)) {
    const display = label ? `#${label.replace(/^#/, '')}` : target;
    return (
      <span
        key={key}
        className="inline-block rounded-md bg-sf-accent-soft px-1.5 py-0.5 text-[0.86em] font-medium text-sf-text leading-tight"
      >
        {display}
      </span>
    );
  }
  if (target === '!here' || target === '!channel' || target === '!everyone') {
    return (
      <span
        key={key}
        className="inline-block rounded-md bg-[var(--sf-amber-soft)] px-1.5 py-0.5 text-[0.86em] font-medium text-sf-amber leading-tight"
      >
        @{target.slice(1)}
      </span>
    );
  }
  if (target.startsWith('!subteam^')) {
    const display = label
      ? label.startsWith('@')
        ? label
        : `@${label}`
      : `@${target.slice('!subteam^'.length)}`;
    return (
      <span
        key={key}
        className="inline-block rounded-md bg-sf-accent-soft px-1.5 py-0.5 text-[0.86em] font-medium text-sf-text leading-tight"
      >
        {display}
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
        {formatHttpLinkLabel(target, label || undefined)}
      </button>
    );
  }
  return null;
}

/**
 * Finds the matching closing emphasis delimiter (`**`, `~~`, or `*`) on the same line
 * while skipping nested inline `` `code` `` spans and `[label](url)` links so delimiters
 * inside code/links never split outer emphasis.
 */
function findClosingEmphasis(text: string, startIdx: number, delim: '**' | '~~' | '*'): number {
  let i = startIdx;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === '\n') {
      return -1;
    }

    // Skip over inline code spans
    if (ch === '`') {
      const codeEnd = findInlineCodeEnd(text, i);
      if (codeEnd !== -1) {
        i = codeEnd + 1;
        continue;
      }
    }

    // Skip over Markdown links
    if (ch === '[') {
      const link = matchMarkdownLinkAt(text, i);
      if (link) {
        i = link.endIndex;
        continue;
      }
    }

    // Skip over Slack angle tokens (<@U...|name>, <https://...|label>)
    if (ch === '<') {
      const angleEnd = findSlackAngleTokenEnd(text, i);
      if (angleEnd !== -1) {
        i = angleEnd + 1;
        continue;
      }
    }

    if (delim === '**') {
      if (ch === '*' && text[i + 1] === '*') {
        // For `***bold italic***`, prefer the trailing `**` so inner `*...*` stays intact
        if (text[i + 2] === '*' && i > startIdx) {
          i += 1;
          continue;
        }
        if (i > startIdx && text.slice(startIdx, i).trim().length > 0) {
          return i;
        }
        return -1;
      }
    } else if (delim === '~~') {
      if (ch === '~' && text[i + 1] === '~') {
        if (i > startIdx && text.slice(startIdx, i).trim().length > 0) {
          return i;
        }
        return -1;
      }
    } else {
      // Single `*` italic closing check
      if (
        ch === '*' &&
        text[i + 1] !== '*' &&
        text[i - 1] !== '*' &&
        i > startIdx &&
        !WHITESPACE_CHAR_RE.test(text[i - 1]!) &&
        (i + 1 >= text.length || !ALNUM_OR_STAR_RE.test(text[i + 1]!))
      ) {
        return i;
      }
    }

    i += 1;
  }
  return -1;
}

function scanBareUrlEnd(text: string, start: number): number {
  let end = start;
  while (end < text.length && !BARE_URL_STOP_RE.test(text[end]!)) {
    end += 1;
  }
  return end;
}

function renderInlineMarkdown(
  line: string,
  keyPrefix: string,
  opts: InlineOptions,
  depth: number = 0,
): ReactNode[] {
  if (!line) return [];
  const nodes: ReactNode[] = [];
  let plainStart = 0;
  let i = 0;
  let idx = 0;

  const flushPlain = (end: number): void => {
    if (end > plainStart) {
      nodes.push(line.slice(plainStart, end));
    }
  };

  while (i < line.length) {
    const ch = line[i]!;

    // 1. Inline code (`code`) — contents are literal (or file:/// chip)
    if (ch === '`') {
      const codeEnd = findInlineCodeEnd(line, i);
      if (codeEnd !== -1) {
        flushPlain(i);
        const inlineCode = line.slice(i + 1, codeEnd);
        if (isFileSchemeUrl(inlineCode.trim())) {
          nodes.push(
            renderFileChip(inlineCode.trim(), undefined, `${keyPrefix}-cf-${idx}`, opts),
          );
        } else {
          nodes.push(
            <code
              key={`${keyPrefix}-c-${idx}`}
              className="rounded-md border border-[var(--sf-border)] bg-[var(--sf-im-code-bg)] px-1.5 py-[1px] font-mono text-[0.86em] text-sf-text"
            >
              {inlineCode}
            </code>,
          );
        }
        idx += 1;
        i = codeEnd + 1;
        plainStart = i;
        continue;
      }
    }

    // 1b. Slack angle-bracket tokens (<@U...|name>, <#C...|ch>, <!here>, <https://...|label>)
    if (ch === '<') {
      const angleEnd = findSlackAngleTokenEnd(line, i);
      if (angleEnd !== -1) {
        const inner = line.slice(i + 1, angleEnd);
        const rendered = renderSlackAngleTokenInIm(inner, `${keyPrefix}-sa-${idx}`, opts);
        if (rendered !== null) {
          flushPlain(i);
          nodes.push(rendered);
          idx += 1;
          i = angleEnd + 1;
          plainStart = i;
          continue;
        }
      }
    }

    // 2. Markdown link [label](url)
    if (ch === '[') {
      const link = matchMarkdownLinkAt(line, i);
      if (link) {
        if (isFileSchemeUrl(link.href)) {
          flushPlain(i);
          nodes.push(renderFileChip(link.href, link.label, `${keyPrefix}-lf-${idx}`, opts));
          idx += 1;
          i = link.endIndex;
          plainStart = i;
          continue;
        }
        if (isSafeHttpUrl(link.href)) {
          flushPlain(i);
          nodes.push(
            <button
              key={`${keyPrefix}-la-${idx}`}
              type="button"
              title={link.href}
              onClick={() => opts.onOpenUrl?.(link.href)}
              className="inline text-left font-medium text-sf-text underline decoration-sf-muted/55 underline-offset-2 transition hover:decoration-sf-text cursor-pointer break-all"
            >
              {formatHttpLinkLabel(link.href, link.label)}
            </button>,
          );
          idx += 1;
          i = link.endIndex;
          plainStart = i;
          continue;
        }
        // Unsafe scheme (e.g. javascript:): keep inert plain text and skip past `)`
        i = link.endIndex;
        continue;
      }
    }

    // 3. Bold (**...**) — supports nested inline code, links, italic, strikethrough
    if (ch === '*' && line[i + 1] === '*' && depth < MAX_INLINE_DEPTH) {
      const closeIdx = findClosingEmphasis(line, i + 2, '**');
      if (closeIdx !== -1) {
        flushPlain(i);
        const inner = line.slice(i + 2, closeIdx);
        nodes.push(
          <strong key={`${keyPrefix}-b-${idx}`} className="font-semibold text-sf-text">
            {renderInlineMarkdown(inner, `${keyPrefix}-b-${idx}`, opts, depth + 1)}
          </strong>,
        );
        idx += 1;
        i = closeIdx + 2;
        plainStart = i;
        continue;
      }
      // Unclosed `**`: skip both asterisks so the second `*` isn't misread as italic
      i += 2;
      continue;
    }

    // 4. Strikethrough (~~...~~) — supports nested inline code & links
    if (ch === '~' && line[i + 1] === '~' && depth < MAX_INLINE_DEPTH) {
      const closeIdx = findClosingEmphasis(line, i + 2, '~~');
      if (closeIdx !== -1) {
        flushPlain(i);
        const inner = line.slice(i + 2, closeIdx);
        nodes.push(
          <del key={`${keyPrefix}-s-${idx}`} className="line-through text-sf-muted">
            {renderInlineMarkdown(inner, `${keyPrefix}-s-${idx}`, opts, depth + 1)}
          </del>,
        );
        idx += 1;
        i = closeIdx + 2;
        plainStart = i;
        continue;
      }
      i += 2;
      continue;
    }

    // 5. Italic (*...*) — supports nested inline code & links
    if (
      ch === '*' &&
      line[i + 1] !== '*' &&
      depth < MAX_INLINE_DEPTH &&
      (i === 0 || !ALNUM_OR_STAR_RE.test(line[i - 1]!)) &&
      i + 1 < line.length &&
      !WHITESPACE_CHAR_RE.test(line[i + 1]!)
    ) {
      const closeIdx = findClosingEmphasis(line, i + 1, '*');
      if (closeIdx !== -1) {
        flushPlain(i);
        const inner = line.slice(i + 1, closeIdx);
        nodes.push(
          <em key={`${keyPrefix}-i-${idx}`} className="italic">
            {renderInlineMarkdown(inner, `${keyPrefix}-i-${idx}`, opts, depth + 1)}
          </em>,
        );
        idx += 1;
        i = closeIdx + 1;
        plainStart = i;
        continue;
      }
    }

    // 6. Bare file:/// URL
    if (ch === 'f' && line.startsWith('file:///', i)) {
      const end = scanBareUrlEnd(line, i);
      const rawUrl = line.slice(i, end);
      const cleaned = rawUrl.replace(TRAILING_URL_PUNCT_RE, '');
      if (isFileSchemeUrl(cleaned)) {
        flushPlain(i);
        nodes.push(renderFileChip(cleaned, undefined, `${keyPrefix}-fc-${idx}`, opts));
        idx += 1;
        i = i + cleaned.length;
        plainStart = i;
        continue;
      }
      i = end;
      continue;
    }

    // 7. Bare http:// or https:// URL
    if (
      ch === 'h' &&
      (line.startsWith('https://', i) || line.startsWith('http://', i))
    ) {
      const end = scanBareUrlEnd(line, i);
      const rawUrl = line.slice(i, end);
      const cleaned = rawUrl.replace(TRAILING_URL_PUNCT_RE, '');
      if (isSafeHttpUrl(cleaned)) {
        flushPlain(i);
        nodes.push(
          <button
            key={`${keyPrefix}-u-${idx}`}
            type="button"
            title={cleaned}
            onClick={() => opts.onOpenUrl?.(cleaned)}
            className="inline text-left font-medium text-sf-text underline decoration-sf-muted/55 underline-offset-2 transition hover:decoration-sf-text cursor-pointer break-all"
          >
            {formatHttpLinkLabel(cleaned)}
          </button>,
        );
        idx += 1;
        i = i + cleaned.length;
        plainStart = i;
        continue;
      }
      i = end;
      continue;
    }

    i += 1;
  }

  flushPlain(line.length);
  return nodes;
}

interface CodeBlockProps {
  readonly lang: string;
  readonly code: string;
  readonly onCopyCode?: (code: string) => void;
}

const ImCodeBlock = memo(function ImCodeBlock({
  lang,
  code,
  onCopyCode,
}: CodeBlockProps): ReactElement {
  const [copied, setCopied] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const lineCount = useMemo(() => (code ? code.split('\n').length : 0), [code]);
  const isCollapsible = lineCount > CODE_COLLAPSE_LINE_THRESHOLD;

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const handleCopy = useCallback((): void => {
    if (onCopyCode) {
      onCopyCode(code);
    } else if (typeof navigator !== 'undefined' && navigator.clipboard) {
      void navigator.clipboard.writeText(code).catch(() => undefined);
    }
    setCopied(true);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => {
      copyTimerRef.current = null;
      setCopied(false);
    }, 1600);
  }, [code, onCopyCode]);

  const handleToggleExpand = useCallback((): void => {
    setExpanded((prev) => !prev);
  }, []);

  return (
    <div className="overflow-hidden rounded-xl border border-[var(--sf-border)] bg-[var(--sf-im-code-bg)]">
      <div className="flex items-center justify-between gap-2 border-b border-[var(--sf-border-subtle)] px-3 py-1.5">
        <span className="inline-flex items-center gap-1.5 font-mono text-[10px] tracking-wider text-sf-muted">
          <span className="uppercase">{lang || 'code'}</span>
          {lineCount > 1 ? (
            <span className="normal-case text-sf-muted/75 sf-tabular">· {lineCount} 行</span>
          ) : null}
        </span>
        <div className="flex items-center gap-1">
          {isCollapsible ? (
            <button
              type="button"
              aria-expanded={expanded}
              onClick={handleToggleExpand}
              className="inline-flex items-center rounded-md px-1.5 py-0.5 text-[10.5px] font-medium text-sf-muted transition hover:bg-sf-accent-soft hover:text-sf-text cursor-pointer"
            >
              {expanded ? '收起代码' : `展开全部 (${lineCount} 行)`}
            </button>
          ) : null}
          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium text-sf-muted transition hover:bg-sf-accent-soft hover:text-sf-text cursor-pointer"
          >
            <CosmicIcon glyph={copied ? 'checkMark' : 'holoCopy'} size={12} />
            <span>{copied ? '已复制' : '复制代码'}</span>
          </button>
        </div>
      </div>
      <div className="relative">
        <pre
          className={`overflow-x-auto px-3 py-2.5 font-mono text-[11.5px] leading-relaxed text-sf-text/90 ${
            isCollapsible && !expanded ? 'max-h-[340px] overflow-y-hidden' : ''
          }`}
        >
          <code>{code}</code>
        </pre>
        {isCollapsible && !expanded ? (
          <div className="absolute inset-x-0 bottom-0 flex items-end justify-center bg-gradient-to-t from-[var(--sf-im-code-bg)] via-[var(--sf-im-code-bg)]/85 to-transparent pb-2 pt-8">
            <button
              type="button"
              onClick={handleToggleExpand}
              className="rounded-full border border-[var(--sf-border-strong)] bg-sf-elevated px-3 py-0.5 text-[11px] font-medium text-sf-text shadow-sm transition hover:bg-sf-accent-soft cursor-pointer"
            >
              展开全部 {lineCount} 行
            </button>
          </div>
        ) : null}
      </div>
    </div>
  );
});

interface BlockSegmentProps {
  readonly raw: string;
  readonly blockIndex: number;
  readonly onOpenUrl?: (url: string) => void;
  readonly onOpenFileChip?: (fileUrl: string, label: string) => void;
  readonly onCopyCode?: (code: string) => void;
}

/**
 * Memoized single-block Markdown renderer. During 60fps streaming, all completed
 * preceding blocks receive an unchanged `raw` string and skip both parsing and reconciliation.
 */
const ImMarkdownBlockSegment = memo(function ImMarkdownBlockSegment({
  raw,
  blockIndex,
  onOpenUrl,
  onOpenFileChip,
  onCopyCode,
}: BlockSegmentProps): ReactElement {
  const blocks = useMemo(() => parseMarkdownBlocks(raw), [raw]);
  const opts = useMemo<InlineOptions>(
    () => ({ onOpenUrl, onOpenFileChip }),
    [onOpenFileChip, onOpenUrl],
  );

  return (
    <>
      {blocks.map((block, subIdx) => {
        const keyBase = `${blockIndex}-${subIdx}`;
        switch (block.kind) {
          case 'code':
            return (
              <ImCodeBlock
                key={`b-${keyBase}`}
                lang={block.lang}
                code={block.code}
                onCopyCode={onCopyCode}
              />
            );

          case 'heading': {
            const cls =
              block.level === 1
                ? 'border-b border-[var(--sf-border-subtle)] pb-1 pt-1.5 text-[16px] font-semibold tracking-tight text-sf-text'
                : block.level === 2
                  ? 'pt-1 text-[14.5px] font-semibold tracking-tight text-sf-text'
                  : 'pt-0.5 text-[13.5px] font-semibold text-sf-text';
            return (
              <p key={`b-${keyBase}`} className={cls}>
                {renderInlineMarkdown(block.text, `h-${keyBase}`, opts)}
              </p>
            );
          }

          case 'hr':
            return <hr key={`b-${keyBase}`} className="border-[var(--sf-border)] my-1.5" />;

          case 'quote':
            return (
              <blockquote
                key={`b-${keyBase}`}
                className="space-y-1 rounded-r-lg border-l-[3px] border-[var(--sf-border-strong)] bg-sf-recessed py-1.5 pl-3 pr-2.5 text-sf-muted"
              >
                {block.lines.map((line, lIdx) => (
                  <p key={`q-${keyBase}-${lIdx}`}>
                    {renderInlineMarkdown(line, `q-${keyBase}-${lIdx}`, opts)}
                  </p>
                ))}
              </blockquote>
            );

          case 'list':
            return (
              <ul key={`b-${keyBase}`} className="space-y-1.5 pl-1">
                {block.items.map((item, lIdx) => (
                  <li
                    key={`li-${keyBase}-${lIdx}`}
                    className="flex items-start gap-2"
                    style={item.indent > 0 ? { paddingLeft: `${item.indent * 16}px` } : undefined}
                  >
                    {item.checked !== undefined ? (
                      <span
                        aria-hidden="true"
                        className={`mt-1 inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border text-[9px] ${
                          item.checked
                            ? 'border-sf-emerald/40 bg-[var(--sf-emerald-soft)] text-sf-emerald'
                            : 'border-[var(--sf-border-strong)] bg-sf-recessed text-transparent'
                        }`}
                      >
                        ✓
                      </span>
                    ) : (
                      <span className="shrink-0 select-none text-sf-muted sf-tabular">
                        {item.bullet}
                      </span>
                    )}
                    <div className="min-w-0 flex-1 space-y-1">
                      <div>{renderInlineMarkdown(item.text, `li-${keyBase}-${lIdx}`, opts)}</div>
                      {item.continuations && item.continuations.length > 0 ? (
                        <div className="space-y-0.5 text-sf-text/90">
                          {item.continuations.map((cont, cIdx) => (
                            <p key={`lic-${keyBase}-${lIdx}-${cIdx}`}>
                              {renderInlineMarkdown(cont, `lic-${keyBase}-${lIdx}-${cIdx}`, opts)}
                            </p>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  </li>
                ))}
              </ul>
            );

          case 'table':
            return (
              <div
                key={`b-${keyBase}`}
                className="overflow-x-auto rounded-xl border border-[var(--sf-border)]"
              >
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-[var(--sf-border)] bg-[var(--sf-im-code-bg)]">
                      {block.headers.map((header, hIdx) => (
                        <th
                          key={`th-${keyBase}-${hIdx}`}
                          className="px-2.5 py-1.5 font-semibold text-sf-text"
                        >
                          {renderInlineMarkdown(header, `th-${keyBase}-${hIdx}`, opts)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {block.rows.map((row, rIdx) => (
                      <tr
                        key={`tr-${keyBase}-${rIdx}`}
                        className="border-b border-[var(--sf-border-subtle)] last:border-b-0"
                      >
                        {block.headers.map((_h, cIdx) => (
                          <td
                            key={`td-${keyBase}-${rIdx}-${cIdx}`}
                            className="px-2.5 py-1.5 text-sf-text/90"
                          >
                            {renderInlineMarkdown(
                              row[cIdx] ?? '',
                              `td-${keyBase}-${rIdx}-${cIdx}`,
                              opts,
                            )}
                          </td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            );

          case 'paragraph':
            return (
              <p key={`b-${keyBase}`}>
                {block.lines.map((line, lIdx) => (
                  <Fragment key={`p-${keyBase}-${lIdx}`}>
                    {lIdx > 0 ? <br /> : null}
                    {renderInlineMarkdown(line, `p-${keyBase}-${lIdx}`, opts)}
                  </Fragment>
                ))}
              </p>
            );
        }
      })}
    </>
  );
});

export function formatImPlainPreview(rawMd: string): string {
  if (!rawMd) {
    return '';
  }
  return rawMd
    .replace(PLAIN_FENCE_RE, (_m, code: string) => {
      const compact = code.trim().replace(PLAIN_WS_RE, ' ');
      return compact ? `[代码: ${compact.slice(0, 42)}]` : '[代码]';
    })
    .replace(
      /<(@[UW][A-Z0-9_]+|#[CGD][A-Z0-9_]+|!subteam\^[A-Z0-9_]+|!(?:here|channel|everyone)|https?:\/\/[^|>\s]+)(?:\|([^>]*))?>/g,
      (_m, target: string, label?: string) => {
        const cleanLabel = (label ?? '').replace(/\u200b/g, '').trim();
        if (target.startsWith('@')) {
          return cleanLabel ? `@${cleanLabel.replace(/^@+/, '')}` : target;
        }
        if (target.startsWith('#')) {
          return cleanLabel ? `#${cleanLabel.replace(/^#+/, '')}` : target;
        }
        if (target.startsWith('!subteam^')) {
          return cleanLabel
            ? cleanLabel.startsWith('@')
              ? cleanLabel
              : `@${cleanLabel}`
            : `@${target.slice('!subteam^'.length)}`;
        }
        if (target === '!here' || target === '!channel' || target === '!everyone') {
          return `@${target.slice(1)}`;
        }
        return cleanLabel || target;
      },
    )
    .replace(PLAIN_LINK_RE, '$1')
    .replace(PLAIN_HEADING_RE, '')
    .replace(PLAIN_QUOTE_RE, '')
    .replace(PLAIN_BOLD_RE, '$1')
    .replace(PLAIN_STRIKE_RE, '$1')
    .replace(PLAIN_CODE_RE, '$1')
    .replace(PLAIN_WS_RE, ' ')
    .trim();
}

export const ImMarkdownContent = memo(function ImMarkdownContent({
  text,
  onOpenUrl,
  onOpenFileChip,
  onCopyCode,
  className = '',
}: ImMarkdownContentProps): ReactElement {
  const rawBlocks = useMemo(() => splitRawMarkdownBlocks(text), [text]);

  if (rawBlocks.length === 0) {
    return <p className={`text-xs italic text-sf-muted ${className}`.trim()}>(无内容)</p>;
  }

  return (
    <div
      className={`space-y-2.5 break-words text-[14px] leading-[1.68] text-sf-text ${className}`.trim()}
    >
      {rawBlocks.map((rawBlock, bIdx) => (
        <ImMarkdownBlockSegment
          key={bIdx}
          blockIndex={bIdx}
          raw={rawBlock}
          onOpenUrl={onOpenUrl}
          onOpenFileChip={onOpenFileChip}
          onCopyCode={onCopyCode}
        />
      ))}
    </div>
  );
});
