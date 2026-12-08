import { Fragment, memo, useCallback, useState, type ReactElement, type ReactNode } from 'react';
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
        readonly checked?: boolean;
      }[];
    }
  | {
      readonly kind: 'table';
      readonly headers: readonly string[];
      readonly rows: readonly (readonly string[])[];
    }
  | { readonly kind: 'paragraph'; readonly lines: readonly string[] };

function isSafeHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function isFileSchemeUrl(raw: string): boolean {
  return raw.startsWith('file:///') && raw.length > 'file:///'.length;
}

export function extractFileChipLabel(fileUrl: string, explicitLabel?: string): string {
  if (explicitLabel && explicitLabel.trim().length > 0) {
    return explicitLabel.trim();
  }
  const clean = fileUrl.replace(/^file:\/\//, '');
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
    const compact = `${parsed.host}${parsed.pathname}${parsed.search}`.replace(/\/$/, '');
    return compact.length > 60 ? `${compact.slice(0, 57)}…` : compact;
  } catch {
    return url.length > 60 ? `${url.slice(0, 57)}…` : url;
  }
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split('|').map((cell) => cell.trim());
}

function isTableSeparatorLine(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes('-')) {
    return false;
  }
  return /^\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?$/.test(trimmed);
}

function parseMarkdownBlocks(raw: string): readonly MarkdownBlock[] {
  const normalized = raw.replace(/\r\n?/g, '\n');
  const blocks: MarkdownBlock[] = [];
  const fenceRe = /```([a-zA-Z0-9_+-]*)[ \t]*\n?([\s\S]*?)```/g;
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
      if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
        blocks.push({ kind: 'hr' });
        i += 1;
        continue;
      }

      // Heading
      const headingMatch = line.match(/^(#{1,3})\s+(.+)$/);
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
      if (/^>\s?/.test(line)) {
        const quoteLines: string[] = [];
        while (i < lines.length && /^>\s?/.test(lines[i] ?? '')) {
          quoteLines.push((lines[i] ?? '').replace(/^>\s?/, ''));
          i += 1;
        }
        blocks.push({ kind: 'quote', lines: quoteLines });
        continue;
      }

      // List (bullet, numbered, or task list)
      const listMatch = line.match(/^\s*([-*•]|\d+\.)\s+(.+)$/);
      if (listMatch) {
        const items: {
          readonly bullet: string;
          readonly text: string;
          readonly checked?: boolean;
        }[] = [];
        while (i < lines.length) {
          const lm = (lines[i] ?? '').match(/^\s*([-*•]|\d+\.)\s+(.+)$/);
          if (!lm || !lm[1] || !lm[2]) {
            break;
          }
          const taskMatch = lm[2].match(/^\[(x|X| )\]\s+(.+)$/);
          if (taskMatch && taskMatch[2]) {
            items.push({
              bullet: '•',
              text: taskMatch[2],
              checked: taskMatch[1]?.toLowerCase() === 'x',
            });
          } else {
            items.push({
              bullet: lm[1] === '-' || lm[1] === '*' ? '•' : lm[1],
              text: lm[2],
            });
          }
          i += 1;
        }
        blocks.push({ kind: 'list', items });
        continue;
      }

      // Paragraph
      const paraLines: string[] = [];
      while (i < lines.length) {
        const cur = lines[i] ?? '';
        if (
          cur.trim().length === 0 ||
          /^#{1,3}\s+/.test(cur) ||
          /^>\s?/.test(cur) ||
          /^\s*(?:---+|\*\*\*+|___+)\s*$/.test(cur) ||
          /^\s*([-*•]|\d+\.)\s+(.+)$/.test(cur) ||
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

  while ((match = fenceRe.exec(normalized)) !== null) {
    if (match.index > lastIndex) {
      pushTextSegment(normalized.slice(lastIndex, match.index));
    }
    const lang = (match[1] ?? '').trim();
    const code = (match[2] ?? '').replace(/^\n+|\n+$/g, '');
    blocks.push({ kind: 'code', lang, code });
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < normalized.length) {
    // Handle an unclosed streaming code fence gracefully
    const remaining = normalized.slice(lastIndex);
    const openFence = remaining.match(/```([a-zA-Z0-9_+-]*)[ \t]*\n([\s\S]*)$/);
    if (openFence && openFence.index !== undefined) {
      if (openFence.index > 0) {
        pushTextSegment(remaining.slice(0, openFence.index));
      }
      blocks.push({
        kind: 'code',
        lang: (openFence[1] ?? '').trim(),
        code: (openFence[2] ?? '').replace(/^\n+/, ''),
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

function renderInlineEmphasis(
  segment: string,
  keyPrefix: string,
  opts: InlineOptions,
): ReactNode[] {
  const nodes: ReactNode[] = [];
  const tokenRe =
    /(file:\/\/\/[^\s<>()]+)|(https?:\/\/[^\s<>()]+)|(\*\*[^\n*]+?\*\*)|(~~[^\n~]+?~~)|(^|[^A-Za-z0-9*])(\*[^\s*](?:[^\n*]*?[^\s*])?\*)(?=$|[^A-Za-z0-9*])/g;

  let cursor = 0;
  let idx = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRe.exec(segment)) !== null) {
    if (match.index > cursor) {
      nodes.push(segment.slice(cursor, match.index));
    }

    const bareFile = match[1];
    const bareUrl = match[2];
    const boldToken = match[3];
    const strikeToken = match[4];
    const italicLead = match[5];
    const italicToken = match[6];

    if (bareFile) {
      const cleaned = bareFile.replace(/[.,!?;:)\]}]+$/, '');
      const trailing = bareFile.slice(cleaned.length);
      if (isFileSchemeUrl(cleaned)) {
        nodes.push(renderFileChip(cleaned, undefined, `${keyPrefix}-fc-${idx}`, opts));
        if (trailing) {
          nodes.push(trailing);
        }
      } else {
        nodes.push(bareFile);
      }
    } else if (bareUrl) {
      const cleaned = bareUrl.replace(/[.,!?;:)\]}]+$/, '');
      const trailing = bareUrl.slice(cleaned.length);
      if (isSafeHttpUrl(cleaned)) {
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
        if (trailing) {
          nodes.push(trailing);
        }
      } else {
        nodes.push(bareUrl);
      }
    } else if (boldToken) {
      nodes.push(
        <strong key={`${keyPrefix}-b-${idx}`} className="font-semibold text-sf-text">
          {boldToken.slice(2, -2)}
        </strong>,
      );
    } else if (strikeToken) {
      nodes.push(
        <del key={`${keyPrefix}-s-${idx}`} className="line-through text-sf-muted">
          {strikeToken.slice(2, -2)}
        </del>,
      );
    } else if (italicToken) {
      if (italicLead) {
        nodes.push(italicLead);
      }
      nodes.push(
        <em key={`${keyPrefix}-i-${idx}`} className="italic">
          {italicToken.slice(1, -1)}
        </em>,
      );
    }

    cursor = match.index + match[0].length;
    idx += 1;
  }

  if (cursor < segment.length) {
    nodes.push(segment.slice(cursor));
  }

  return nodes;
}

function renderInlineMarkdown(
  line: string,
  keyPrefix: string,
  opts: InlineOptions,
): ReactNode[] {
  const nodes: ReactNode[] = [];
  // Primary pass: inline `code` and Markdown links [label](url)
  const primaryRe = /`([^`\n]+)`|\[([^\]]+)\]\(([^)\s]+)\)/g;
  let cursor = 0;
  let idx = 0;
  let match: RegExpExecArray | null;

  while ((match = primaryRe.exec(line)) !== null) {
    if (match.index > cursor) {
      nodes.push(
        ...renderInlineEmphasis(line.slice(cursor, match.index), `${keyPrefix}-t-${idx}`, opts),
      );
    }

    const inlineCode = match[1];
    const linkLabel = match[2];
    const linkHref = match[3];

    if (inlineCode !== undefined) {
      if (isFileSchemeUrl(inlineCode.trim())) {
        nodes.push(
          renderFileChip(inlineCode.trim(), undefined, `${keyPrefix}-cf-${idx}`, opts),
        );
      } else {
        nodes.push(
          <code
            key={`${keyPrefix}-c-${idx}`}
            className="rounded-md border border-[var(--sf-border-subtle)] bg-sf-recessed px-1.5 py-0.5 font-mono text-[11px] text-sf-text"
          >
            {inlineCode}
          </code>,
        );
      }
    } else if (linkLabel !== undefined && linkHref !== undefined) {
      if (isFileSchemeUrl(linkHref)) {
        nodes.push(renderFileChip(linkHref, linkLabel, `${keyPrefix}-lf-${idx}`, opts));
      } else if (isSafeHttpUrl(linkHref)) {
        nodes.push(
          <button
            key={`${keyPrefix}-la-${idx}`}
            type="button"
            title={linkHref}
            onClick={() => opts.onOpenUrl?.(linkHref)}
            className="inline text-left font-medium text-sf-text underline decoration-sf-muted/55 underline-offset-2 transition hover:decoration-sf-text cursor-pointer break-all"
          >
            {formatHttpLinkLabel(linkHref, linkLabel)}
          </button>,
        );
      } else {
        nodes.push(match[0]);
      }
    }

    cursor = match.index + match[0].length;
    idx += 1;
  }

  if (cursor < line.length) {
    nodes.push(...renderInlineEmphasis(line.slice(cursor), `${keyPrefix}-tail`, opts));
  }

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

  const handleCopy = useCallback((): void => {
    if (onCopyCode) {
      onCopyCode(code);
    } else if (typeof navigator !== 'undefined' && navigator.clipboard) {
      void navigator.clipboard.writeText(code).catch(() => undefined);
    }
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  }, [code, onCopyCode]);

  return (
    <div className="overflow-hidden rounded-xl border border-[var(--sf-border)] bg-sf-recessed">
      <div className="flex items-center justify-between gap-2 border-b border-[var(--sf-border-subtle)] px-3 py-1.5">
        <span className="font-mono text-[10px] uppercase tracking-wider text-sf-muted">
          {lang || 'code'}
        </span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium text-sf-muted transition hover:bg-sf-accent-soft hover:text-sf-text cursor-pointer"
        >
          <CosmicIcon glyph={copied ? 'checkMark' : 'holoCopy'} size={12} />
          <span>{copied ? '已复制' : '复制代码'}</span>
        </button>
      </div>
      <pre className="overflow-x-auto px-3 py-2.5 font-mono text-[11.5px] leading-relaxed text-sf-text/90">
        <code>{code}</code>
      </pre>
    </div>
  );
});

export function formatImPlainPreview(rawMd: string): string {
  if (!rawMd) {
    return '';
  }
  return rawMd
    .replace(/```(?:[a-zA-Z0-9_+-]+)?\s*\n?([\s\S]*?)```/g, (_m, code: string) => {
      const compact = code.trim().replace(/\s+/g, ' ');
      return compact ? `[代码: ${compact.slice(0, 42)}]` : '[代码]';
    })
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '$1')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>\s?/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

export const ImMarkdownContent = memo(function ImMarkdownContent({
  text,
  onOpenUrl,
  onOpenFileChip,
  onCopyCode,
  className = '',
}: ImMarkdownContentProps): ReactElement {
  const blocks = parseMarkdownBlocks(text);
  const opts: InlineOptions = { onOpenUrl, onOpenFileChip };

  if (blocks.length === 0) {
    return <p className={`text-xs italic text-sf-muted ${className}`.trim()}>(无内容)</p>;
  }

  return (
    <div className={`space-y-2.5 break-words text-[14px] leading-[1.68] text-sf-text ${className}`.trim()}>
      {blocks.map((block, bIdx) => {
        switch (block.kind) {
          case 'code':
            return (
              <ImCodeBlock
                key={`b-${bIdx}`}
                lang={block.lang}
                code={block.code}
                onCopyCode={onCopyCode}
              />
            );

          case 'heading': {
            const cls =
              block.level === 1
                ? 'text-[16px] font-semibold tracking-tight text-sf-text pt-1'
                : block.level === 2
                  ? 'text-[15px] font-semibold tracking-tight text-sf-text pt-0.5'
                  : 'text-[14px] font-semibold text-sf-text';
            return (
              <p key={`b-${bIdx}`} className={cls}>
                {renderInlineMarkdown(block.text, `h-${bIdx}`, opts)}
              </p>
            );
          }

          case 'hr':
            return <hr key={`b-${bIdx}`} className="border-[var(--sf-border)] my-1.5" />;

          case 'quote':
            return (
              <blockquote
                key={`b-${bIdx}`}
                className="space-y-1 border-l-2 border-[var(--sf-border-strong)] pl-3 text-sf-muted"
              >
                {block.lines.map((line, lIdx) => (
                  <p key={`q-${bIdx}-${lIdx}`}>
                    {renderInlineMarkdown(line, `q-${bIdx}-${lIdx}`, opts)}
                  </p>
                ))}
              </blockquote>
            );

          case 'list':
            return (
              <ul key={`b-${bIdx}`} className="space-y-1.5 pl-1">
                {block.items.map((item, lIdx) => (
                  <li key={`li-${bIdx}-${lIdx}`} className="flex items-start gap-2">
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
                    <span className="min-w-0 flex-1">
                      {renderInlineMarkdown(item.text, `li-${bIdx}-${lIdx}`, opts)}
                    </span>
                  </li>
                ))}
              </ul>
            );

          case 'table':
            return (
              <div
                key={`b-${bIdx}`}
                className="overflow-x-auto rounded-xl border border-[var(--sf-border)]"
              >
                <table className="w-full border-collapse text-left text-xs">
                  <thead>
                    <tr className="border-b border-[var(--sf-border)] bg-sf-recessed">
                      {block.headers.map((header, hIdx) => (
                        <th key={`th-${bIdx}-${hIdx}`} className="px-2.5 py-1.5 font-semibold text-sf-text">
                          {renderInlineMarkdown(header, `th-${bIdx}-${hIdx}`, opts)}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {block.rows.map((row, rIdx) => (
                      <tr
                        key={`tr-${bIdx}-${rIdx}`}
                        className="border-b border-[var(--sf-border-subtle)] last:border-b-0"
                      >
                        {block.headers.map((_h, cIdx) => (
                          <td key={`td-${bIdx}-${rIdx}-${cIdx}`} className="px-2.5 py-1.5 text-sf-text/90">
                            {renderInlineMarkdown(row[cIdx] ?? '', `td-${bIdx}-${rIdx}-${cIdx}`, opts)}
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
              <p key={`b-${bIdx}`}>
                {block.lines.map((line, lIdx) => (
                  <Fragment key={`p-${bIdx}-${lIdx}`}>
                    {lIdx > 0 ? <br /> : null}
                    {renderInlineMarkdown(line, `p-${bIdx}-${lIdx}`, opts)}
                  </Fragment>
                ))}
              </p>
            );
        }
      })}
    </div>
  );
});
