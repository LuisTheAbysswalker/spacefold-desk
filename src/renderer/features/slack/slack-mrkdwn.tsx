import { Fragment, memo, type ReactElement, type ReactNode } from 'react';
import { SLACK_EMOJI_MAP } from '../../../shared/slack-emoji';

function decodeSlackEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function replaceSlackEmojiShortcodes(text: string): string {
  // Drop standalone skin-tone modifier tokens following an emoji
  return text
    .replace(/:skin-tone-[2-6]:/gi, '')
    .replace(/:([a-z0-9_+-]+):/gi, (match, code: string) => {
      const mapped = SLACK_EMOJI_MAP[code.toLowerCase()];
      return mapped ?? match;
    });
}

function isSafeHttpUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

function formatLinkLabel(url: string, explicitLabel?: string): string {
  if (explicitLabel && explicitLabel.trim().length > 0) {
    return decodeSlackEntities(replaceSlackEmojiShortcodes(explicitLabel.trim()));
  }
  try {
    const parsed = new URL(url);
    const compact = `${parsed.host}${parsed.pathname}${parsed.search}`.replace(/\/$/, '');
    return compact.length > 64 ? `${compact.slice(0, 61)}…` : compact;
  } catch {
    return url.length > 64 ? `${url.slice(0, 61)}…` : url;
  }
}

/**
 * Produces a clean single-paragraph plain-text preview for the left todo list card,
 * stripping raw Slack `<url|label>`, `<#C...|name>`, `<!subteam^...|@team>`, entities, and emphasis markers.
 */
export function formatSlackPlainPreview(rawText: string): string {
  if (!rawText) {
    return '';
  }

  let out = rawText
    // Fenced code blocks -> compact inline marker
    .replace(/```(?:[a-zA-Z0-9_-]+)?\s*\n?([\s\S]*?)```/g, (_m, code: string) => {
      const compact = code.trim().replace(/\s+/g, ' ');
      return compact.length > 0 ? `[代码: ${compact.slice(0, 48)}]` : '[代码片段]';
    })
    // Slack angle-bracket tokens
    .replace(/<([^<>]+)>/g, (full, inner: string) => {
      const pipeIdx = inner.indexOf('|');
      const target = pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner;
      const label = pipeIdx >= 0 ? inner.slice(pipeIdx + 1) : undefined;

      if (target.startsWith('@')) {
        return label ? `@${label.replace(/^@/, '')}` : `@${target.slice(1)}`;
      }
      if (target.startsWith('#')) {
        return label ? `#${label.replace(/^#/, '')}` : `#${target.slice(1)}`;
      }
      if (target.startsWith('!')) {
        if (target === '!here') return '@here';
        if (target === '!channel') return '@channel';
        if (target === '!everyone') return '@everyone';
        if (target.startsWith('!subteam^')) {
          const gid = target.slice('!subteam^'.length);
          const cleanLabel = label?.trim();
          if (cleanLabel) {
            return cleanLabel.startsWith('@') ? cleanLabel : `@${cleanLabel}`;
          }
          return gid ? `@${gid}` : '@team';
        }
        if (target.startsWith('!date^')) {
          return label ?? '';
        }
        return label ?? target.slice(1);
      }
      if (target.startsWith('mailto:')) {
        return label ?? target.slice('mailto:'.length);
      }
      if (isSafeHttpUrl(target)) {
        return formatLinkLabel(target, label);
      }
      return full;
    });

  out = decodeSlackEntities(out);
  out = replaceSlackEmojiShortcodes(out);

  // Strip block quotes and emphasis markers gently for compact list preview
  out = out
    .replace(/^>{1,3}\s?/gm, '')
    .replace(/(^|[\s(（【])\*([^*\n]+)\*(?=$|[\s.,!?;:)\]}，。！？；：）])/g, '$1$2')
    .replace(/(^|[\s(（【])~([^~\n]+)~(?=$|[\s.,!?;:)\]}，。！？；：）])/g, '$1$2')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();

  return out;
}

type BlockNode =
  | { readonly kind: 'code'; readonly lang: string; readonly code: string }
  | { readonly kind: 'quote'; readonly lines: readonly string[] }
  | { readonly kind: 'list'; readonly items: readonly { readonly bullet: string; readonly text: string }[] }
  | { readonly kind: 'paragraph'; readonly lines: readonly string[] };

function parseSlackBlocks(raw: string): readonly BlockNode[] {
  const normalized = raw.replace(/\r\n?/g, '\n');
  const blocks: BlockNode[] = [];

  // 1. Split out fenced code blocks first so content inside ```...``` is never mutated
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

      // Multi-line quote `>>>`
      if (/^(?:>>>|&gt;&gt;&gt;)\s?/.test(line)) {
        const quoteLines: string[] = [line.replace(/^(?:>>>|&gt;&gt;&gt;)\s?/, '')];
        i += 1;
        while (i < lines.length) {
          quoteLines.push(lines[i] ?? '');
          i += 1;
        }
        blocks.push({ kind: 'quote', lines: quoteLines });
        continue;
      }

      // Single-line quote `> ` or `&gt; `
      if (/^(?:>|&gt;)(?:\s|$)/.test(line)) {
        const quoteLines: string[] = [];
        while (i < lines.length && /^(?:>|&gt;)(?:\s|$)/.test(lines[i] ?? '')) {
          quoteLines.push((lines[i] ?? '').replace(/^(?:>|&gt;)\s?/, ''));
          i += 1;
        }
        blocks.push({ kind: 'quote', lines: quoteLines });
        continue;
      }

      // Bullet or numbered list
      const listMatch = line.match(/^\s*([-*•]|\d+\.)\s+(.+)$/);
      if (listMatch) {
        const items: { readonly bullet: string; readonly text: string }[] = [];
        while (i < lines.length) {
          const lm = (lines[i] ?? '').match(/^\s*([-*•]|\d+\.)\s+(.+)$/);
          if (!lm || !lm[1] || !lm[2]) break;
          items.push({
            bullet: lm[1] === '-' || lm[1] === '*' ? '•' : lm[1],
            text: lm[2],
          });
          i += 1;
        }
        blocks.push({ kind: 'list', items });
        continue;
      }

      // Normal paragraph lines until blank line / quote / list
      const paraLines: string[] = [];
      while (i < lines.length) {
        const cur = lines[i] ?? '';
        if (
          cur.trim().length === 0 ||
          /^(?:>>>|&gt;&gt;&gt;|>|&gt;)(?:\s|$)/.test(cur) ||
          /^\s*([-*•]|\d+\.)\s+(.+)$/.test(cur)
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
    const code = decodeSlackEntities((match[2] ?? '').replace(/^\n+|\n+$/g, ''));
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
}

function renderEmphasisAndMentions(
  segment: string,
  keyPrefix: string,
  opts: InlineRenderOptions,
): ReactNode[] {
  const decoded = replaceSlackEmojiShortcodes(decodeSlackEntities(segment));
  const nodes: ReactNode[] = [];

  // Single-pass tokenizer for bare URLs, *bold*, _italic_, ~strike~, and @mentions.
  // Supports CJK text immediately adjacent to *bold* / _italic_ / ~strike~ while protecting snake_case & math.
  const tokenRe =
    /(https?:\/\/[^\s<>()]+)|(^|[^A-Za-z0-9*])(\*[^\s*](?:[^\n*]*?[^\s*])?\*)(?=$|[^A-Za-z0-9*])|(^|[^A-Za-z0-9_])(_[^\s_](?:[^\n_]*?[^\s_])?_)(?=$|[^A-Za-z0-9_])|(^|[^A-Za-z0-9~])(~[^\s~](?:[^\n~]*?[^\s~])?~)(?=$|[^A-Za-z0-9~])|(^|[\s(（【,，.。:：])(@[A-Za-z0-9\u4e00-\u9fff._-]{1,36})(?=$|[\s.,!?;:)\]}，。！？；：）])/g;

  let cursor = 0;
  let idx = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRe.exec(decoded)) !== null) {
    if (match.index > cursor) {
      nodes.push(decoded.slice(cursor, match.index));
    }

    const bareUrl = match[1];
    const boldLead = match[2];
    const boldToken = match[3];
    const italicLead = match[4];
    const italicToken = match[5];
    const strikeLead = match[6];
    const strikeToken = match[7];
    const mentionLead = match[8];
    const mentionToken = match[9];

    if (bareUrl) {
      const cleanedUrl = bareUrl.replace(/[.,!?;:)\]}]+$/, '');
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
            {formatLinkLabel(cleanedUrl)}
          </button>,
        );
        if (trailing) {
          nodes.push(trailing);
        }
      } else {
        nodes.push(bareUrl);
      }
    } else if (boldToken) {
      if (boldLead) {
        nodes.push(boldLead);
      }
      nodes.push(
        <strong key={`${keyPrefix}-b-${idx}`} className="font-semibold text-sf-text">
          {boldToken.slice(1, -1)}
        </strong>,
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
    } else if (strikeToken) {
      if (strikeLead) {
        nodes.push(strikeLead);
      }
      nodes.push(
        <del key={`${keyPrefix}-s-${idx}`} className="line-through text-sf-muted">
          {strikeToken.slice(1, -1)}
        </del>,
      );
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
    nodes.push(decoded.slice(cursor));
  }

  return nodes;
}

function renderInlineMrkdwn(
  line: string,
  keyPrefix: string,
  opts: InlineRenderOptions,
): ReactNode[] {
  const nodes: ReactNode[] = [];
  // First tokenize inline `code` and Slack <...> tokens cleanly
  const primaryRe = /`([^`\n]+)`|<([^<>]+)>/g;
  let cursor = 0;
  let idx = 0;
  let match: RegExpExecArray | null;

  while ((match = primaryRe.exec(line)) !== null) {
    if (match.index > cursor) {
      nodes.push(...renderEmphasisAndMentions(line.slice(cursor, match.index), `${keyPrefix}-t-${idx}`, opts));
    }

    const inlineCode = match[1];
    const angleInner = match[2];

    if (inlineCode !== undefined) {
      nodes.push(
        <code
          key={`${keyPrefix}-c-${idx}`}
          className="rounded-md border border-[var(--sf-border-subtle)] bg-sf-recessed px-1.5 py-0.5 font-mono text-[11px] text-sf-text"
        >
          {decodeSlackEntities(inlineCode)}
        </code>,
      );
    } else if (angleInner !== undefined) {
      const pipeIdx = angleInner.indexOf('|');
      const target = pipeIdx >= 0 ? angleInner.slice(0, pipeIdx) : angleInner;
      const label = pipeIdx >= 0 ? angleInner.slice(pipeIdx + 1) : undefined;

      if (target.startsWith('@')) {
        const name = label ? `@${label.replace(/^@/, '')}` : `@${target.slice(1)}`;
        nodes.push(
          <span
            key={`${keyPrefix}-at-${idx}`}
            className="inline-block rounded-md bg-sf-accent-soft px-1.5 py-0.5 text-[11.5px] font-medium text-sf-text leading-tight"
          >
            {decodeSlackEntities(name)}
          </span>,
        );
      } else if (target.startsWith('#')) {
        const ch = label ? `#${label.replace(/^#/, '')}` : `#${target.slice(1)}`;
        nodes.push(
          <span
            key={`${keyPrefix}-ch-${idx}`}
            className="inline-block rounded-md bg-sf-accent-soft px-1.5 py-0.5 text-[11.5px] font-medium text-sf-text leading-tight"
          >
            {decodeSlackEntities(ch)}
          </span>,
        );
      } else if (target.startsWith('!')) {
        const isBroadcast =
          target === '!here' || target === '!channel' || target === '!everyone';
        const subteamId = target.startsWith('!subteam^') ? target.slice('!subteam^'.length) : null;
        const cleanLabel = label?.trim();
        const subteamUnresolved = subteamId !== null && (!cleanLabel || cleanLabel.length === 0);
        const display =
          target === '!here'
            ? '@here'
            : target === '!channel'
              ? '@channel'
              : target === '!everyone'
                ? '@everyone'
                : subteamId !== null
                  ? cleanLabel && cleanLabel.length > 0
                    ? cleanLabel.startsWith('@')
                      ? cleanLabel
                      : `@${cleanLabel}`
                    : subteamId
                      ? `@${subteamId}`
                      : '@team'
                  : cleanLabel ?? target.slice(1);
        nodes.push(
          <span
            key={`${keyPrefix}-sp-${idx}`}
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
          </span>,
        );
      } else if (target.startsWith('mailto:')) {
        const addr = label ?? target.slice('mailto:'.length);
        nodes.push(
          <span
            key={`${keyPrefix}-mail-${idx}`}
            className="font-mono text-[11.5px] text-sf-text underline decoration-sf-muted/45 underline-offset-2"
          >
            {decodeSlackEntities(addr)}
          </span>,
        );
      } else if (isSafeHttpUrl(target)) {
        nodes.push(
          <button
            key={`${keyPrefix}-a-${idx}`}
            type="button"
            title={target}
            onClick={() => opts.onOpenUrl?.(target)}
            className="inline text-left font-medium text-sf-text underline decoration-sf-muted/55 underline-offset-2 transition hover:decoration-sf-text cursor-pointer break-all"
          >
            {formatLinkLabel(target, label)}
          </button>,
        );
      } else {
        nodes.push(decodeSlackEntities(match[0]));
      }
    }

    cursor = match.index + match[0].length;
    idx += 1;
  }

  if (cursor < line.length) {
    nodes.push(...renderEmphasisAndMentions(line.slice(cursor), `${keyPrefix}-tail`, opts));
  }

  return nodes;
}

export interface SlackMessageContentProps {
  readonly text: string;
  readonly onOpenUrl?: (url: string) => void;
  readonly className?: string;
}

/**
 * Renders Slack `mrkdwn` safely into styled monochrome React nodes (zero `dangerouslySetInnerHTML`):
 * code blocks, inline code, blockquotes, bullet/ordered lists, clickable links,
 * `@mentions`, `#channels`, `<!here>`/`<!channel>`, `*bold*`, `_italic_`, `~strike~`, and common `:emoji:`.
 */
export const SlackMessageContent = memo(function SlackMessageContent({
  text,
  onOpenUrl,
  className = '',
}: SlackMessageContentProps): ReactElement {
  const blocks = parseSlackBlocks(text);
  const opts: InlineRenderOptions = { onOpenUrl };

  if (blocks.length === 0) {
    return <p className={`text-sf-muted italic ${className}`.trim()}>(无文本内容)</p>;
  }

  return (
    <div className={`space-y-2 break-words leading-relaxed ${className}`.trim()}>
      {blocks.map((block, bIdx) => {
        switch (block.kind) {
          case 'code':
            return (
              <pre
                key={`b-${bIdx}`}
                className="overflow-x-auto rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed px-3 py-2 font-mono text-[11.5px] leading-relaxed text-sf-text/90"
              >
                <code>{block.code}</code>
              </pre>
            );

          case 'quote':
            return (
              <blockquote
                key={`b-${bIdx}`}
                className="space-y-1 border-l-2 border-[var(--sf-border-strong)] pl-3 text-sf-muted"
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
                  <li key={`li-${bIdx}-${lIdx}`} className="flex items-start gap-2">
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
