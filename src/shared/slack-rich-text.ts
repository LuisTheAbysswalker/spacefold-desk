export type SlackFormatCommand =
  | 'bold'
  | 'italic'
  | 'strike'
  | 'code'
  | 'codeblock'
  | 'quote'
  | 'bullet'
  | 'ordered';

export interface TextEditResult {
  readonly nextText: string;
  readonly selectionStart: number;
  readonly selectionEnd: number;
}

export interface SlackRichTextStyle {
  readonly bold?: true;
  readonly italic?: true;
  readonly strike?: true;
  readonly code?: true;
}

export type SlackRichInlineElement =
  | {
      readonly type: 'text';
      readonly text: string;
      readonly style?: SlackRichTextStyle;
    }
  | {
      readonly type: 'link';
      readonly url: string;
      readonly text?: string;
      readonly style?: SlackRichTextStyle;
    }
  | {
      readonly type: 'user';
      readonly user_id: string;
    }
  | {
      readonly type: 'usergroup';
      readonly usergroup_id: string;
    }
  | {
      readonly type: 'channel';
      readonly channel_id: string;
    }
  | {
      readonly type: 'broadcast';
      readonly range: 'here' | 'channel' | 'everyone';
    }
  | {
      readonly type: 'emoji';
      readonly name: string;
    };

export type SlackRichBlockElement =
  | {
      readonly type: 'rich_text_section';
      readonly elements: readonly SlackRichInlineElement[];
    }
  | {
      readonly type: 'rich_text_quote';
      readonly elements: readonly SlackRichInlineElement[];
    }
  | {
      readonly type: 'rich_text_preformatted';
      readonly elements: readonly [{ readonly type: 'text'; readonly text: string }];
    }
  | {
      readonly type: 'rich_text_list';
      readonly style: 'bullet' | 'ordered';
      readonly indent?: number;
      readonly offset?: number;
      readonly elements: readonly {
        readonly type: 'rich_text_section';
        readonly elements: readonly SlackRichInlineElement[];
      }[];
    };

export interface SlackRichTextBlock {
  readonly type: 'rich_text';
  readonly elements: readonly SlackRichBlockElement[];
}

const MAX_RICH_TEXT_ELEMENTS = 50;

/**
 * Validates and normalizes an external HTTP(S) URL for Slack links.
 * Accepts bare hostnames like `github.com/org/repo` by prepending `https://`,
 * and strictly rejects non-HTTP(S) schemes such as `javascript:` or `data:`.
 */
export function normalizeSafeSlackLinkUrl(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || /\s/.test(trimmed)) {
    return null;
  }
  let candidate = trimmed;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidate)) {
    if (!candidate.includes('.')) {
      return null;
    }
    candidate = `https://${candidate}`;
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

function isStrictHttpUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!/^https?:\/\/\S+$/i.test(trimmed)) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

const STRICT_MAILTO_RE =
  /^mailto:[A-Za-z0-9.!#$%&'*+/=?^_`{}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?:\?[^\s<>|]*)?$/i;

function isStrictMailtoUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!STRICT_MAILTO_RE.test(trimmed)) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'mailto:';
  } catch {
    return false;
  }
}

function isSafeRichLinkUrl(rawUrl: string): boolean {
  return isStrictHttpUrl(rawUrl) || isStrictMailtoUrl(rawUrl);
}

function sanitizeSlackLinkLabel(rawLabel: string): string {
  return rawLabel
    .replace(/[\r\n]+/g, ' ')
    .replace(/[<>|]/g, '')
    .trim();
}

function applyInlineWrap(
  text: string,
  start: number,
  end: number,
  marker: '*' | '_' | '~' | '`',
): TextEditResult {
  const before = text.slice(0, start);
  const selected = text.slice(start, end);
  const after = text.slice(end);

  if (selected.length === 0) {
    const nextText = `${before}${marker}${marker}${after}`;
    const caret = start + marker.length;
    return { nextText, selectionStart: caret, selectionEnd: caret };
  }

  // Case 1: Selected text itself is wrapped in marker (`*hello*`) -> unwrap cleanly
  if (
    selected.length >= marker.length * 2 + 1 &&
    selected.startsWith(marker) &&
    selected.endsWith(marker)
  ) {
    const inner = selected.slice(marker.length, selected.length - marker.length);
    return {
      nextText: `${before}${inner}${after}`,
      selectionStart: start,
      selectionEnd: start + inner.length,
    };
  }

  // Case 2: Surrounding characters immediately outside selection are the marker -> unwrap cleanly
  if (before.endsWith(marker) && after.startsWith(marker)) {
    const nextBefore = before.slice(0, before.length - marker.length);
    const nextAfter = after.slice(marker.length);
    return {
      nextText: `${nextBefore}${selected}${nextAfter}`,
      selectionStart: nextBefore.length,
      selectionEnd: nextBefore.length + selected.length,
    };
  }

  // Keep leading/trailing whitespace outside markers (Slack mrkdwn rejects `* foo *`)
  const leadMatch = selected.match(/^\s*/);
  const trailMatch = selected.match(/\s*$/);
  const leadWs = leadMatch?.[0] ?? '';
  const trailWs = trailMatch?.[0] ?? '';
  const core = selected.slice(leadWs.length, selected.length - trailWs.length);
  if (core.length === 0) {
    const nextText = `${before}${marker}${marker}${after}`;
    const caret = start + marker.length;
    return { nextText, selectionStart: caret, selectionEnd: caret };
  }

  const wrapped = `${leadWs}${marker}${core}${marker}${trailWs}`;
  const innerStart = start + leadWs.length + marker.length;
  return {
    nextText: `${before}${wrapped}${after}`,
    selectionStart: innerStart,
    selectionEnd: innerStart + core.length,
  };
}

function applyCodeBlockWrap(text: string, start: number, end: number): TextEditResult {
  const before = text.slice(0, start);
  const selected = text.slice(start, end);
  const after = text.slice(end);

  // Toggle off if selected text itself is a fenced code block
  const fencedMatch = selected.match(/^```[^\n]*\n?([\s\S]*?)\n?```$/);
  if (fencedMatch) {
    const inner = fencedMatch[1] ?? '';
    return {
      nextText: `${before}${inner}${after}`,
      selectionStart: start,
      selectionEnd: start + inner.length,
    };
  }

  const needLeadingNl = before.length > 0 && !before.endsWith('\n');
  const needTrailingNl = after.length > 0 && !after.startsWith('\n');
  const lead = needLeadingNl ? '\n' : '';
  const trail = needTrailingNl ? '\n' : '';

  if (selected.length === 0) {
    const snippet = `${lead}\`\`\`\n\n\`\`\`${trail}`;
    const caret = start + lead.length + 4; // inside empty line between ```\n and \n```
    return {
      nextText: `${before}${snippet}${after}`,
      selectionStart: caret,
      selectionEnd: caret,
    };
  }

  const cleanSelected = selected.replace(/^\n+|\n+$/g, '');
  const snippet = `${lead}\`\`\`\n${cleanSelected}\n\`\`\`${trail}`;
  const innerStart = start + lead.length + 4;
  return {
    nextText: `${before}${snippet}${after}`,
    selectionStart: innerStart,
    selectionEnd: innerStart + cleanSelected.length,
  };
}

function applyLinePrefixToggle(
  text: string,
  start: number,
  end: number,
  kind: 'quote' | 'bullet' | 'ordered',
): TextEditResult {
  const lineStart = text.lastIndexOf('\n', Math.max(0, start - 1)) + 1;
  const nextNl = text.indexOf('\n', end);
  const lineEnd = nextNl === -1 ? text.length : nextNl;

  const before = text.slice(0, lineStart);
  const block = text.slice(lineStart, lineEnd);
  const after = text.slice(lineEnd);
  const lines = block.split('\n');

  const nonEmptyLines = lines.filter((line) => line.trim().length > 0);
  const targetLines = nonEmptyLines.length > 0 ? nonEmptyLines : lines;

  let transformed: string[];
  if (kind === 'quote') {
    const allQuoted = targetLines.every((line) => /^\s*>\s?/.test(line));
    transformed = lines.map((line) => {
      if (allQuoted) {
        return line.replace(/^(\s*)>\s?/, '$1');
      }
      if (line.trim().length === 0 && nonEmptyLines.length > 0) {
        return line;
      }
      return `> ${line}`;
    });
  } else if (kind === 'bullet') {
    const allBulleted = targetLines.every((line) => /^\s*[-*•]\s+/.test(line));
    transformed = lines.map((line) => {
      if (allBulleted) {
        return line.replace(/^(\s*)[-*•]\s+/, '$1');
      }
      if (line.trim().length === 0 && nonEmptyLines.length > 0) {
        return line;
      }
      const stripped = line.replace(/^(\s*)(?:[-*•]|\d+\.)\s+/, '$1');
      const indentMatch = stripped.match(/^(\s*)/);
      const indent = indentMatch?.[1] ?? '';
      return `${indent}- ${stripped.slice(indent.length)}`;
    });
  } else {
    const allOrdered = targetLines.every((line) => /^\s*\d+\.\s+/.test(line));
    let counter = 1;
    transformed = lines.map((line) => {
      if (allOrdered) {
        return line.replace(/^(\s*)\d+\.\s+/, '$1');
      }
      if (line.trim().length === 0 && nonEmptyLines.length > 0) {
        return line;
      }
      const stripped = line.replace(/^(\s*)(?:[-*•]|\d+\.)\s+/, '$1');
      const indentMatch = stripped.match(/^(\s*)/);
      const indent = indentMatch?.[1] ?? '';
      const prefix = `${indent}${counter}. `;
      counter += 1;
      return `${prefix}${stripped.slice(indent.length)}`;
    });
  }

  const nextBlock = transformed.join('\n');
  const nextText = `${before}${nextBlock}${after}`;

  // For single collapsed cursor on an empty or single line, place caret cleanly at end of line
  if (start === end && lines.length === 1) {
    const caret = lineStart + nextBlock.length;
    return { nextText, selectionStart: caret, selectionEnd: caret };
  }
  return {
    nextText,
    selectionStart: lineStart,
    selectionEnd: lineStart + nextBlock.length,
  };
}

/**
 * Applies a Slack-style rich-text formatting command to the current textarea selection.
 */
export function applySlackFormatCommand(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  command: SlackFormatCommand,
): TextEditResult {
  const start = Math.max(0, Math.min(text.length, selectionStart));
  const end = Math.max(start, Math.min(text.length, selectionEnd));

  switch (command) {
    case 'bold':
      return applyInlineWrap(text, start, end, '*');
    case 'italic':
      return applyInlineWrap(text, start, end, '_');
    case 'strike':
      return applyInlineWrap(text, start, end, '~');
    case 'code':
      return applyInlineWrap(text, start, end, '`');
    case 'codeblock':
      return applyCodeBlockWrap(text, start, end);
    case 'quote':
      return applyLinePrefixToggle(text, start, end, 'quote');
    case 'bullet':
      return applyLinePrefixToggle(text, start, end, 'bullet');
    case 'ordered':
      return applyLinePrefixToggle(text, start, end, 'ordered');
  }
}

/**
 * Inserts a Slack `<url|label>` (or `<url>`) link token at the current selection.
 * Returns null if `rawUrl` is not a safe HTTP(S) URL.
 */
export function applySlackLinkInsert(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  rawUrl: string,
  rawLabel: string,
): TextEditResult | null {
  const safeUrl = normalizeSafeSlackLinkUrl(rawUrl);
  if (!safeUrl) {
    return null;
  }
  const start = Math.max(0, Math.min(text.length, selectionStart));
  const end = Math.max(start, Math.min(text.length, selectionEnd));
  const cleanLabel = sanitizeSlackLinkLabel(rawLabel);
  const token = cleanLabel.length > 0 ? `<${safeUrl}|${cleanLabel}>` : `<${safeUrl}>`;
  const nextText = `${text.slice(0, start)}${token}${text.slice(end)}`;
  const caret = start + token.length;
  return {
    nextText,
    selectionStart: caret,
    selectionEnd: caret,
  };
}

/**
 * Slack Desktop-style Enter auto-continuation for bullet lists, ordered lists, and blockquotes.
 * Pressing Enter on an empty list/quote marker cleanly exits that block.
 * Returns null for ordinary lines so default textarea behavior proceeds unchanged.
 */
export function handleSlackRichEnter(
  text: string,
  selectionStart: number,
  selectionEnd: number,
): TextEditResult | null {
  if (selectionStart !== selectionEnd || selectionStart < 0 || selectionStart > text.length) {
    return null;
  }
  const lineStart = text.lastIndexOf('\n', Math.max(0, selectionStart - 1)) + 1;
  const lineBeforeCaret = text.slice(lineStart, selectionStart);
  const afterCaret = text.slice(selectionStart);
  const nextNl = afterCaret.indexOf('\n');
  const lineAfterCaret = nextNl === -1 ? afterCaret : afterCaret.slice(0, nextNl);

  // Bullet list (`- `, `* `, `• `)
  const bulletMatch = lineBeforeCaret.match(/^(\s*)([-*•])\s(.*)$/);
  if (bulletMatch) {
    const indent = bulletMatch[1] ?? '';
    const marker = bulletMatch[2] ?? '-';
    const contentBefore = bulletMatch[3] ?? '';
    if (contentBefore.trim().length === 0 && lineAfterCaret.trim().length === 0) {
      // Exit bullet list cleanly
      const nextText = `${text.slice(0, lineStart)}${afterCaret}`;
      return { nextText, selectionStart: lineStart, selectionEnd: lineStart };
    }
    const insert = `\n${indent}${marker} `;
    const nextText = `${text.slice(0, selectionStart)}${insert}${afterCaret}`;
    const caret = selectionStart + insert.length;
    return { nextText, selectionStart: caret, selectionEnd: caret };
  }

  // Ordered list (`1. `, `2. `)
  const orderedMatch = lineBeforeCaret.match(/^(\s*)(\d+)\.\s(.*)$/);
  if (orderedMatch) {
    const indent = orderedMatch[1] ?? '';
    const num = Number.parseInt(orderedMatch[2] ?? '1', 10);
    const contentBefore = orderedMatch[3] ?? '';
    if (contentBefore.trim().length === 0 && lineAfterCaret.trim().length === 0) {
      // Exit ordered list cleanly
      const nextText = `${text.slice(0, lineStart)}${afterCaret}`;
      return { nextText, selectionStart: lineStart, selectionEnd: lineStart };
    }
    const nextNum = Number.isFinite(num) ? num + 1 : 2;
    const insert = `\n${indent}${nextNum}. `;
    const nextText = `${text.slice(0, selectionStart)}${insert}${afterCaret}`;
    const caret = selectionStart + insert.length;
    return { nextText, selectionStart: caret, selectionEnd: caret };
  }

  // Blockquote (`> `)
  const quoteMatch = lineBeforeCaret.match(/^(\s*>)\s?(.*)$/);
  if (quoteMatch) {
    const prefix = quoteMatch[1] ?? '>';
    const contentBefore = quoteMatch[2] ?? '';
    if (contentBefore.trim().length === 0 && lineAfterCaret.trim().length === 0) {
      const nextText = `${text.slice(0, lineStart)}${afterCaret}`;
      return { nextText, selectionStart: lineStart, selectionEnd: lineStart };
    }
    const insert = `\n${prefix} `;
    const nextText = `${text.slice(0, selectionStart)}${insert}${afterCaret}`;
    const caret = selectionStart + insert.length;
    return { nextText, selectionStart: caret, selectionEnd: caret };
  }

  return null;
}

/**
 * Slack Desktop-style smart paste: pasting an HTTP(S) URL onto selected single-line text
 * automatically turns it into `<url|selectedText>`. Returns null for normal pastes.
 */
export function handleSlackRichPaste(
  text: string,
  selectionStart: number,
  selectionEnd: number,
  pastedText: string,
): TextEditResult | null {
  if (selectionStart >= selectionEnd || selectionStart < 0 || selectionEnd > text.length) {
    return null;
  }
  const cleanUrl = pastedText.trim();
  if (!isStrictHttpUrl(cleanUrl)) {
    return null;
  }
  const selected = text.slice(selectionStart, selectionEnd);
  if (
    selected.includes('\n') ||
    selected.trim().length === 0 ||
    isStrictHttpUrl(selected) ||
    /^<https?:\/\//i.test(selected.trim())
  ) {
    return null;
  }
  const leadWs = selected.match(/^\s*/)?.[0] ?? '';
  const trailWs = selected.match(/\s*$/)?.[0] ?? '';
  const coreLabel = sanitizeSlackLinkLabel(selected);
  if (!coreLabel) {
    return null;
  }
  const token = `${leadWs}<${cleanUrl}|${coreLabel}>${trailWs}`;
  const nextText = `${text.slice(0, selectionStart)}${token}${text.slice(selectionEnd)}`;
  const caret = selectionStart + token.length;
  return { nextText, selectionStart: caret, selectionEnd: caret };
}

function normalizeInlineMarkdownSegment(segment: string): string {
  // Split out inline `code` and existing Slack `<...>` tokens so they are never modified
  const protectedRe = /(`[^`\n]+`|<[^<>\n]+>)/g;
  const parts = segment.split(protectedRe);

  return parts
    .map((part, idx) => {
      if (idx % 2 === 1) {
        return part;
      }
      return (
        part
          // Markdown links `[label](https://... | mailto:...)` -> Slack `<url|label>`
          .replace(
            /\[([^\]\n]+)\]\(((?:https?:\/\/|mailto:)[^\s)]+)\)/gi,
            (full, label: string, url: string) => {
              if (!isSafeRichLinkUrl(url)) {
                return full;
              }
              const cleanLabel = sanitizeSlackLinkLabel(label);
              return cleanLabel ? `<${url}|${cleanLabel}>` : `<${url}>`;
            },
          )
          // Markdown bold `**text**` -> Slack `*text*`
          .replace(/\*\*([^\s*](?:[^\n*]*?[^\s*])?)\*\*/g, '*$1*')
          // Markdown bold `__text__` -> Slack `*text*` (keep snake_case intact)
          .replace(/(^|[^A-Za-z0-9_])__([^\s_](?:[^\n_]*?[^\s_])?)__(?=$|[^A-Za-z0-9_])/g, '$1*$2*')
          // Markdown strikethrough `~~text~~` -> Slack `~text~`
          .replace(/~~([^\s~](?:[^\n~]*?[^\s~])?)~~/g, '~$1~')
      );
    })
    .join('');
}

function normalizeNonFencedSegment(segment: string): string {
  return segment
    .split('\n')
    .map((line) => {
      // Convert Markdown headings (`# Title`, `## Subtitle`) -> Slack bold line (`*Title*`)
      const headingMatch = line.match(/^\s*#{1,6}\s+(.+?)\s*$/);
      if (headingMatch?.[1]) {
        const inner = normalizeInlineMarkdownSegment(headingMatch[1].replace(/\s+#+\s*$/, '').trim());
        if (inner.length === 0) return line;
        return inner.startsWith('*') && inner.endsWith('*') ? inner : `*${inner}*`;
      }
      return normalizeInlineMarkdownSegment(line);
    })
    .join('\n');
}

/**
 * Normalizes common Markdown syntax (`**bold**`, `~~strike~~`, `[label](url)`, `# Heading`)
 * into canonical Slack `mrkdwn` (`*bold*`, `~strike~`, `<url|label>`, `*Heading*`) while
 * strictly preserving fenced code blocks, inline code, and existing Slack `<...>` tokens.
 */
export function normalizeToSlackMrkdwn(
  rawText: string,
  options: { readonly stripFenceLanguage?: boolean } = {},
): string {
  if (!rawText) {
    return '';
  }
  const normalized = rawText.replace(/\r\n?/g, '\n');
  const fenceRe = /```([a-zA-Z0-9_+-]*)[ \t]*\n?([\s\S]*?)```/g;

  let out = '';
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = fenceRe.exec(normalized)) !== null) {
    if (match.index > lastIndex) {
      out += normalizeNonFencedSegment(normalized.slice(lastIndex, match.index));
    }
    const lang = (match[1] ?? '').trim();
    const codeBody = (match[2] ?? '').replace(/^\n+|\n+$/g, '');
    if (options.stripFenceLanguage) {
      out += `\`\`\`\n${codeBody}\n\`\`\``;
    } else {
      out += lang ? `\`\`\`${lang}\n${codeBody}\n\`\`\`` : `\`\`\`\n${codeBody}\n\`\`\``;
    }
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < normalized.length) {
    out += normalizeNonFencedSegment(normalized.slice(lastIndex));
  }

  return out;
}

/**
 * Returns true when canonical Slack `mrkdwn` contains structural or inline rich formatting
 * that benefits from a native Slack `rich_text` Block Kit payload (lists, quotes, code blocks,
 * inline formatting, or named links).
 */
export function hasRichSlackFormatting(mrkdwnText: string): boolean {
  if (!mrkdwnText) {
    return false;
  }
  if (/```[\s\S]+?```/.test(mrkdwnText)) return true;
  if (/`[^`\n]+`/.test(mrkdwnText)) return true;
  if (/^>\s?/m.test(mrkdwnText)) return true;
  if (/^\s*(?:[-*•]|\d+\.)\s+\S/m.test(mrkdwnText)) return true;
  if (/<https?:\/\/[^|<>\s]+\|[^<>\n]+>/.test(mrkdwnText)) return true;
  if (/<mailto:[^|<>\s]+@[^|<>\s]+(?:\|[^<>\n]+)?>/i.test(mrkdwnText)) return true;
  if (/(^|[^A-Za-z0-9*])\*[^\s*](?:[^\n*]*?[^\s*])?\*(?=$|[^A-Za-z0-9*])/.test(mrkdwnText)) {
    return true;
  }
  if (/(^|[^A-Za-z0-9_])_[^\s_](?:[^\n_]*?[^\s_])?_(?=$|[^A-Za-z0-9_])/.test(mrkdwnText)) {
    return true;
  }
  if (/(^|[^A-Za-z0-9~])~[^\s~](?:[^\n~]*?[^\s~])?~(?=$|[^A-Za-z0-9~])/.test(mrkdwnText)) {
    return true;
  }
  return false;
}

function cleanStyle(style?: SlackRichTextStyle): SlackRichTextStyle | undefined {
  if (!style) return undefined;
  const next: { bold?: true; italic?: true; strike?: true; code?: true } = {};
  if (style.bold) next.bold = true;
  if (style.italic) next.italic = true;
  if (style.strike) next.strike = true;
  if (style.code) next.code = true;
  return Object.keys(next).length > 0 ? next : undefined;
}

function stylesEqual(a?: SlackRichTextStyle, b?: SlackRichTextStyle): boolean {
  return (
    Boolean(a?.bold) === Boolean(b?.bold) &&
    Boolean(a?.italic) === Boolean(b?.italic) &&
    Boolean(a?.strike) === Boolean(b?.strike) &&
    Boolean(a?.code) === Boolean(b?.code)
  );
}

function pushTextElement(
  out: SlackRichInlineElement[],
  text: string,
  style?: SlackRichTextStyle,
): void {
  if (text.length === 0) {
    return;
  }
  const normalizedStyle = cleanStyle(style);
  const last = out[out.length - 1];
  if (last && last.type === 'text' && stylesEqual(last.style, normalizedStyle)) {
    out[out.length - 1] = normalizedStyle
      ? { type: 'text', text: `${last.text}${text}`, style: normalizedStyle }
      : { type: 'text', text: `${last.text}${text}` };
    return;
  }
  out.push(normalizedStyle ? { type: 'text', text, style: normalizedStyle } : { type: 'text', text });
}

function parseStyledPlainRun(
  segment: string,
  out: SlackRichInlineElement[],
  activeStyle: SlackRichTextStyle,
  depth: number,
): void {
  if (segment.length === 0) {
    return;
  }
  if (depth >= 4) {
    pushTextElement(out, segment, activeStyle);
    return;
  }

  // Tokenize bare URLs, *bold*, _italic_, ~strike~, and :emoji: in one pass
  const inlineRe =
    /(https?:\/\/[^\s<>()]+)|(^|[^A-Za-z0-9*])\*([^\s*](?:[^\n*]*?[^\s*])?)\*(?=$|[^A-Za-z0-9*])|(^|[^A-Za-z0-9_])_([^\s_](?:[^\n_]*?[^\s_])?)_(?=$|[^A-Za-z0-9_])|(^|[^A-Za-z0-9~])~([^\s~](?:[^\n~]*?[^\s~])?)~(?=$|[^A-Za-z0-9~])|(^|[^A-Za-z0-9_:]):(\+1|-1|[a-z][a-z0-9_+-]{0,62}):(?=$|[^A-Za-z0-9_:])/g;

  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = inlineRe.exec(segment)) !== null) {
    if (match.index > cursor) {
      pushTextElement(out, segment.slice(cursor, match.index), activeStyle);
    }

    const bareUrl = match[1];
    const boldLead = match[2];
    const boldInner = match[3];
    const italicLead = match[4];
    const italicInner = match[5];
    const strikeLead = match[6];
    const strikeInner = match[7];
    const emojiLead = match[8];
    const emojiName = match[9];

    if (bareUrl) {
      const cleaned = bareUrl.replace(/[.,!?;:)\]}]+$/, '');
      const trailing = bareUrl.slice(cleaned.length);
      if (isStrictHttpUrl(cleaned)) {
        const st = cleanStyle(activeStyle);
        out.push(st ? { type: 'link', url: cleaned, style: st } : { type: 'link', url: cleaned });
        if (trailing) {
          pushTextElement(out, trailing, activeStyle);
        }
      } else {
        pushTextElement(out, bareUrl, activeStyle);
      }
    } else if (boldInner !== undefined) {
      if (boldLead) pushTextElement(out, boldLead, activeStyle);
      parseStyledPlainRun(boldInner, out, { ...activeStyle, bold: true }, depth + 1);
    } else if (italicInner !== undefined) {
      if (italicLead) pushTextElement(out, italicLead, activeStyle);
      parseStyledPlainRun(italicInner, out, { ...activeStyle, italic: true }, depth + 1);
    } else if (strikeInner !== undefined) {
      if (strikeLead) pushTextElement(out, strikeLead, activeStyle);
      parseStyledPlainRun(strikeInner, out, { ...activeStyle, strike: true }, depth + 1);
    } else if (emojiName !== undefined) {
      if (emojiLead) pushTextElement(out, emojiLead, activeStyle);
      out.push({ type: 'emoji', name: emojiName });
    }

    cursor = match.index + match[0].length;
  }

  if (cursor < segment.length) {
    pushTextElement(out, segment.slice(cursor), activeStyle);
  }
}

function parseRichInlineElements(line: string): SlackRichInlineElement[] {
  const out: SlackRichInlineElement[] = [];
  const primaryRe = /`([^`\n]+)`|<([^<>\n]+)>/g;
  let cursor = 0;
  let match: RegExpExecArray | null;

  while ((match = primaryRe.exec(line)) !== null) {
    if (match.index > cursor) {
      parseStyledPlainRun(line.slice(cursor, match.index), out, {}, 0);
    }

    const codeInner = match[1];
    const angleInner = match[2];

    if (codeInner !== undefined) {
      pushTextElement(out, codeInner, { code: true });
    } else if (angleInner !== undefined) {
      const pipeIdx = angleInner.indexOf('|');
      const target = pipeIdx >= 0 ? angleInner.slice(0, pipeIdx) : angleInner;
      const label = pipeIdx >= 0 ? angleInner.slice(pipeIdx + 1) : undefined;

      if (/^@[UW][A-Z0-9_]+$/.test(target)) {
        out.push({ type: 'user', user_id: target.slice(1) });
      } else if (/^!subteam\^[A-Z0-9_]+$/.test(target)) {
        out.push({ type: 'usergroup', usergroup_id: target.slice('!subteam^'.length) });
      } else if (target === '!here') {
        out.push({ type: 'broadcast', range: 'here' });
      } else if (target === '!channel') {
        out.push({ type: 'broadcast', range: 'channel' });
      } else if (target === '!everyone') {
        out.push({ type: 'broadcast', range: 'everyone' });
      } else if (/^#[CG][A-Z0-9_]+$/.test(target)) {
        out.push({ type: 'channel', channel_id: target.slice(1) });
      } else if (isSafeRichLinkUrl(target)) {
        const cleanLabel = label?.trim();
        out.push(
          cleanLabel && cleanLabel.length > 0
            ? { type: 'link', url: target, text: cleanLabel }
            : { type: 'link', url: target },
        );
      } else {
        pushTextElement(out, match[0]);
      }
    }

    cursor = match.index + match[0].length;
  }

  if (cursor < line.length) {
    parseStyledPlainRun(line.slice(cursor), out, {}, 0);
  }

  return out;
}

function parseLinesToInlineElements(lines: readonly string[]): SlackRichInlineElement[] {
  const out: SlackRichInlineElement[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (i > 0) {
      pushTextElement(out, '\n');
    }
    const lineEls = parseRichInlineElements(lines[i] ?? '');
    for (const el of lineEls) {
      if (el.type === 'text') {
        pushTextElement(out, el.text, el.style);
      } else {
        out.push(el);
      }
    }
  }
  return out;
}

function computeIndentLevel(leadingWhitespace: string): number {
  let spaces = 0;
  for (const ch of leadingWhitespace) {
    spaces += ch === '\t' ? 2 : 1;
  }
  return Math.min(8, Math.floor(spaces / 2));
}

function validateRichTextBlock(block: SlackRichTextBlock): boolean {
  if (block.elements.length === 0 || block.elements.length > MAX_RICH_TEXT_ELEMENTS) {
    return false;
  }
  const validInline = (el: SlackRichInlineElement): boolean => {
    if (el.type === 'text') return el.text.length > 0;
    if (el.type === 'link') return isSafeRichLinkUrl(el.url) && (el.text === undefined || el.text.length > 0);
    if (el.type === 'user') return el.user_id.length > 0;
    if (el.type === 'usergroup') return el.usergroup_id.length > 0;
    if (el.type === 'channel') return el.channel_id.length > 0;
    if (el.type === 'emoji') return el.name.length > 0;
    return true;
  };
  for (const el of block.elements) {
    if (el.type === 'rich_text_preformatted') {
      if (el.elements.length !== 1 || el.elements[0].text.length === 0) return false;
    } else if (el.type === 'rich_text_list') {
      if (el.offset !== undefined && (!Number.isInteger(el.offset) || el.offset < 0)) {
        return false;
      }
      if (el.elements.length === 0) return false;
      for (const item of el.elements) {
        if (item.elements.length === 0 || !item.elements.every(validInline)) return false;
      }
    } else {
      if (el.elements.length === 0 || !el.elements.every(validInline)) return false;
    }
  }
  return true;
}

/**
 * Compiles canonical Slack `mrkdwn` into a strictly validated Slack Block Kit `rich_text` block
 * array (`[SlackRichTextBlock]`) so Slack clients render native bullet/ordered lists, quote bars,
 * preformatted code blocks, styled inline runs, links, and mentions.
 *
 * Returns `undefined` for plain unformatted messages or if validation fails (fail-safe fallback
 * to `chat.postMessage`'s `text` payload).
 */
export function buildSlackRichTextBlocks(
  canonicalMrkdwn: string,
): readonly [SlackRichTextBlock] | undefined {
  const normalized = canonicalMrkdwn.replace(/\r\n?/g, '\n').trim();
  if (!normalized || !hasRichSlackFormatting(normalized)) {
    return undefined;
  }

  const blockElements: SlackRichBlockElement[] = [];

  const pushNonFenced = (segment: string): void => {
    const lines = segment.split('\n');
    let i = 0;

    while (i < lines.length) {
      const line = lines[i] ?? '';
      if (line.trim().length === 0) {
        i += 1;
        continue;
      }

      // Quote block (`> ...`)
      if (/^>\s?/.test(line)) {
        const quoteLines: string[] = [];
        while (i < lines.length && /^>\s?/.test(lines[i] ?? '')) {
          quoteLines.push((lines[i] ?? '').replace(/^>\s?/, ''));
          i += 1;
        }
        const quoteEls = parseLinesToInlineElements(quoteLines);
        if (quoteEls.length > 0) {
          blockElements.push({ type: 'rich_text_quote', elements: quoteEls });
        }
        continue;
      }

      // Bullet or ordered list grouped by `(style, indent)` with `offset` for continued ordered lists
      const bulletMatch = line.match(/^(\s*)[-*•]\s+(.+)$/);
      const orderedMatch = !bulletMatch ? line.match(/^(\s*)(\d+)\.\s+(.+)$/) : null;
      if (bulletMatch || orderedMatch) {
        const style: 'bullet' | 'ordered' = bulletMatch ? 'bullet' : 'ordered';
        const indent = computeIndentLevel((bulletMatch?.[1] ?? orderedMatch?.[1]) || '');
        const rawStartNum = orderedMatch ? Number.parseInt(orderedMatch[2] ?? '1', 10) : 1;
        const startNum =
          Number.isSafeInteger(rawStartNum) && rawStartNum >= 1 && rawStartNum <= 10_000
            ? rawStartNum
            : 1;
        const offset = style === 'ordered' && startNum > 1 ? startNum - 1 : undefined;
        const listItems: {
          readonly type: 'rich_text_section';
          readonly elements: readonly SlackRichInlineElement[];
        }[] = [];

        while (i < lines.length) {
          const cur = lines[i] ?? '';
          if (style === 'bullet') {
            const m = cur.match(/^(\s*)[-*•]\s+(.+)$/);
            if (!m || !m[2]) break;
            if (computeIndentLevel(m[1] ?? '') !== indent) break;
            const itemEls = parseRichInlineElements(m[2]);
            if (itemEls.length > 0) {
              listItems.push({ type: 'rich_text_section', elements: itemEls });
            }
          } else {
            const m = cur.match(/^(\s*)(\d+)\.\s+(.+)$/);
            if (!m || !m[3]) break;
            if (computeIndentLevel(m[1] ?? '') !== indent) break;
            const curNum = Number.parseInt(m[2] ?? '1', 10);
            const expectedNum = startNum + listItems.length;
            if (
              listItems.length > 0 &&
              Number.isSafeInteger(curNum) &&
              curNum > 1 &&
              curNum !== expectedNum
            ) {
              // Start a new ordered list block with its own `offset` on explicit numbering jumps
              break;
            }
            const itemEls = parseRichInlineElements(m[3]);
            if (itemEls.length > 0) {
              listItems.push({ type: 'rich_text_section', elements: itemEls });
            }
          }
          i += 1;
        }

        if (listItems.length > 0) {
          blockElements.push({
            type: 'rich_text_list',
            style,
            ...(indent > 0 ? { indent } : {}),
            ...(offset !== undefined ? { offset } : {}),
            elements: listItems,
          });
        }
        continue;
      }

      // Paragraph section — preserve explicit blank lines between consecutive paragraphs
      const isBlockStart = (candidate: string): boolean =>
        /^>\s?/.test(candidate) || /^(\s*)(?:[-*•]|\d+\.)\s+(.+)$/.test(candidate);
      const paraLines: string[] = [];
      while (i < lines.length) {
        const cur = lines[i] ?? '';
        if (isBlockStart(cur)) {
          break;
        }
        if (cur.trim().length === 0) {
          let lookahead = i;
          while (lookahead < lines.length && (lines[lookahead] ?? '').trim().length === 0) {
            lookahead += 1;
          }
          const nextNonBlank = lines[lookahead];
          if (nextNonBlank !== undefined && !isBlockStart(nextNonBlank)) {
            while (i < lookahead) {
              paraLines.push('');
              i += 1;
            }
            continue;
          }
          break;
        }
        paraLines.push(cur);
        i += 1;
      }
      const sectionEls = parseLinesToInlineElements(paraLines);
      if (sectionEls.length > 0) {
        blockElements.push({ type: 'rich_text_section', elements: sectionEls });
      }
    }
  };

  const fenceRe = /```[a-zA-Z0-9_+-]*[ \t]*\n?([\s\S]*?)```/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = fenceRe.exec(normalized)) !== null) {
    if (match.index > lastIndex) {
      pushNonFenced(normalized.slice(lastIndex, match.index));
    }
    const code = (match[1] ?? '').replace(/^\n+|\n+$/g, '');
    if (code.length > 0) {
      blockElements.push({
        type: 'rich_text_preformatted',
        elements: [{ type: 'text', text: code }],
      });
    }
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < normalized.length) {
    pushNonFenced(normalized.slice(lastIndex));
  }

  const block: SlackRichTextBlock = {
    type: 'rich_text',
    elements: blockElements,
  };
  return validateRichTextBlock(block) ? [block] : undefined;
}
