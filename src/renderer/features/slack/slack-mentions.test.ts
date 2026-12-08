import { describe, expect, it } from 'vitest';
import type { SlackMentionCandidate } from '../../../shared/types';
import {
  applyMentionSelection,
  countMentionOccurrencesBefore,
  detectActiveMentionQuery,
  encodeSlackMentions,
  extractContextMentionIds,
  filterMentionCandidates,
  insertMentionTriggerAtCursor,
  reconcilePickedMentionsAfterRewrite,
} from './slack-mentions';

const SAMPLE_DIRECTORY: readonly SlackMentionCandidate[] = [
  {
    id: 'S_QA',
    kind: 'usergroup',
    displayName: 'qa',
    handle: 'qa',
    subtitle: 'QA Verification Team',
    isBot: false,
  },
  {
    id: 'S_BACKEND',
    kind: 'usergroup',
    displayName: 'backend-eng',
    handle: 'backend-eng',
    subtitle: 'Backend Platform',
    isBot: false,
  },
  {
    id: 'U_NOAH',
    kind: 'user',
    displayName: 'Noah(devon) Wu',
    handle: 'noah.wu',
    subtitle: 'Devon Wu',
    isBot: false,
  },
  {
    id: 'U_JORDAN',
    kind: 'user',
    displayName: 'jordan wu',
    handle: 'jordan',
    subtitle: 'Jordan Wu',
    isBot: false,
  },
  {
    id: 'U_NOAH_SHORT',
    kind: 'user',
    displayName: 'Noah',
    handle: 'noah',
    subtitle: 'Noah Ops',
    isBot: false,
  },
  {
    id: 'U_BOT',
    kind: 'user',
    displayName: 'noah-agent',
    handle: 'noah-agent',
    subtitle: null,
    isBot: true,
  },
];

describe('slack-mentions helpers', () => {
  it('detects active @query after start, whitespace, punctuation, and CJK text while rejecting emails', () => {
    expect(detectActiveMentionQuery('@', 1)).toEqual({ start: 0, end: 1, query: '' });
    expect(detectActiveMentionQuery('@qa', 3)).toEqual({ start: 0, end: 3, query: 'qa' });
    expect(detectActiveMentionQuery('hello @noah wu', 14)).toEqual({
      start: 6,
      end: 14,
      query: 'noah wu',
    });
    expect(detectActiveMentionQuery('麻烦@qa', 5)).toEqual({
      start: 2,
      end: 5,
      query: 'qa',
    });
    expect(detectActiveMentionQuery('(@back', 6)).toEqual({
      start: 1,
      end: 6,
      query: 'back',
    });

    // Reject email addresses, identifiers, leading space after @, newlines, or multi-space prose
    expect(detectActiveMentionQuery('ops@example', 11)).toBeNull();
    expect(detectActiveMentionQuery('user.name@qa', 12)).toBeNull();
    expect(detectActiveMentionQuery('@ ', 2)).toBeNull();
    expect(detectActiveMentionQuery('@hello world again', 18)).toBeNull();
    expect(detectActiveMentionQuery('@first\nsecond', 13)).toBeNull();

    // Never re-open autocomplete for prose typed after an already-picked mention
    expect(
      detectActiveMentionQuery('@qa verify', 10, [{ label: 'qa', token: '<!subteam^S_QA>' }]),
    ).toBeNull();
    expect(
      detectActiveMentionQuery('@qa @tr', 7, [{ label: 'qa', token: '<!subteam^S_QA>' }]),
    ).toEqual({ start: 4, end: 7, query: 'tr' });
  });

  it('extracts user and usergroup IDs from enriched Slack displayText', () => {
    expect(
      extractContextMentionIds(
        '<@U_JORDAN|jordan wu> <!subteam^S_QA|@qa> lets publish a version to prod',
      ),
    ).toEqual({
      userIds: ['U_JORDAN'],
      groupIds: ['S_QA'],
    });
  });

  it('ranks context participants and groups above bots, and hides @here/@channel in 1v1 DMs', () => {
    const channelDefault = filterMentionCandidates(SAMPLE_DIRECTORY, '', {
      isDm: false,
      priorityUserIds: ['U_NOAH'],
      priorityGroupIds: ['S_QA'],
      priorityNames: ['Noah(devon) Wu'],
    });

    // Priority group & sender float to the very top
    expect(channelDefault.slice(0, 2).map((o) => o.id)).toEqual(
      expect.arrayContaining(['S_QA', 'U_NOAH']),
    );
    // Channel broadcasts included in channels
    expect(channelDefault.some((o) => o.kind === 'broadcast' && o.id === 'here')).toBe(true);
    expect(channelDefault.some((o) => o.kind === 'broadcast' && o.id === 'channel')).toBe(true);
    // Bots sit behind non-bot humans & groups when not in priority context
    const botIdx = channelDefault.findIndex((o) => o.id === 'U_BOT');
    const humanIdx = channelDefault.findIndex((o) => o.id === 'U_JORDAN');
    expect(humanIdx).toBeLessThan(botIdx);

    // DMs omit @here / @channel
    const dmDefault = filterMentionCandidates(SAMPLE_DIRECTORY, '', {
      isDm: true,
    });
    expect(dmDefault.some((o) => o.kind === 'broadcast')).toBe(false);
  });

  it('matches display names, handles, word boundaries, and subtitles case-insensitively', () => {
    const byHandle = filterMentionCandidates(SAMPLE_DIRECTORY, 'qa', { isDm: false });
    expect(byHandle[0]).toMatchObject({
      id: 'S_QA',
      kind: 'usergroup',
      insertLabel: 'qa',
      slackToken: '<!subteam^S_QA>',
    });

    const byWord = filterMentionCandidates(SAMPLE_DIRECTORY, 'jordan', { isDm: false });
    expect(byWord[0]?.id).toBe('U_JORDAN');

    const byCompact = filterMentionCandidates(SAMPLE_DIRECTORY, 'noahw', { isDm: false });
    expect(byCompact.some((o) => o.id === 'U_NOAH')).toBe(true);

    // Trailing space stops matching single-word handle `@qa ` while keeping multi-word `@jordan `
    expect(filterMentionCandidates(SAMPLE_DIRECTORY, 'qa ', { isDm: false })).toHaveLength(0);
    expect(
      filterMentionCandidates(SAMPLE_DIRECTORY, 'jordan ', { isDm: false }).map((o) => o.id),
    ).toContain('U_JORDAN');
  });

  it('inserts mention labels and trigger characters cleanly around existing cursor text', () => {
    expect(applyMentionSelection('麻烦@q看一下', 2, 4, 'qa')).toEqual({
      nextText: '麻烦@qa 看一下',
      nextCursorPos: 6,
    });
    expect(applyMentionSelection('@no next', 0, 3, 'Noah(devon) Wu')).toEqual({
      nextText: '@Noah(devon) Wu next',
      nextCursorPos: 15,
    });
    expect(insertMentionTriggerAtCursor('hello', 5, 5)).toEqual({
      nextText: 'hello @',
      nextCursorPos: 7,
    });
    expect(insertMentionTriggerAtCursor('辛苦', 2, 2)).toEqual({
      nextText: '辛苦@',
      nextCursorPos: 3,
    });
  });

  it('encodes only picked mentions longest-first without mutating emails, partial handles, or unpicked @text', () => {
    const encoded = encodeSlackMentions(
      '@Noah(devon) Wu @Noah @qa麻烦看下 @qa-team @unpicked ops@qa.com @here',
      [
        { label: 'Noah', token: '<@U_NOAH_SHORT>' },
        { label: 'Noah(devon) Wu', token: '<@U_NOAH>' },
        { label: 'qa', token: '<!subteam^S_QA>' },
        { label: 'here', token: '<!here>' },
      ],
    );
    expect(encoded).toBe(
      '<@U_NOAH> <@U_NOAH_SHORT> <!subteam^S_QA>麻烦看下 @qa-team @unpicked ops@qa.com <!here>',
    );
  });

  it('disambiguates duplicate display names in candidate list and preserves distinct IDs without overwriting during encoding', () => {
    const duplicateDirectory: readonly SlackMentionCandidate[] = [
      {
        id: 'U_ALEX_1',
        kind: 'user',
        displayName: 'Alex',
        handle: 'alex.chen',
        subtitle: 'Alex Chen',
        isBot: false,
      },
      {
        id: 'U_ALEX_2',
        kind: 'user',
        displayName: 'Alex',
        handle: 'alex.wu',
        subtitle: 'Alex Wu',
        isBot: false,
      },
      {
        id: 'U_SAME_NO_HANDLE_1',
        kind: 'user',
        displayName: 'Sam',
        handle: null,
        subtitle: null,
        isBot: false,
      },
      {
        id: 'U_SAME_NO_HANDLE_2',
        kind: 'user',
        displayName: 'Sam',
        handle: null,
        subtitle: null,
        isBot: false,
      },
    ];

    const alexOptions = filterMentionCandidates(duplicateDirectory, 'alex', { isDm: false });
    expect(alexOptions.map((o) => o.insertLabel)).toEqual([
      'Alex (alex.chen)',
      'Alex (alex.wu)',
    ]);

    const samOptions = filterMentionCandidates(duplicateDirectory, 'sam', { isDm: false });
    expect(samOptions.map((o) => o.insertLabel)).toEqual([
      'Sam (U_SAME_NO_HANDLE_1)',
      'Sam (U_SAME_NO_HANDLE_2)',
    ]);

    // Even when identical labels are passed directly, encodeSlackMentions matches instances in order instead of overwriting
    const encodedSequential = encodeSlackMentions('@Alex 请先看，@Alex 随后确认', [
      { label: 'Alex', token: '<@U_ALEX_1>' },
      { label: 'Alex', token: '<@U_ALEX_2>' },
    ]);
    expect(encodedSequential).toBe('<@U_ALEX_1> 请先看，<@U_ALEX_2> 随后确认');

    // Single picked user mentioned twice still encodes both occurrences to that user
    const encodedRepeat = encodeSlackMentions('@Alex 请看下，辛苦 @Alex', [
      { label: 'Alex', token: '<@U_ALEX_1>' },
    ]);
    expect(encodedRepeat).toBe('<@U_ALEX_1> 请看下，辛苦 <@U_ALEX_1>');
    expect(countMentionOccurrencesBefore('@Alex first @Alex second', 'Alex', 12)).toBe(1);
  });

  it('skips fenced code blocks, inline code spans, and existing Slack tokens when encoding @mentions', () => {
    const text = [
      '@decorator 请看下 `@decorator` 和 ``code `@decorator` ``：',
      '```python',
      '@decorator',
      'def run(user="@qa"):',
      '    pass',
      '```',
      '另外 @qa 和 <@U_EXISTING|decorator> 保持正确。',
    ].join('\n');

    const encoded = encodeSlackMentions(text, [
      { label: 'decorator', token: '<@U_DEC>' },
      { label: 'qa', token: '<!subteam^S_QA>' },
    ]);

    expect(encoded).toBe(
      [
        '<@U_DEC> 请看下 `@decorator` 和 ``code `@decorator` ``：',
        '```python',
        '@decorator',
        'def run(user="@qa"):',
        '    pass',
        '```',
        '另外 <!subteam^S_QA> 和 <@U_EXISTING|decorator> 保持正确。',
      ].join('\n'),
    );
  });

  it('reconciles picked mentions after AGY rewrite: repairs casing/whitespace drift, skips code, and reports missing mentions', () => {
    const picked = [
      { label: 'Noah(devon) Wu', token: '<@U_NOAH>' },
      { label: 'Noah', token: '<@U_NOAH_SHORT>' },
      { label: 'qa', token: '<!subteam^S_QA>' },
    ];

    // 1. Safe normalization repairs case & spacing tweaks longest-first without touching inline code
    const repaired = reconcilePickedMentionsAfterRewrite(
      '@Noah(devon) Wu @Noah @qa 请看下',
      '@noah (devon) wu and @NOAH please ask @ QA, keep `@qa` intact',
      picked,
    );
    expect(repaired.text).toBe(
      '@Noah(devon) Wu and @Noah please ask @qa, keep `@qa` intact',
    );
    expect(repaired.repairedLabels).toEqual(['Noah(devon) Wu', 'Noah', 'qa']);
    expect(repaired.missingMentions).toEqual([]);

    // 2. Detects dropped/mangled mentions and ignores mentions that were inside code only
    const dropped = reconcilePickedMentionsAfterRewrite(
      '@Noah(devon) Wu @qa 请帮忙复核',
      'Hi Noah, please review with `@qa`.',
      picked,
    );
    expect(dropped.missingMentions).toEqual([
      { label: 'Noah(devon) Wu', token: '<@U_NOAH>' },
      { label: 'qa', token: '<!subteam^S_QA>' },
    ]);

    // 3. Accepts already-encoded Slack tokens and ignores stale picks absent from priorText
    const encodedInOutput = reconcilePickedMentionsAfterRewrite(
      '@qa 请回归',
      '<!subteam^S_QA> please run regression',
      picked,
    );
    expect(encodedInOutput.missingMentions).toEqual([]);

    // 4. Parenthesis-ending disambiguated label (`Alex (alex.chen)`) never eats trailing space after `)`
    const parenEndRepaired = reconcilePickedMentionsAfterRewrite(
      '@Alex (alex.chen) 请确认发版',
      '@alex(alex.chen) please confirm release',
      [{ label: 'Alex (alex.chen)', token: '<@U_ALEX_1>' }],
    );
    expect(parenEndRepaired.text).toBe('@Alex (alex.chen) please confirm release');
    expect(parenEndRepaired.missingMentions).toEqual([]);
  });
});
