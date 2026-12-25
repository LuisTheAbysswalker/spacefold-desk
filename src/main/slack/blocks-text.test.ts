import { describe, expect, it } from 'vitest';
import {
  extractSlackMessageText,
  extractTextFromSlackAttachments,
  extractTextFromSlackBlocks,
  MAX_BLOCK_DEPTH,
  MAX_EXTRACTED_TEXT_LENGTH,
} from './blocks-text';

describe('Slack Block Kit and attachment text extraction', () => {
  it('extracts modern container + child_blocks (Morning Brief card shape) cleanly', () => {
    const blocks = [
      {
        type: 'container',
        title: { type: 'plain_text', text: 'Morning Brief' },
        subtitle: { type: 'plain_text', text: 'Thursday, Dec 25' },
        child_blocks: [
          {
            type: 'header',
            text: { type: 'plain_text', text: 'Action Items' },
          },
          {
            type: 'section',
            text: { type: 'mrkdwn', text: 'Please review <@U0000TEST01> release checklist' },
            fields: [
              { type: 'mrkdwn', text: '*Priority*\nHigh' },
              { type: 'mrkdwn', text: '*Owner*\n<@U0000TEST02>' },
            ],
          },
          { type: 'divider' },
          {
            type: 'actions',
            elements: [
              { type: 'button', text: { type: 'plain_text', text: 'Dismiss' } },
            ],
          },
          {
            type: 'context',
            elements: [
              { type: 'mrkdwn', text: 'Generated at 08:30' },
              { type: 'image', image_url: 'https://example.com/icon.png', alt_text: 'Daily Digest' },
            ],
          },
        ],
      },
    ];

    const extracted = extractTextFromSlackBlocks(blocks);
    expect(extracted).toBe(
      [
        '*Morning Brief*\nThursday, Dec 25',
        '*Action Items*',
        'Please review <@U0000TEST01> release checklist\n*Priority*\nHigh\n*Owner*\n<@U0000TEST02>',
        'Generated at 08:30 · Daily Digest',
      ].join('\n\n'),
    );
    expect(extracted).not.toContain('Dismiss');
  });

  it('extracts rich_text sections, lists, quotes, preformatted blocks, and all inline leaf types', () => {
    const blocks = [
      {
        type: 'rich_text',
        elements: [
          {
            type: 'rich_text_section',
            elements: [
              { type: 'text', text: 'Hi ' },
              { type: 'user', user_id: 'U0000TEST01' },
              { type: 'text', text: ', check ' },
              { type: 'link', url: 'https://example.com/pr/42', text: 'PR #42' },
              { type: 'text', text: ' and ' },
              { type: 'link', url: 'https://example.com/status' },
              { type: 'text', text: ' in ' },
              { type: 'channel', channel_id: 'C0000TEST01' },
              { type: 'text', text: ' cc ' },
              { type: 'usergroup', usergroup_id: 'S0000GROUP1' },
              { type: 'text', text: ' ' },
              { type: 'broadcast', range: 'here' },
              { type: 'text', text: ' ' },
              { type: 'emoji', name: 'rocket' },
            ],
          },
          {
            type: 'rich_text_list',
            style: 'bullet',
            elements: [
              {
                type: 'rich_text_section',
                elements: [
                  { type: 'text', text: 'bold ', style: { bold: true } },
                  { type: 'text', text: 'italic', style: { italic: true } },
                  { type: 'text', text: ' ' },
                  { type: 'text', text: 'removed', style: { strike: true } },
                  { type: 'text', text: ' ' },
                  { type: 'text', text: 'pnpm test', style: { code: true } },
                ],
              },
              {
                type: 'rich_text_section',
                elements: [{ type: 'text', text: 'Second bullet' }],
              },
            ],
          },
          {
            type: 'rich_text_quote',
            elements: [{ type: 'text', text: 'Quoted line 1\nQuoted line 2' }],
          },
          {
            type: 'rich_text_preformatted',
            elements: [{ type: 'text', text: 'const status = "ready";' }],
          },
        ],
      },
    ];

    const extracted = extractTextFromSlackBlocks(blocks);
    expect(extracted).toBe(
      [
        'Hi <@U0000TEST01>, check <https://example.com/pr/42|PR #42> and <https://example.com/status> in <#C0000TEST01> cc <!subteam^S0000GROUP1> <!here> :rocket:',
        '• *bold* _italic_ ~removed~ `pnpm test`\n• Second bullet',
        '> Quoted line 1\n> Quoted line 2',
        '```\nconst status = "ready";\n```',
      ].join('\n'),
    );
  });

  it('handles table blocks and best-effort fallback for unknown block types', () => {
    const blocks = [
      {
        type: 'table',
        rows: [
          [
            { type: 'raw_text', text: 'Service' },
            { type: 'raw_text', text: 'State' },
          ],
          [
            {
              type: 'rich_text',
              elements: [
                {
                  type: 'rich_text_section',
                  elements: [{ type: 'text', text: 'Worker', style: { bold: true } }],
                },
              ],
            },
            { type: 'raw_text', text: 'Healthy' },
          ],
        ],
      },
      {
        type: 'custom_card',
        text: { type: 'mrkdwn', text: 'Fallback text field' },
      },
      {
        type: 'custom_callout',
        elements: [{ type: 'mrkdwn', text: 'Notice element text' }],
      },
    ];

    expect(extractTextFromSlackBlocks(blocks)).toBe(
      'Service | State\n*Worker* | Healthy\n\nFallback text field\n\nNotice element text',
    );
  });

  it('extracts attachments with pretext, title/title_link, text, fields, nested blocks, and fallback only when structured fields are empty', () => {
    const structured = extractTextFromSlackAttachments([
      {
        pretext: 'Deployment Alert',
        title: 'Release v2.4.0',
        title_link: 'https://example.com/releases/v2.4.0',
        text: 'Rollout completed cleanly.',
        fields: [
          { title: 'Environment', value: 'Staging' },
          { title: 'Duration', value: '42s' },
        ],
        blocks: [
          { type: 'section', text: { type: 'mrkdwn', text: 'Nested block summary' } },
        ],
        fallback: 'SHOULD NOT APPEAR WHEN STRUCTURED FIELDS EXIST',
      },
    ]);

    expect(structured).toBe(
      [
        'Deployment Alert',
        '<https://example.com/releases/v2.4.0|Release v2.4.0>',
        'Rollout completed cleanly.',
        'Environment: Staging\nDuration: 42s',
        'Nested block summary',
      ].join('\n'),
    );
    expect(structured).not.toContain('SHOULD NOT APPEAR');

    const fallbackOnly = extractTextFromSlackAttachments([
      {
        fallback: 'Legacy fallback summary',
      },
    ]);
    expect(fallbackOnly).toBe('Legacy fallback summary');
  });

  it('enforces bounded recursion depth and bounded output length without splitting UTF-16 surrogate pairs', () => {
    // Build a 15-level deeply nested container payload (> MAX_BLOCK_DEPTH = 6)
    let nested: Record<string, unknown> = {
      type: 'section',
      text: { type: 'plain_text', text: 'DEEP_LEAF_SHOULD_BE_CUT' },
    };
    for (let level = 15; level >= 0; level -= 1) {
      nested = {
        type: 'container',
        title: { type: 'plain_text', text: `Level-${level}` },
        child_blocks: [nested],
      };
    }

    const deepOut = extractTextFromSlackBlocks([nested]);
    expect(deepOut).toContain('*Level-0*');
    expect(deepOut).toContain(`*Level-${MAX_BLOCK_DEPTH}*`);
    expect(deepOut).not.toContain(`*Level-${MAX_BLOCK_DEPTH + 1}*`);
    expect(deepOut).not.toContain('DEEP_LEAF_SHOULD_BE_CUT');

    // Oversized payload with a surrogate-pair emoji right across MAX_EXTRACTED_TEXT_LENGTH
    const boundaryText = `${'a'.repeat(MAX_EXTRACTED_TEXT_LENGTH - 1)}🚀tail`;
    const capped = extractTextFromSlackBlocks([
      { type: 'section', text: { type: 'plain_text', text: boundaryText } },
    ]);
    expect(capped.length).toBe(MAX_EXTRACTED_TEXT_LENGTH - 1);
    expect(capped.endsWith('a')).toBe(true);
  });

  it('prefers non-empty raw.text verbatim and combines blocks + attachments only when raw.text is empty/whitespace', () => {
    expect(
      extractSlackMessageText({
        text: 'Plain Slack message',
        blocks: [{ type: 'header', text: { type: 'plain_text', text: 'Ignored Header' } }],
        attachments: [{ fallback: 'Ignored Attachment' }],
      }),
    ).toBe('Plain Slack message');

    expect(
      extractSlackMessageText({
        text: '   ',
        blocks: [{ type: 'header', text: { type: 'plain_text', text: 'Brief Header' } }],
        attachments: [{ title: 'Extra Note', text: 'Attachment body' }],
      }),
    ).toBe('*Brief Header*\n\n*Extra Note*\nAttachment body');

    expect(extractSlackMessageText({ text: '', blocks: null, attachments: undefined })).toBe('');
    expect(extractSlackMessageText(null)).toBe('');
  });

  it('normalizes Slack search PUA section separators (\\uE005) into clean paragraph breaks', () => {
    expect(
      extractSlackMessageText({
        text: ':clipboard: Header \uE005 Section body \uE005 Footer',
      }),
    ).toBe(':clipboard: Header\n\nSection body\n\nFooter');
  });
});
