import { sliceSafeUtf16 } from '../../shared/constants';
import { normalizeSlackControlSeparators } from '../../shared/slack-plain-preview';

export const MAX_BLOCK_DEPTH = 6;
export const MAX_EXTRACTED_TEXT_LENGTH = 16_000;

export interface SlackMessageTextInput {
  readonly text?: string | null;
  readonly blocks?: unknown;
  readonly attachments?: unknown;
}

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as UnknownRecord)
    : null;
}

function asTrimmedString(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function extractTextObject(value: unknown): string {
  if (typeof value === 'string') {
    return value.trim();
  }
  const rec = asRecord(value);
  if (!rec) {
    return '';
  }
  return asTrimmedString(rec.text);
}

function sanitizeLinkLabel(rawLabel: string): string {
  return rawLabel
    .replace(/[\r\n]+/g, ' ')
    .replace(/[<>|]/g, '')
    .trim();
}

function isSafeLinkScheme(url: string): boolean {
  return /^(?:https?:\/\/|mailto:)/i.test(url);
}

function formatSlackLink(rawUrl: string, rawLabel?: string): string {
  const url = rawUrl.trim().replace(/[\s<>|]+/g, '');
  const label = rawLabel ? sanitizeLinkLabel(rawLabel) : '';
  if (!url) {
    return label;
  }
  if (!isSafeLinkScheme(url)) {
    return label || url;
  }
  return label.length > 0 && label !== url ? `<${url}|${label}>` : `<${url}>`;
}

function formatStyledInlineText(rawText: string, style: unknown): string {
  if (rawText.length === 0) {
    return '';
  }
  const st = asRecord(style);
  if (!st) {
    return rawText;
  }
  const hasBold = st.bold === true;
  const hasItalic = st.italic === true;
  const hasStrike = st.strike === true;
  const hasCode = st.code === true;
  if (!hasBold && !hasItalic && !hasStrike && !hasCode) {
    return rawText;
  }

  const wrapLine = (line: string): string => {
    const match = /^(\s*)([\s\S]*?)(\s*)$/.exec(line);
    const lead = match?.[1] ?? '';
    const core = match?.[2] ?? '';
    const trail = match?.[3] ?? '';
    if (core.length === 0) {
      return line;
    }
    let out = core;
    if (hasCode) {
      out = `\`${out}\``;
    } else {
      if (hasStrike) out = `~${out}~`;
      if (hasItalic) out = `_${out}_`;
      if (hasBold) out = `*${out}*`;
    }
    return `${lead}${out}${trail}`;
  };

  return rawText.includes('\n') ? rawText.split('\n').map(wrapLine).join('\n') : wrapLine(rawText);
}

function renderRichInlineElements(elements: unknown, options: { raw?: boolean } = {}): string {
  if (!Array.isArray(elements) || elements.length === 0) {
    return '';
  }
  const parts: string[] = [];
  let accLen = 0;

  for (const rawEl of elements) {
    if (accLen >= MAX_EXTRACTED_TEXT_LENGTH) {
      break;
    }
    const el = asRecord(rawEl);
    if (!el) {
      continue;
    }
    const type = typeof el.type === 'string' ? el.type : '';
    let rendered = '';

    switch (type) {
      case 'text': {
        if (typeof el.text === 'string') {
          rendered = options.raw ? el.text : formatStyledInlineText(el.text, el.style);
        }
        break;
      }
      case 'link': {
        const url = typeof el.url === 'string' ? el.url : '';
        const label = typeof el.text === 'string' ? el.text : undefined;
        rendered = options.raw ? (label?.trim() || url.trim()) : formatSlackLink(url, label);
        break;
      }
      case 'user': {
        const uid = asTrimmedString(el.user_id);
        if (uid) {
          rendered = `<@${uid}>`;
        }
        break;
      }
      case 'channel': {
        const cid = asTrimmedString(el.channel_id);
        if (cid) {
          rendered = `<#${cid}>`;
        }
        break;
      }
      case 'usergroup': {
        const gid = asTrimmedString(el.usergroup_id);
        if (gid) {
          rendered = `<!subteam^${gid}>`;
        }
        break;
      }
      case 'broadcast': {
        const range = asTrimmedString(el.range);
        if (range) {
          rendered = `<!${range}>`;
        }
        break;
      }
      case 'emoji': {
        const name = asTrimmedString(el.name);
        if (name) {
          rendered = `:${name}:`;
        }
        break;
      }
      case 'date': {
        rendered = asTrimmedString(el.fallback);
        break;
      }
      case 'color': {
        rendered = asTrimmedString(el.value);
        break;
      }
      default: {
        if (typeof el.text === 'string') {
          rendered = el.text;
        }
        break;
      }
    }

    if (rendered.length > 0) {
      parts.push(rendered);
      accLen += rendered.length;
    }
  }

  return sliceSafeUtf16(parts.join(''), MAX_EXTRACTED_TEXT_LENGTH);
}

function renderRichTextList(listEl: UnknownRecord, depth: number): string {
  if (depth > MAX_BLOCK_DEPTH || !Array.isArray(listEl.elements) || listEl.elements.length === 0) {
    return '';
  }
  const indentRaw = listEl.indent;
  const indent =
    typeof indentRaw === 'number' && Number.isFinite(indentRaw) && indentRaw > 0
      ? Math.min(Math.floor(indentRaw), 4)
      : 0;
  const indentPrefix = '  '.repeat(indent);
  const isOrdered = listEl.style === 'ordered';
  const offsetRaw = listEl.offset;
  let itemNum =
    typeof offsetRaw === 'number' && Number.isFinite(offsetRaw) && offsetRaw >= 0
      ? Math.floor(offsetRaw) + 1
      : 1;

  const lines: string[] = [];
  let accLen = 0;

  for (const rawItem of listEl.elements) {
    if (accLen >= MAX_EXTRACTED_TEXT_LENGTH) {
      break;
    }
    const item = asRecord(rawItem);
    if (!item) {
      continue;
    }
    if (item.type === 'rich_text_list') {
      const nested = renderRichTextList(item, depth + 1);
      if (nested.length > 0) {
        lines.push(nested);
        accLen += nested.length + 1;
      }
      continue;
    }
    const rendered = renderRichInlineElements(item.elements).trim();
    if (rendered.length > 0) {
      const prefix = isOrdered ? `${indentPrefix}${itemNum}. ` : `${indentPrefix}• `;
      itemNum += 1;
      const line = `${prefix}${rendered}`;
      lines.push(line);
      accLen += line.length + 1;
    }
  }

  return sliceSafeUtf16(lines.join('\n'), MAX_EXTRACTED_TEXT_LENGTH);
}

function extractRichTextBlock(block: UnknownRecord, depth: number): string {
  if (depth > MAX_BLOCK_DEPTH || !Array.isArray(block.elements) || block.elements.length === 0) {
    return '';
  }
  const sections: string[] = [];
  let accLen = 0;

  for (const rawEl of block.elements) {
    if (accLen >= MAX_EXTRACTED_TEXT_LENGTH) {
      break;
    }
    const el = asRecord(rawEl);
    if (!el) {
      continue;
    }
    const elType = typeof el.type === 'string' ? el.type : '';
    let chunk = '';

    switch (elType) {
      case 'rich_text_section': {
        chunk = renderRichInlineElements(el.elements).trim();
        break;
      }
      case 'rich_text_list': {
        chunk = renderRichTextList(el, depth);
        break;
      }
      case 'rich_text_quote': {
        const quoted = renderRichInlineElements(el.elements).trim();
        if (quoted.length > 0) {
          chunk = quoted
            .split('\n')
            .map((line) => `> ${line}`)
            .join('\n');
        }
        break;
      }
      case 'rich_text_preformatted': {
        const rawCode = renderRichInlineElements(el.elements, { raw: true }).replace(
          /^\n+|\n+$/g,
          '',
        );
        if (rawCode.length > 0) {
          chunk = `\`\`\`\n${rawCode}\n\`\`\``;
        }
        break;
      }
      default: {
        if (Array.isArray(el.elements)) {
          chunk = renderRichInlineElements(el.elements).trim();
        } else {
          chunk = extractTextObject(el);
        }
        break;
      }
    }

    if (chunk.length > 0) {
      sections.push(chunk);
      accLen += chunk.length + 1;
    }
  }

  return sliceSafeUtf16(sections.join('\n'), MAX_EXTRACTED_TEXT_LENGTH);
}

function extractTableBlock(block: UnknownRecord, depth: number): string {
  if (depth > MAX_BLOCK_DEPTH) {
    return '';
  }
  if (Array.isArray(block.rows) && block.rows.length > 0) {
    const rowLines: string[] = [];
    let accLen = 0;

    for (const rawRow of block.rows) {
      if (accLen >= MAX_EXTRACTED_TEXT_LENGTH) {
        break;
      }
      if (!Array.isArray(rawRow)) {
        continue;
      }
      const cells: string[] = [];
      for (const rawCell of rawRow) {
        const cell = asRecord(rawCell);
        if (!cell) {
          const direct = asTrimmedString(rawCell);
          if (direct) cells.push(direct);
          continue;
        }
        let cellText = '';
        if (cell.type === 'rich_text') {
          cellText = extractRichTextBlock(cell, depth + 1);
        } else {
          cellText = extractTextObject(cell) || extractTextObject(cell.text);
        }
        const compact = cellText.replace(/\s*\n\s*/g, ' ').trim();
        if (compact.length > 0) {
          cells.push(compact);
        }
      }
      if (cells.length > 0) {
        const line = cells.join(' | ');
        rowLines.push(line);
        accLen += line.length + 1;
      }
    }

    if (rowLines.length > 0) {
      return sliceSafeUtf16(rowLines.join('\n'), MAX_EXTRACTED_TEXT_LENGTH);
    }
  }

  return extractUnknownBlockFallback(block, depth);
}

function extractContextElements(elements: unknown): string {
  if (!Array.isArray(elements) || elements.length === 0) {
    return '';
  }
  const items: string[] = [];
  let accLen = 0;

  for (const rawEl of elements) {
    if (accLen >= MAX_EXTRACTED_TEXT_LENGTH) {
      break;
    }
    const el = asRecord(rawEl);
    if (!el) {
      continue;
    }
    let text = '';
    if (el.type === 'image') {
      text = asTrimmedString(el.alt_text);
    } else {
      text = extractTextObject(el) || extractTextObject(el.text) || asTrimmedString(el.alt_text);
    }
    if (text.length > 0) {
      items.push(text);
      accLen += text.length + 3;
    }
  }

  return sliceSafeUtf16(items.join(' · '), MAX_EXTRACTED_TEXT_LENGTH);
}

function extractUnknownBlockFallback(block: UnknownRecord, depth: number): string {
  if (depth > MAX_BLOCK_DEPTH) {
    return '';
  }
  const parts: string[] = [];
  const directText = extractTextObject(block.text);
  if (directText.length > 0) {
    parts.push(directText);
  }

  if (Array.isArray(block.fields)) {
    for (const field of block.fields) {
      const ft = extractTextObject(field);
      if (ft.length > 0) {
        parts.push(ft);
      }
    }
  }

  if (Array.isArray(block.child_blocks)) {
    const nested = extractTextFromSlackBlocks(block.child_blocks, depth + 1);
    if (nested.length > 0) {
      parts.push(nested);
    }
  }

  if (Array.isArray(block.blocks)) {
    const nested = extractTextFromSlackBlocks(block.blocks, depth + 1);
    if (nested.length > 0) {
      parts.push(nested);
    }
  }

  if (Array.isArray(block.elements)) {
    const elParts: string[] = [];
    for (const rawEl of block.elements) {
      const el = asRecord(rawEl);
      if (!el) {
        continue;
      }
      const elType = typeof el.type === 'string' ? el.type : '';
      if (
        elType === 'rich_text_section' ||
        elType === 'rich_text_list' ||
        elType === 'rich_text_quote' ||
        elType === 'rich_text_preformatted'
      ) {
        const rich = extractRichTextBlock({ elements: [el] }, depth + 1);
        if (rich.length > 0) {
          elParts.push(rich);
        }
      } else {
        const text =
          extractTextObject(el) || extractTextObject(el.text) || asTrimmedString(el.alt_text);
        if (text.length > 0) {
          elParts.push(text);
        }
      }
    }
    if (elParts.length > 0) {
      parts.push(elParts.join('\n'));
    }
  }

  return sliceSafeUtf16(parts.join('\n'), MAX_EXTRACTED_TEXT_LENGTH);
}

/**
 * Extracts readable Slack mrkdwn text from a Block Kit `blocks` array with bounded
 * recursion depth (`depth <= 6`) and bounded output length (`16,000` chars).
 */
export function extractTextFromSlackBlocks(blocks: unknown, depth: number = 0): string {
  if (depth > MAX_BLOCK_DEPTH || !Array.isArray(blocks) || blocks.length === 0) {
    return '';
  }

  const parts: string[] = [];
  let accLen = 0;

  for (const rawBlock of blocks) {
    if (accLen >= MAX_EXTRACTED_TEXT_LENGTH) {
      break;
    }
    const block = asRecord(rawBlock);
    if (!block) {
      continue;
    }
    const type = typeof block.type === 'string' ? block.type : '';
    let rendered = '';

    switch (type) {
      case 'divider':
      case 'actions':
      case 'input': {
        break;
      }
      case 'header': {
        const headerText = extractTextObject(block.text);
        if (headerText.length > 0) {
          rendered = `*${headerText}*`;
        }
        break;
      }
      case 'section': {
        const sectionParts: string[] = [];
        const mainText = extractTextObject(block.text);
        if (mainText.length > 0) {
          sectionParts.push(mainText);
        }
        if (Array.isArray(block.fields)) {
          for (const field of block.fields) {
            const ft = extractTextObject(field);
            if (ft.length > 0) {
              sectionParts.push(ft);
            }
          }
        }
        rendered = sectionParts.join('\n');
        break;
      }
      case 'context': {
        rendered = extractContextElements(block.elements);
        break;
      }
      case 'container': {
        const headerLines: string[] = [];
        const title = extractTextObject(block.title);
        if (title.length > 0) {
          headerLines.push(`*${title}*`);
        }
        const subtitle = extractTextObject(block.subtitle);
        if (subtitle.length > 0) {
          headerLines.push(subtitle);
        }
        const containerParts: string[] = [];
        if (headerLines.length > 0) {
          containerParts.push(headerLines.join('\n'));
        }
        const directText = extractTextObject(block.text);
        if (directText.length > 0) {
          containerParts.push(directText);
        }
        if (Array.isArray(block.child_blocks)) {
          const childText = extractTextFromSlackBlocks(block.child_blocks, depth + 1);
          if (childText.length > 0) {
            containerParts.push(childText);
          }
        } else if (Array.isArray(block.blocks)) {
          const childText = extractTextFromSlackBlocks(block.blocks, depth + 1);
          if (childText.length > 0) {
            containerParts.push(childText);
          }
        }
        rendered = containerParts.join('\n\n');
        break;
      }
      case 'rich_text': {
        rendered = extractRichTextBlock(block, depth);
        break;
      }
      case 'markdown': {
        rendered = extractTextObject(block.text);
        break;
      }
      case 'table': {
        rendered = extractTableBlock(block, depth);
        break;
      }
      case 'image': {
        rendered = extractTextObject(block.title) || asTrimmedString(block.alt_text);
        break;
      }
      default: {
        rendered = extractUnknownBlockFallback(block, depth);
        break;
      }
    }

    if (rendered.length > 0) {
      parts.push(rendered);
      accLen += rendered.length + 2;
    }
  }

  return sliceSafeUtf16(parts.join('\n\n'), MAX_EXTRACTED_TEXT_LENGTH);
}

/**
 * Extracts readable text from legacy/secondary Slack `attachments` arrays.
 * Uses `fallback` only when `pretext`, `title`, `text`, `fields`, and nested `blocks` yield nothing.
 */
export function extractTextFromSlackAttachments(attachments: unknown, depth: number = 0): string {
  if (depth > MAX_BLOCK_DEPTH || !Array.isArray(attachments) || attachments.length === 0) {
    return '';
  }

  const attachmentChunks: string[] = [];
  let accLen = 0;

  for (const rawAtt of attachments) {
    if (accLen >= MAX_EXTRACTED_TEXT_LENGTH) {
      break;
    }
    const att = asRecord(rawAtt);
    if (!att) {
      continue;
    }

    const parts: string[] = [];

    const pretext = asTrimmedString(att.pretext);
    if (pretext.length > 0) {
      parts.push(pretext);
    }

    const title = asTrimmedString(att.title);
    const titleLink = asTrimmedString(att.title_link);
    if (title.length > 0) {
      parts.push(titleLink.length > 0 ? formatSlackLink(titleLink, title) : `*${title}*`);
    }

    const text = asTrimmedString(att.text);
    if (text.length > 0) {
      parts.push(text);
    }

    if (Array.isArray(att.fields)) {
      const fieldLines: string[] = [];
      for (const rawField of att.fields) {
        const field = asRecord(rawField);
        if (!field) {
          continue;
        }
        const fTitle = asTrimmedString(field.title);
        const fValue = asTrimmedString(field.value);
        if (fTitle.length > 0 && fValue.length > 0) {
          fieldLines.push(`${fTitle}: ${fValue}`);
        } else if (fTitle.length > 0) {
          fieldLines.push(fTitle);
        } else if (fValue.length > 0) {
          fieldLines.push(fValue);
        }
      }
      if (fieldLines.length > 0) {
        parts.push(fieldLines.join('\n'));
      }
    }

    if (Array.isArray(att.blocks)) {
      const blockText = extractTextFromSlackBlocks(att.blocks, depth + 1);
      if (blockText.length > 0) {
        parts.push(blockText);
      }
    }

    if (parts.length === 0) {
      const fallback = asTrimmedString(att.fallback);
      if (fallback.length > 0) {
        parts.push(fallback);
      }
    }

    if (parts.length > 0) {
      const chunk = parts.join('\n');
      attachmentChunks.push(chunk);
      accLen += chunk.length + 2;
    }
  }

  return sliceSafeUtf16(attachmentChunks.join('\n\n'), MAX_EXTRACTED_TEXT_LENGTH);
}

/**
 * Extracts message text from a raw Slack message object:
 * - Preserves `raw.text` verbatim whenever `raw.text?.trim()` is non-empty.
 * - Otherwise extracts text from `blocks` and `attachments`, joining non-empty parts with `\n\n`.
 */
export function extractSlackMessageText(raw: SlackMessageTextInput | null | undefined): string {
  if (!raw) {
    return '';
  }
  if (typeof raw.text === 'string' && raw.text.trim().length > 0) {
    return normalizeSlackControlSeparators(raw.text, '\n\n');
  }

  const parts: string[] = [];
  const blockText = extractTextFromSlackBlocks(raw.blocks);
  if (blockText.length > 0) {
    parts.push(blockText);
  }
  const attachmentText = extractTextFromSlackAttachments(raw.attachments);
  if (attachmentText.length > 0) {
    parts.push(attachmentText);
  }
  return sliceSafeUtf16(
    normalizeSlackControlSeparators(parts.join('\n\n'), '\n\n'),
    MAX_EXTRACTED_TEXT_LENGTH,
  );
}
