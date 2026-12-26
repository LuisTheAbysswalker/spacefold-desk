import { SLACK_EMOJI_MAP } from './slack-emoji';
import { isSafeHttpUrl } from './url-utils';

export function decodeSlackEntities(text: string): string {
  if (!text.includes('&')) {
    return text;
  }
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

export function replaceSlackEmojiShortcodes(text: string): string {
  if (!text.includes(':')) {
    return text;
  }
  // Drop standalone skin-tone modifier tokens following an emoji
  return text
    .replace(/:skin-tone-[2-6]:/gi, '')
    .replace(/:([a-z0-9_+-]+):/gi, (match, code: string) => {
      const mapped = SLACK_EMOJI_MAP[code.toLowerCase()];
      return mapped ?? match;
    });
}

export function formatSlackLinkLabel(url: string, explicitLabel?: string): string {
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
 * Replaces ONLY explicitly enriched Slack mention/subteam/channel tokens that carry a `|label`
 * (e.g. `<@U0CEV58BZL3|troy-agent>` -> `@troy-agent`) inside code blocks or inline code spans,
 * leaving normal code syntax (`a < b && c > d`, `Array<T>`, `<div>`, bare `<@UID>`) untouched.
 */
export function formatEnrichedSlackTagsInCode(code: string): string {
  if (!code.includes('<') || !code.includes('|')) {
    return code;
  }
  return code
    .replace(/<@[UW][A-Z0-9_]+\|([^<>\n|]+)>/g, (full, label: string) => {
      const clean = decodeSlackEntities(label).trim().replace(/^@+/, '');
      return clean.length > 0 ? `@${clean}` : full;
    })
    .replace(/<!subteam\^[A-Z0-9_]+\|([^<>\n|]+)>/g, (full, label: string) => {
      const clean = decodeSlackEntities(label).trim().replace(/^@+/, '');
      return clean.length > 0 ? `@${clean}` : full;
    })
    .replace(/<#[CG][A-Z0-9_]+\|([^<>\n|]+)>/g, (full, label: string) => {
      const clean = decodeSlackEntities(label).trim().replace(/^#+/, '');
      return clean.length > 0 ? `#${clean}` : full;
    });
}

/**
 * Normalizes invisible Private Use Area control separators that Slack `search.messages`
 * injects when flattening Block Kit sections (notably `\uE005` -> paragraph break / divider)
 * and strips any stray `U+E000..U+E007` highlight markers so tofu boxes never leak into UI.
 */
export function normalizeSlackControlSeparators(
  text: string,
  sectionSeparator: string = '\n\n',
): string {
  if (!/[\uE000-\uE007]/.test(text)) {
    return text;
  }
  return text
    .replace(/[ \t]*\uE005[ \t]*/g, sectionSeparator)
    .replace(/[\uE000-\uE007]/g, '');
}

/**
 * Produces a clean single-paragraph plain-text preview for todo cards and desktop notifications,
 * stripping raw Slack `<url|label>`, `<@U...|name>`, `<#C...|name>`, `<!subteam^...|@team>`,
 * `<tel:...|num>`, `\uE005` section dividers, entities, and emphasis markers.
 */
export function formatSlackPlainPreview(rawText: string): string {
  if (!rawText) {
    return '';
  }

  let out = normalizeSlackControlSeparators(rawText, ' · ')
    // Fenced code blocks -> compact inline marker (only consume lang when followed by newline;
    // clean enriched Slack tags BEFORE slicing)
    .replace(/```(?:[a-zA-Z0-9_+-]+[ \t]*\n)?([\s\S]*?)```/g, (_m, code: string) => {
      const readable = formatEnrichedSlackTagsInCode(code);
      const compact = readable.trim().replace(/\s+/g, ' ');
      return compact.length > 0 ? `[代码: ${compact.slice(0, 48)}]` : '[代码片段]';
    })
    // Slack angle-bracket tokens
    .replace(/<([^<>]+)>/g, (full, inner: string) => {
      const pipeIdx = inner.indexOf('|');
      const target = pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner;
      const label = pipeIdx >= 0 ? inner.slice(pipeIdx + 1) : undefined;
      const cleanLabel = label?.trim();

      if (target.startsWith('@')) {
        return cleanLabel ? `@${cleanLabel.replace(/^@/, '')}` : `@${target.slice(1)}`;
      }
      if (target.startsWith('#')) {
        return cleanLabel ? `#${cleanLabel.replace(/^#/, '')}` : `#${target.slice(1)}`;
      }
      if (target.startsWith('!')) {
        if (target === '!here') return '@here';
        if (target === '!channel') return '@channel';
        if (target === '!everyone') return '@everyone';
        if (target.startsWith('!subteam^')) {
          const gid = target.slice('!subteam^'.length);
          if (cleanLabel) {
            return cleanLabel.startsWith('@') ? cleanLabel : `@${cleanLabel}`;
          }
          return gid ? `@${gid}` : '@team';
        }
        if (target.startsWith('!date^')) {
          return cleanLabel ?? '';
        }
        return cleanLabel ?? target.slice(1);
      }
      if (target.startsWith('mailto:')) {
        return cleanLabel ?? target.slice('mailto:'.length);
      }
      if (target.startsWith('tel:')) {
        return cleanLabel ?? target.slice('tel:'.length);
      }
      if (isSafeHttpUrl(target)) {
        return formatSlackLinkLabel(target, label);
      }
      return full;
    });

  out = decodeSlackEntities(out);
  out = replaceSlackEmojiShortcodes(out);

  // Strip inline code BEFORE emphasis so `*`JOBS_CHAT_STARTED`:*` cleanly strips outer `*...*` too
  out = out
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/^>{1,3}\s?/gm, '')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '$1')
    .replace(/`([^`\n]+)`/g, (_m, code: string) => formatEnrichedSlackTagsInCode(code))
    .replace(/\*\*([^\s*](?:[^\n*]*?[^\s*])?)\*\*/g, '$1')
    .replace(/~~([^\s~](?:[^\n~]*?[^\s~])?)~~/g, '$1')
    .replace(/(^|[^A-Za-z0-9*])\*([^\s*](?:[^\n*]*?[^\s*])?)\*(?=$|[^A-Za-z0-9*])/g, '$1$2')
    .replace(/(^|[^A-Za-z0-9_])_([^\s_](?:[^\n_]*?[^\s_])?)_(?=$|[^A-Za-z0-9_])/g, '$1$2')
    .replace(/(^|[^A-Za-z0-9~])~([^\s~](?:[^\n~]*?[^\s~])?)~(?=$|[^A-Za-z0-9~])/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim();

  return out;
}
