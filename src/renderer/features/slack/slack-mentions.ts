import type { SlackMentionCandidate } from '../../../shared/types';

export type SlackMentionItemKind = 'user' | 'usergroup' | 'broadcast';

export interface SlackMentionOption {
  readonly id: string;
  readonly kind: SlackMentionItemKind;
  readonly displayName: string;
  readonly handle: string | null;
  readonly subtitle: string | null;
  readonly avatarUrl: string | null;
  readonly isBot: boolean;
  /** Visible text inserted right after `@` in the composer (e.g. `Noah(devon) Wu`, `qa`, `here`). */
  readonly insertLabel: string;
  /** Authentic Slack mrkdwn token sent to `chat.postMessage` (e.g. `<@U123>`, `<!subteam^S123>`, `<!here>`). */
  readonly slackToken: string;
  /** True when the candidate is the current todo sender, thread participant, or mentioned in the message. */
  readonly inCurrentContext: boolean;
}

export interface ActiveMentionQuery {
  /** Character index of the triggering `@`. */
  readonly start: number;
  /** Caret end index in the textarea. */
  readonly end: number;
  /** Query text after `@` up to caret. */
  readonly query: string;
}

export interface PickedSlackMention {
  readonly label: string;
  readonly token: string;
  readonly id?: string;
  readonly handle?: string | null;
}

export interface ReconcileMentionsResult {
  readonly text: string;
  readonly repairedLabels: readonly string[];
  readonly missingMentions: readonly PickedSlackMention[];
}

export interface FilterMentionOptions {
  readonly isDm: boolean;
  readonly priorityUserIds?: readonly string[];
  readonly priorityGroupIds?: readonly string[];
  readonly priorityNames?: readonly string[];
  readonly limit?: number;
}

const ASCII_WORD_OR_EMAIL_RE = /[A-Za-z0-9._+-]/;
const MAX_MENTION_QUERY_LEN = 36;
const BROADCAST_OPTIONS: readonly Omit<SlackMentionOption, 'inCurrentContext'>[] = [
  {
    id: 'here',
    kind: 'broadcast',
    displayName: 'here',
    handle: 'here',
    subtitle: '提醒当前频道在线成员',
    avatarUrl: null,
    isBot: false,
    insertLabel: 'here',
    slackToken: '<!here>',
  },
  {
    id: 'channel',
    kind: 'broadcast',
    displayName: 'channel',
    handle: 'channel',
    subtitle: '提醒当前频道全部成员',
    avatarUrl: null,
    isBot: false,
    insertLabel: 'channel',
    slackToken: '<!channel>',
  },
];

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function compactNormalize(value: string): string {
  return value.toLowerCase().replace(/[\s._()\-+@]+/g, '');
}

/**
 * Extracts user IDs (`<@UID|...>`) and usergroup IDs (`<!subteam^SID|...>`) referenced
 * in a Slack todo's text so the mention picker can float relevant people/groups to the top.
 */
export function extractContextMentionIds(rawText: string): {
  readonly userIds: readonly string[];
  readonly groupIds: readonly string[];
} {
  const userIds = new Set<string>();
  const groupIds = new Set<string>();

  const userRe = /<@([UW][A-Z0-9_]+)(?:\|[^>]*)?>/g;
  let match = userRe.exec(rawText);
  while (match !== null) {
    if (match[1]) {
      userIds.add(match[1]);
    }
    match = userRe.exec(rawText);
  }

  const groupRe = /<!subteam\^([A-Z0-9_]+)(?:\|[^>]*)?>/g;
  let gMatch = groupRe.exec(rawText);
  while (gMatch !== null) {
    if (gMatch[1]) {
      groupIds.add(gMatch[1]);
    }
    gMatch = groupRe.exec(rawText);
  }

  return {
    userIds: Array.from(userIds),
    groupIds: Array.from(groupIds),
  };
}

/**
 * Detects whether the caret sits inside an active `@query` mention token.
 * - Allows `@` at string start, after whitespace, punctuation, or CJK text (`麻烦@qa`).
 * - Rejects email addresses and identifiers (`ops@example.com`, `foo.bar@baz`).
 * - Allows at most one space inside the query so multi-word names (`@noah wu`) match,
 *   while dismissing on `@ ` (leading space), tabs, newlines, or prose with >= 2 spaces.
 */
export function detectActiveMentionQuery(
  text: string,
  cursorPos: number,
  pickedMentions: readonly PickedSlackMention[] = [],
): ActiveMentionQuery | null {
  if (cursorPos < 1 || cursorPos > text.length) {
    return null;
  }

  const scanFloor = Math.max(0, cursorPos - MAX_MENTION_QUERY_LEN - 1);
  let atIndex = -1;
  let spaceCount = 0;

  for (let i = cursorPos - 1; i >= scanFloor; i -= 1) {
    const ch = text[i];
    if (ch === '@') {
      atIndex = i;
      break;
    }
    if (ch === '\n' || ch === '\r' || ch === '\t') {
      return null;
    }
    if (ch === ' ') {
      spaceCount += 1;
      if (spaceCount > 1) {
        return null;
      }
    }
  }

  if (atIndex === -1) {
    return null;
  }

  if (atIndex > 0) {
    const prevChar = text[atIndex - 1] ?? '';
    if (ASCII_WORD_OR_EMAIL_RE.test(prevChar)) {
      return null;
    }
  }

  const query = text.slice(atIndex + 1, cursorPos);
  if (query.startsWith(' ')) {
    return null;
  }

  // Never re-open autocomplete for prose typed AFTER an already-completed picked mention
  // (e.g. `@qa verify please` or `@Bob looks good`).
  if (pickedMentions.length > 0) {
    for (const picked of pickedMentions) {
      const label = picked.label.trim().replace(/^@+/, '');
      if (label.length === 0) continue;
      if (
        query.length > label.length &&
        query.startsWith(label) &&
        /\s/.test(query[label.length] ?? '')
      ) {
        return null;
      }
    }
  }

  return {
    start: atIndex,
    end: cursorPos,
    query,
  };
}

function toMentionOption(
  candidate: SlackMentionCandidate,
  inCurrentContext: boolean,
): SlackMentionOption {
  const cleanHandle = candidate.handle?.trim().replace(/^@+/, '') || null;
  if (candidate.kind === 'usergroup') {
    const insertLabel = cleanHandle || candidate.displayName.trim().replace(/^@+/, '');
    return {
      id: candidate.id,
      kind: 'usergroup',
      displayName: insertLabel,
      handle: insertLabel,
      subtitle: candidate.subtitle,
      avatarUrl: null,
      isBot: false,
      insertLabel,
      slackToken: `<!subteam^${candidate.id}>`,
      inCurrentContext,
    };
  }
  const insertLabel = candidate.displayName.trim();
  return {
    id: candidate.id,
    kind: 'user',
    displayName: insertLabel,
    handle: cleanHandle,
    subtitle: candidate.subtitle,
    avatarUrl: candidate.avatarUrl ?? null,
    isBot: candidate.isBot,
    insertLabel,
    slackToken: `<@${candidate.id}>`,
    inCurrentContext,
  };
}

function scoreFieldMatch(field: string | null, lowerQuery: string, compactQuery: string): number {
  if (!field) {
    return 0;
  }
  const lower = field.toLowerCase();
  if (lower === lowerQuery) {
    return 120;
  }
  if (lower.startsWith(lowerQuery)) {
    return 95;
  }
  // Word-boundary prefix match (e.g. `wu` -> `Noah(devon) Wu`, `wu` -> `jordan wu`)
  const wordTokens = lower.split(/[\s._()\-+@/]+/).filter((part) => part.length > 0);
  if (wordTokens.some((token) => token.startsWith(lowerQuery))) {
    return 78;
  }
  if (lower.includes(lowerQuery)) {
    return 60;
  }
  if (compactQuery.length >= 2) {
    const compactField = compactNormalize(field);
    if (compactField.startsWith(compactQuery)) {
      return 52;
    }
    if (compactField.includes(compactQuery)) {
      return 40;
    }
  }
  return 0;
}

function disambiguateMentionLabels(
  pool: readonly SlackMentionOption[],
): readonly SlackMentionOption[] {
  const groups = new Map<string, number[]>();
  for (let i = 0; i < pool.length; i += 1) {
    const item = pool[i]!;
    const key = item.insertLabel.trim().toLowerCase();
    const list = groups.get(key);
    if (list) {
      list.push(i);
    } else {
      groups.set(key, [i]);
    }
  }

  let hasCollision = false;
  for (const indices of groups.values()) {
    if (indices.length > 1) {
      hasCollision = true;
      break;
    }
  }
  if (!hasCollision) {
    return pool;
  }

  const next = [...pool];
  for (const indices of groups.values()) {
    if (indices.length <= 1) {
      continue;
    }
    const colliding = indices.filter((idx) => next[idx]!.kind !== 'broadcast');
    if (colliding.length === 0) {
      continue;
    }

    const preferredSuffixByIndex = new Map<number, string>();
    const suffixCount = new Map<string, number>();

    for (const idx of colliding) {
      const item = next[idx]!;
      const baseLower = item.insertLabel.trim().toLowerCase();
      let suffix = '';
      if (item.kind === 'user') {
        if (item.handle && item.handle.trim().toLowerCase() !== baseLower) {
          suffix = item.handle.trim();
        } else if (item.subtitle && item.subtitle.trim().toLowerCase() !== baseLower) {
          suffix = item.subtitle.trim();
        } else {
          suffix = item.id;
        }
      } else if (item.kind === 'usergroup') {
        suffix = 'group';
      } else {
        suffix = item.id;
      }
      preferredSuffixByIndex.set(idx, suffix);
      const normSuffix = suffix.toLowerCase();
      suffixCount.set(normSuffix, (suffixCount.get(normSuffix) ?? 0) + 1);
    }

    for (const idx of colliding) {
      const item = next[idx]!;
      const preferred = preferredSuffixByIndex.get(idx) ?? item.id;
      const isUniqueSuffix = (suffixCount.get(preferred.toLowerCase()) ?? 0) === 1;
      const finalSuffix = isUniqueSuffix ? preferred : item.id;
      next[idx] = {
        ...item,
        insertLabel: `${item.insertLabel} (${finalSuffix})`,
      };
    }
  }

  return next;
}

/**
 * Filters & ranks workspace users, user groups, and channel broadcasts (`@here`, `@channel`)
 * for the Slack-style `@` autocomplete popover.
 */
export function filterMentionCandidates(
  directoryCandidates: readonly SlackMentionCandidate[],
  rawQuery: string,
  options: FilterMentionOptions,
): readonly SlackMentionOption[] {
  const limit = Math.max(1, options.limit ?? 14);
  const priorityUserIds = new Set(options.priorityUserIds ?? []);
  const priorityGroupIds = new Set(options.priorityGroupIds ?? []);
  const priorityNames = new Set(
    (options.priorityNames ?? []).map((name) => name.trim().toLowerCase()).filter(Boolean),
  );

  const rawPool: SlackMentionOption[] = [];
  const seenKeys = new Set<string>();

  for (const candidate of directoryCandidates) {
    const dedupKey = `${candidate.kind}:${candidate.id}`;
    if (seenKeys.has(dedupKey)) {
      continue;
    }
    seenKeys.add(dedupKey);

    const lowerDisplay = candidate.displayName.trim().toLowerCase();
    const lowerHandle = candidate.handle?.trim().replace(/^@+/, '').toLowerCase() ?? '';
    const inCurrentContext =
      (candidate.kind === 'user' && priorityUserIds.has(candidate.id)) ||
      (candidate.kind === 'usergroup' && priorityGroupIds.has(candidate.id)) ||
      priorityNames.has(lowerDisplay) ||
      (lowerHandle.length > 0 && priorityNames.has(lowerHandle));

    rawPool.push(toMentionOption(candidate, inCurrentContext));
  }

  if (!options.isDm) {
    for (const broadcast of BROADCAST_OPTIONS) {
      rawPool.push({
        ...broadcast,
        inCurrentContext: false,
      });
    }
  }

  const pool = disambiguateMentionLabels(rawPool);

  const lowerQuery = rawQuery.toLowerCase();
  const trimmedLower = lowerQuery.trim();
  const compactQuery = compactNormalize(trimmedLower);

  const scored: { readonly item: SlackMentionOption; readonly score: number }[] = [];

  for (const item of pool) {
    if (lowerQuery.length === 0) {
      // Empty query (`@`): surface current conversation participants & mentioned groups first,
      // then workspace usergroups and humans, then @here/@channel, then bots.
      let baseScore = 0;
      if (item.inCurrentContext) {
        baseScore += item.isBot ? 260 : 320;
      }
      if (item.kind === 'usergroup') {
        baseScore += 180;
      } else if (item.kind === 'user') {
        baseScore += item.isBot ? 30 : 150;
      } else {
        baseScore += 110;
      }
      scored.push({ item, score: baseScore });
      continue;
    }

    // If user typed a trailing space (e.g. `@qa ` vs `@jordan `), only keep matching
    // candidates whose primary displayName/handle genuinely continues with that space.
    const hasTrailingSpace = lowerQuery.endsWith(' ');
    const effectiveQuery = hasTrailingSpace ? lowerQuery : trimmedLower;
    const effectiveCompact = hasTrailingSpace ? '' : compactQuery;

    const primaryScore = Math.max(
      scoreFieldMatch(item.displayName, effectiveQuery, effectiveCompact),
      scoreFieldMatch(item.handle, effectiveQuery, effectiveCompact),
    );
    const secondaryScore = hasTrailingSpace
      ? 0
      : Math.round(scoreFieldMatch(item.subtitle, effectiveQuery, effectiveCompact) * 0.82);
    const matchScore = Math.max(primaryScore, secondaryScore);

    if (matchScore <= 0) {
      continue;
    }

    let total = matchScore;
    if (item.inCurrentContext) {
      total += 32;
    }
    if (item.kind === 'usergroup') {
      total += 10;
    } else if (item.kind === 'user' && !item.isBot) {
      total += 8;
    } else if (item.kind === 'broadcast') {
      total += 6;
    } else if (item.isBot) {
      total -= 14;
    }

    scored.push({ item, score: total });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    return a.item.displayName.localeCompare(b.item.displayName, undefined, {
      sensitivity: 'base',
    });
  });

  return scored.slice(0, limit).map((entry) => entry.item);
}

/**
 * Replaces the active `@query` slice with `@<insertLabel> ` and returns the new text & caret offset.
 */
export function applyMentionSelection(
  text: string,
  queryStart: number,
  cursorPos: number,
  insertLabel: string,
): { readonly nextText: string; readonly nextCursorPos: number } {
  const before = text.slice(0, queryStart);
  const after = text.slice(cursorPos);
  const needsTrailingSpace = after.length === 0 || !/^\s/.test(after);
  const inserted = `@${insertLabel}${needsTrailingSpace ? ' ' : ''}`;
  return {
    nextText: `${before}${inserted}${after}`,
    nextCursorPos: before.length + inserted.length,
  };
}

/**
 * Inserts a bare `@` trigger at the caret (adding a leading space when right after an ASCII word char
 * so email/identifier guard does not block detection) for the composer's `@` shortcut button.
 */
export function insertMentionTriggerAtCursor(
  text: string,
  selectionStart: number,
  selectionEnd: number,
): { readonly nextText: string; readonly nextCursorPos: number } {
  const start = Math.max(0, Math.min(text.length, selectionStart));
  const end = Math.max(start, Math.min(text.length, selectionEnd));
  const before = text.slice(0, start);
  const after = text.slice(end);
  const prevChar = start > 0 ? (text[start - 1] ?? '') : '';
  const prefix = prevChar.length > 0 && ASCII_WORD_OR_EMAIL_RE.test(prevChar) ? ' @' : '@';
  return {
    nextText: `${before}${prefix}${after}`,
    nextCursorPos: before.length + prefix.length,
  };
}

interface TextSegment {
  readonly text: string;
  readonly protected: boolean;
}

const SLACK_TOKEN_PREFIX_RE = /^<(?:[@!#]|https?:\/\/|mailto:)[^<>\n]+>/;

/**
 * Splits text into plain segments vs protected regions (fenced code blocks ```` ```...``` ````,
 * inline code spans `` `...` ``, and existing Slack `<...>` tokens) so `@mention` encoding
 * and rewrite reconciliation never mutate code or already-encoded Slack tokens.
 */
function splitProtectedSegments(text: string): readonly TextSegment[] {
  if (!text.includes('`') && !text.includes('<')) {
    return [{ text, protected: false }];
  }

  const segments: TextSegment[] = [];
  let plainStart = 0;
  let i = 0;
  const len = text.length;

  const flushPlain = (end: number): void => {
    if (end > plainStart) {
      segments.push({ text: text.slice(plainStart, end), protected: false });
    }
  };

  while (i < len) {
    const ch = text[i];

    if (ch === '`') {
      let tickLen = 1;
      while (i + tickLen < len && text[i + tickLen] === '`') {
        tickLen += 1;
      }

      if (tickLen >= 3) {
        const fence = '`'.repeat(tickLen);
        const closeIdx = text.indexOf(fence, i + tickLen);
        if (closeIdx !== -1) {
          let closeEnd = closeIdx + tickLen;
          while (closeEnd < len && text[closeEnd] === '`') {
            closeEnd += 1;
          }
          flushPlain(i);
          segments.push({ text: text.slice(i, closeEnd), protected: true });
          i = closeEnd;
          plainStart = i;
          continue;
        }
        i += tickLen;
        continue;
      }

      // Inline code span (1 or 2 backticks, single line)
      let searchIdx = i + tickLen;
      let closeIdx = -1;
      while (searchIdx < len) {
        const c = text[searchIdx];
        if (c === '\n' || c === '\r') {
          break;
        }
        if (c === '`') {
          let runLen = 1;
          while (searchIdx + runLen < len && text[searchIdx + runLen] === '`') {
            runLen += 1;
          }
          if (runLen === tickLen) {
            closeIdx = searchIdx;
            break;
          }
          searchIdx += runLen;
          continue;
        }
        searchIdx += 1;
      }

      if (closeIdx > i + tickLen) {
        const closeEnd = closeIdx + tickLen;
        flushPlain(i);
        segments.push({ text: text.slice(i, closeEnd), protected: true });
        i = closeEnd;
        plainStart = i;
        continue;
      }

      i += tickLen;
      continue;
    }

    if (ch === '<') {
      const tokenMatch = SLACK_TOKEN_PREFIX_RE.exec(text.slice(i));
      if (tokenMatch) {
        flushPlain(i);
        const tokenEnd = i + tokenMatch[0].length;
        segments.push({ text: tokenMatch[0], protected: true });
        i = tokenEnd;
        plainStart = i;
        continue;
      }
    }

    i += 1;
  }

  flushPlain(len);
  return segments;
}

function cleanPickedLabel(label: string): string {
  return label.trim().replace(/^@+/, '');
}

function buildExactMentionRegex(labels: readonly string[]): RegExp {
  const sorted = [...labels].sort((a, b) => b.length - a.length);
  const alternation = sorted.map(escapeRegExp).join('|');
  // Boundary guards: disallow ASCII identifier/email chars before `@` or right after label
  // (allows spaces, punctuation, and CJK text like `@qa麻烦看下`, while rejecting `@qa-team` and `ops@qa.com`).
  return new RegExp(`(?<![A-Za-z0-9._+-])@(${alternation})(?![A-Za-z0-9._+-])`, 'g');
}

function buildFuzzyLabelPattern(label: string): string {
  // Split around whitespace and parentheses so case/spacing tweaks like
  // `@Noah (devon) Wu`, `@Alex(alex.chen)`, or `@jordan  wu` safely match canonical labels
  // without ever consuming whitespace after the end of the label.
  const tokens = label.split(/([()]|[\s\u3000]+)/).filter((part) => part.length > 0);
  const parts: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    const isFirst = i === 0;
    const isLast = i === tokens.length - 1;
    if (/^[\s\u3000]+$/.test(token)) {
      const adjacentParen = tokens[i - 1] === '(' || tokens[i - 1] === ')' || tokens[i + 1] === '(' || tokens[i + 1] === ')';
      parts.push(adjacentParen ? '[ \\t\\u3000]*' : '[ \\t\\u3000]+');
    } else if (token === '(') {
      parts.push(`${isFirst ? '' : '[ \\t\\u3000]*'}\\(${isLast ? '' : '[ \\t\\u3000]*'}`);
    } else if (token === ')') {
      parts.push(`${isFirst ? '' : '[ \\t\\u3000]*'}\\)${isLast ? '' : '[ \\t\\u3000]*'}`);
    } else {
      parts.push(escapeRegExp(token));
    }
  }
  return parts.join('');
}

function countExactMentionsByLabel(
  text: string,
  uniqueLabels: readonly string[],
): Map<string, number> {
  const counts = new Map<string, number>();
  if (!text.includes('@') || uniqueLabels.length === 0) {
    return counts;
  }
  const mentionRe = buildExactMentionRegex(uniqueLabels);
  for (const segment of splitProtectedSegments(text)) {
    if (segment.protected || !segment.text.includes('@')) {
      continue;
    }
    mentionRe.lastIndex = 0;
    let match = mentionRe.exec(segment.text);
    while (match !== null) {
      const matchedLabel = match[1];
      if (matchedLabel) {
        counts.set(matchedLabel, (counts.get(matchedLabel) ?? 0) + 1);
      }
      match = mentionRe.exec(segment.text);
    }
  }
  return counts;
}

function countEncodedSlackTokens(text: string, token: string): number {
  const cleanToken = token.trim();
  if (!cleanToken) {
    return 0;
  }
  let tokenRe: RegExp;
  if (cleanToken.startsWith('<@') && cleanToken.endsWith('>')) {
    const core = cleanToken.slice(2, -1).split('|')[0] ?? '';
    if (!core) return 0;
    tokenRe = new RegExp(`<@${escapeRegExp(core)}(?:\\|[^<>\\n]*)?>`, 'g');
  } else if (cleanToken.startsWith('<!subteam^') && cleanToken.endsWith('>')) {
    const core = cleanToken.slice('<!subteam^'.length, -1).split('|')[0] ?? '';
    if (!core) return 0;
    tokenRe = new RegExp(`<!subteam\\^${escapeRegExp(core)}(?:\\|[^<>\\n]*)?>`, 'g');
  } else {
    tokenRe = new RegExp(escapeRegExp(cleanToken), 'g');
  }
  let count = 0;
  for (const segment of splitProtectedSegments(text)) {
    if (segment.text.startsWith('`')) {
      continue;
    }
    tokenRe.lastIndex = 0;
    while (tokenRe.exec(segment.text) !== null) {
      count += 1;
    }
  }
  return count;
}

/**
 * Counts exact non-code occurrences of `@<label>` appearing strictly before `limitIndex`,
 * used to maintain text-order alignment when inserting picked mentions.
 */
export function countMentionOccurrencesBefore(
  text: string,
  label: string,
  limitIndex: number,
): number {
  const cleanLabel = cleanPickedLabel(label);
  if (!cleanLabel || limitIndex <= 0) {
    return 0;
  }
  const prefix = text.slice(0, Math.min(text.length, limitIndex));
  return countExactMentionsByLabel(prefix, [cleanLabel]).get(cleanLabel) ?? 0;
}

/**
 * Encodes ONLY mentions that the user explicitly picked from the `@` autocomplete menu
 * into authentic Slack mrkdwn tokens (`<@UID>`, `<!subteam^SID>`, `<!here>`, `<!channel>`).
 *
 * Uses a single-pass longest-first alternation with strict word/email boundary guards so:
 * - Multi-word & parenthesized names (`@Noah(devon) Wu`) encode accurately;
 * - Duplicate-label mentions with distinct IDs match sequentially in insertion order without overwriting;
 * - Fenced code blocks (```` ```...``` ````), inline code (`` `...` ``), and existing Slack `<...>` tokens are skipped;
 * - Emails (`ops@example.com`) and arbitrary unpicked `@word` text are NEVER mutated.
 */
export function encodeSlackMentions(
  text: string,
  pickedMentions: readonly PickedSlackMention[],
): string {
  if (!text.includes('@') || pickedMentions.length === 0) {
    return text;
  }

  const tokensByLabel = new Map<string, string[]>();
  for (const item of pickedMentions) {
    const cleanLabel = cleanPickedLabel(item.label);
    const cleanToken = item.token.trim();
    if (cleanLabel.length > 0 && cleanToken.length > 0) {
      const list = tokensByLabel.get(cleanLabel);
      if (list) {
        list.push(cleanToken);
      } else {
        tokensByLabel.set(cleanLabel, [cleanToken]);
      }
    }
  }
  if (tokensByLabel.size === 0) {
    return text;
  }

  const mentionRe = buildExactMentionRegex(Array.from(tokensByLabel.keys()));
  const usedCountByLabel = new Map<string, number>();

  return splitProtectedSegments(text)
    .map((segment) => {
      if (segment.protected || !segment.text.includes('@')) {
        return segment.text;
      }
      mentionRe.lastIndex = 0;
      return segment.text.replace(mentionRe, (full, matchedLabel: string) => {
        const tokenList = tokensByLabel.get(matchedLabel);
        if (!tokenList || tokenList.length === 0) {
          return full;
        }
        const usedIdx = usedCountByLabel.get(matchedLabel) ?? 0;
        usedCountByLabel.set(matchedLabel, usedIdx + 1);
        return tokenList[Math.min(usedIdx, tokenList.length - 1)] ?? full;
      });
    })
    .join('');
}

/**
 * Verifies that all picked mentions active in `priorText` still match cleanly after an AGY
 * rewrite/translation/polish. Safely normalizes minor casing/whitespace drift outside code
 * regions back to the canonical `@label`, and reports any mentions AGY dropped or mangled
 * so the caller can warn the user explicitly instead of silently sending plain text.
 */
export function reconcilePickedMentionsAfterRewrite(
  priorText: string,
  rewrittenText: string,
  pickedMentions: readonly PickedSlackMention[],
): ReconcileMentionsResult {
  if (pickedMentions.length === 0 || !priorText.includes('@')) {
    return {
      text: rewrittenText,
      repairedLabels: [],
      missingMentions: [],
    };
  }

  const normalizedPicked: PickedSlackMention[] = [];
  const uniqueLabelsSet = new Set<string>();
  for (const item of pickedMentions) {
    const cleanLabel = cleanPickedLabel(item.label);
    const cleanToken = item.token.trim();
    if (cleanLabel.length > 0 && cleanToken.length > 0) {
      normalizedPicked.push({ ...item, label: cleanLabel, token: cleanToken });
      uniqueLabelsSet.add(cleanLabel);
    }
  }
  if (normalizedPicked.length === 0) {
    return {
      text: rewrittenText,
      repairedLabels: [],
      missingMentions: [],
    };
  }

  const uniqueLabels = Array.from(uniqueLabelsSet);
  const priorCounts = countExactMentionsByLabel(priorText, uniqueLabels);

  // Only guard mentions that actually appeared in the pre-rewrite draft (ignoring previously deleted picks)
  const activeByLabel = new Map<string, PickedSlackMention[]>();
  for (const item of normalizedPicked) {
    const priorCount = priorCounts.get(item.label) ?? 0;
    if (priorCount <= 0) {
      continue;
    }
    const list = activeByLabel.get(item.label);
    if (list) {
      if (list.length < priorCount) {
        list.push(item);
      }
    } else {
      activeByLabel.set(item.label, [item]);
    }
  }

  if (activeByLabel.size === 0) {
    return {
      text: rewrittenText,
      repairedLabels: [],
      missingMentions: [],
    };
  }

  const sortedActiveLabels = Array.from(activeByLabel.keys()).sort((a, b) => b.length - a.length);
  const repairedSet = new Set<string>();

  // Single-pass longest-first fuzzy normalization over non-code segments (case + whitespace tweaks)
  const fuzzyAlternation = sortedActiveLabels
    .map((label) => `(${buildFuzzyLabelPattern(label)})`)
    .join('|');
  const fuzzyRe = new RegExp(
    `(?<![A-Za-z0-9._+-])@[ \\t\\u3000]?(?:${fuzzyAlternation})(?![A-Za-z0-9._+-])`,
    'gi',
  );

  const nextText = splitProtectedSegments(rewrittenText)
    .map((segment) => {
      if (segment.protected || !segment.text.includes('@')) {
        return segment.text;
      }
      fuzzyRe.lastIndex = 0;
      return segment.text.replace(fuzzyRe, (full, ...args: unknown[]) => {
        for (let idx = 0; idx < sortedActiveLabels.length; idx += 1) {
          if (args[idx] !== undefined) {
            const canonicalLabel = sortedActiveLabels[idx]!;
            const canonical = `@${canonicalLabel}`;
            if (full !== canonical) {
              repairedSet.add(canonicalLabel);
            }
            return canonical;
          }
        }
        return full;
      });
    })
    .join('');

  // Verify every active mention now matches either canonically (`@label`) or as an already-encoded Slack token
  const afterCounts = countExactMentionsByLabel(nextText, sortedActiveLabels);
  const missingMentions: PickedSlackMention[] = [];

  for (const [label, requiredItems] of activeByLabel.entries()) {
    const matchedPlainCount = afterCounts.get(label) ?? 0;
    let remainingMatched = matchedPlainCount;
    const tokenCountsUsed = new Map<string, number>();

    for (const item of requiredItems) {
      if (remainingMatched > 0) {
        remainingMatched -= 1;
        continue;
      }
      const alreadyUsed = tokenCountsUsed.get(item.token) ?? 0;
      const availableEncoded = countEncodedSlackTokens(nextText, item.token);
      if (availableEncoded > alreadyUsed) {
        tokenCountsUsed.set(item.token, alreadyUsed + 1);
        continue;
      }
      missingMentions.push(item);
    }
  }

  return {
    text: nextText,
    repairedLabels: Array.from(repairedSet),
    missingMentions,
  };
}
