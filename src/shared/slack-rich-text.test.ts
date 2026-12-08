import { describe, expect, it } from 'vitest';
import {
  applySlackFormatCommand,
  applySlackLinkInsert,
  buildSlackRichTextBlocks,
  handleSlackRichEnter,
  handleSlackRichPaste,
  hasRichSlackFormatting,
  normalizeSafeSlackLinkUrl,
  normalizeToSlackMrkdwn,
} from './slack-rich-text';

describe('slack-rich-text editing commands', () => {
  it('wraps, unwraps, and trims outer spaces cleanly for inline Slack markers', () => {
    // Wrap selection (keeping surrounding space outside `*...*`)
    expect(applySlackFormatCommand('请看 重点 内容', 2, 6, 'bold')).toEqual({
      nextText: '请看 *重点* 内容',
      selectionStart: 4,
      selectionEnd: 6,
    });

    // Toggle OFF when selection is directly inside `*...*`
    expect(applySlackFormatCommand('请看 *重点* 内容', 4, 6, 'bold')).toEqual({
      nextText: '请看 重点 内容',
      selectionStart: 3,
      selectionEnd: 5,
    });

    // Toggle OFF when selection includes markers
    expect(applySlackFormatCommand('_italic_', 0, 8, 'italic')).toEqual({
      nextText: 'italic',
      selectionStart: 0,
      selectionEnd: 6,
    });

    // Collapsed cursor inserts empty pair with caret inside
    expect(applySlackFormatCommand('hi ', 3, 3, 'code')).toEqual({
      nextText: 'hi ``',
      selectionStart: 4,
      selectionEnd: 4,
    });

    expect(applySlackFormatCommand('old', 0, 3, 'strike')).toEqual({
      nextText: '~old~',
      selectionStart: 1,
      selectionEnd: 4,
    });
  });

  it('toggles quote, bullet, ordered lists, and code blocks across single or multiple lines', () => {
    const bulleted = applySlackFormatCommand('第一项\n第二项', 0, 7, 'bullet');
    expect(bulleted.nextText).toBe('- 第一项\n- 第二项');

    // Switch bullet -> ordered cleanly
    const ordered = applySlackFormatCommand(bulleted.nextText, 0, bulleted.nextText.length, 'ordered');
    expect(ordered.nextText).toBe('1. 第一项\n2. 第二项');

    // Toggle ordered off
    const unwrapped = applySlackFormatCommand(ordered.nextText, 0, ordered.nextText.length, 'ordered');
    expect(unwrapped.nextText).toBe('第一项\n第二项');

    // Quote toggle on & off
    const quoted = applySlackFormatCommand('注意回滚窗口', 0, 6, 'quote');
    expect(quoted.nextText).toBe('> 注意回滚窗口');
    expect(applySlackFormatCommand(quoted.nextText, 0, quoted.nextText.length, 'quote').nextText).toBe(
      '注意回滚窗口',
    );

    // Code block wrap & unwrap
    const fenced = applySlackFormatCommand('pnpm test', 0, 9, 'codeblock');
    expect(fenced.nextText).toBe('```\npnpm test\n```');
    expect(applySlackFormatCommand(fenced.nextText, 0, fenced.nextText.length, 'codeblock').nextText).toBe(
      'pnpm test',
    );
  });

  it('inserts safe Slack links and rejects unsafe URL schemes', () => {
    expect(normalizeSafeSlackLinkUrl('github.com/org/repo/pull/747')).toBe(
      'https://github.com/org/repo/pull/747',
    );
    expect(normalizeSafeSlackLinkUrl('javascript:alert(1)')).toBeNull();
    expect(normalizeSafeSlackLinkUrl('data:text/html,hi')).toBeNull();

    expect(
      applySlackLinkInsert('check PR now', 6, 8, 'https://github.com/org/repo/pull/747', 'PR #747'),
    ).toEqual({
      nextText: 'check <https://github.com/org/repo/pull/747|PR #747> now',
      selectionStart: 52,
      selectionEnd: 52,
    });
    expect(applySlackLinkInsert('hi', 0, 2, 'javascript:alert(1)', 'evil')).toBeNull();
  });

  it('auto-continues and exits lists & blockquotes on Enter, and turns URL pastes on selected text into Slack links', () => {
    expect(handleSlackRichEnter('- first item', 12, 12)).toEqual({
      nextText: '- first item\n- ',
      selectionStart: 15,
      selectionEnd: 15,
    });
    expect(handleSlackRichEnter('- first\n- ', 10, 10)).toEqual({
      nextText: '- first\n',
      selectionStart: 8,
      selectionEnd: 8,
    });
    expect(handleSlackRichEnter('1. step one', 11, 11)).toEqual({
      nextText: '1. step one\n2. ',
      selectionStart: 15,
      selectionEnd: 15,
    });
    expect(handleSlackRichEnter('> quoted line', 13, 13)).toEqual({
      nextText: '> quoted line\n> ',
      selectionStart: 16,
      selectionEnd: 16,
    });
    expect(handleSlackRichEnter('plain line', 10, 10)).toBeNull();

    expect(handleSlackRichPaste('看下 PR #747 吧', 3, 10, 'https://github.com/org/repo/pull/747')).toEqual({
      nextText: '看下 <https://github.com/org/repo/pull/747|PR #747> 吧',
      selectionStart: 49,
      selectionEnd: 49,
    });
    expect(handleSlackRichPaste('看下 PR #747', 3, 10, 'plain text')).toBeNull();
  });
});

describe('Slack mrkdwn normalization & rich_text Block Kit compiler', () => {
  it('normalizes standard Markdown into Slack mrkdwn while protecting code and Slack tokens', () => {
    const input = [
      '## 发布清单',
      '请 <@U123> 和 <!subteam^S_QA> 核对 **生产配置**、~~旧开关~~ 与 [PR #747](https://github.com/org/repo/pull/747)',
      '保留 `const p = a ** b` 与 snake_case_var',
      '```ts',
      'const bold = "**not markdown**";',
      '```',
    ].join('\n');

    const normalized = normalizeToSlackMrkdwn(input, { stripFenceLanguage: true });
    expect(normalized).toBe(
      [
        '*发布清单*',
        '请 <@U123> 和 <!subteam^S_QA> 核对 *生产配置*、~旧开关~ 与 <https://github.com/org/repo/pull/747|PR #747>',
        '保留 `const p = a ** b` 与 snake_case_var',
        '```',
        'const bold = "**not markdown**";',
        '```',
      ].join('\n'),
    );
  });

  it('returns undefined blocks for plain text and compiles rich messages into schema-valid Slack rich_text blocks', () => {
    expect(hasRichSlackFormatting('收到，马上看')).toBe(false);
    expect(buildSlackRichTextBlocks('收到，马上看')).toBeUndefined();
    expect(buildSlackRichTextBlocks('<@U123> 收到')).toBeUndefined();

    const richInput = [
      '<@U123> <!subteam^S_QA> <!here> 请看 *重点*、*_粗斜_*、~旧方案~、`pnpm test` 和 <https://github.com/org/repo/pull/747|PR #747> :rocket:',
      '- 第一项检查',
      '- 第二项检查',
      '  - 子项检查',
      '1. 先灰度',
      '2. 再全量',
      '> 变更窗口：今晚 22:00',
      '```',
      'pnpm build && pnpm test',
      '```',
    ].join('\n');

    const blocks = buildSlackRichTextBlocks(richInput);
    expect(blocks).toHaveLength(1);
    const root = blocks?.[0];
    expect(root?.type).toBe('rich_text');
    expect(root?.elements.map((e) => e.type)).toEqual([
      'rich_text_section',
      'rich_text_list',
      'rich_text_list',
      'rich_text_list',
      'rich_text_quote',
      'rich_text_preformatted',
    ]);

    const firstSection = root?.elements[0];
    expect(firstSection?.type).toBe('rich_text_section');
    if (firstSection?.type === 'rich_text_section') {
      expect(firstSection.elements).toEqual(
        expect.arrayContaining([
          { type: 'user', user_id: 'U123' },
          { type: 'usergroup', usergroup_id: 'S_QA' },
          { type: 'broadcast', range: 'here' },
          { type: 'text', text: '重点', style: { bold: true } },
          { type: 'text', text: '粗斜', style: { bold: true, italic: true } },
          { type: 'text', text: '旧方案', style: { strike: true } },
          { type: 'text', text: 'pnpm test', style: { code: true } },
          { type: 'link', url: 'https://github.com/org/repo/pull/747', text: 'PR #747' },
          { type: 'emoji', name: 'rocket' },
        ]),
      );
    }

    const nestedList = root?.elements[2];
    expect(nestedList).toMatchObject({
      type: 'rich_text_list',
      style: 'bullet',
      indent: 1,
    });

    const orderedList = root?.elements[3];
    expect(orderedList).toMatchObject({
      type: 'rich_text_list',
      style: 'ordered',
    });

    const codeBlock = root?.elements[5];
    expect(codeBlock).toEqual({
      type: 'rich_text_preformatted',
      elements: [{ type: 'text', text: 'pnpm build && pnpm test' }],
    });
  });

  it('preserves multi-paragraph blank lines, compiles segmented ordered list offsets, and supports mailto links', () => {
    // 1. Multi-paragraph blank lines preserved inside rich_text_section (1 blank line = \n\n, 2 blank lines = \n\n\n)
    const multiPara = '*第一段*\n\n第二段内容\n\n\n第三段内容';
    const paraBlocks = buildSlackRichTextBlocks(multiPara);
    expect(paraBlocks).toHaveLength(1);
    expect(paraBlocks?.[0]?.elements).toEqual([
      {
        type: 'rich_text_section',
        elements: [
          { type: 'text', text: '第一段', style: { bold: true } },
          { type: 'text', text: '\n\n第二段内容\n\n\n第三段内容' },
        ],
      },
    ]);

    // Blank line between paragraph and list does NOT leak trailing newline into paragraph
    const paraBeforeList = '*说明*\n\n- 条目一';
    const mixedBlocks = buildSlackRichTextBlocks(paraBeforeList);
    expect(mixedBlocks?.[0]?.elements).toEqual([
      {
        type: 'rich_text_section',
        elements: [{ type: 'text', text: '说明', style: { bold: true } }],
      },
      {
        type: 'rich_text_list',
        style: 'bullet',
        elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: '条目一' }] }],
      },
    ]);

    // 2. Segmented ordered list preserves 0-based `offset` across nested lists, code blocks, and numbering jumps
    const segmentedOrdered = [
      '1. 先备份',
      '2. 再迁移',
      '  - 注意只读窗口',
      '3. 验证健康检查',
      '4. 切换流量',
      '```',
      'curl -sSf /healthz',
      '```',
      '5. 观察监控',
      '8. 清理旧资源',
    ].join('\n');
    const orderedBlocks = buildSlackRichTextBlocks(segmentedOrdered);
    expect(orderedBlocks?.[0]?.elements).toEqual([
      {
        type: 'rich_text_list',
        style: 'ordered',
        elements: [
          { type: 'rich_text_section', elements: [{ type: 'text', text: '先备份' }] },
          { type: 'rich_text_section', elements: [{ type: 'text', text: '再迁移' }] },
        ],
      },
      {
        type: 'rich_text_list',
        style: 'bullet',
        indent: 1,
        elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: '注意只读窗口' }] }],
      },
      {
        type: 'rich_text_list',
        style: 'ordered',
        offset: 2,
        elements: [
          { type: 'rich_text_section', elements: [{ type: 'text', text: '验证健康检查' }] },
          { type: 'rich_text_section', elements: [{ type: 'text', text: '切换流量' }] },
        ],
      },
      {
        type: 'rich_text_preformatted',
        elements: [{ type: 'text', text: 'curl -sSf /healthz' }],
      },
      {
        type: 'rich_text_list',
        style: 'ordered',
        offset: 4,
        elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: '观察监控' }] }],
      },
      {
        type: 'rich_text_list',
        style: 'ordered',
        offset: 7,
        elements: [{ type: 'rich_text_section', elements: [{ type: 'text', text: '清理旧资源' }] }],
      },
    ]);

    // 3. `mailto:` link tokens (labeled, bare, and normalized from Markdown) compile faithfully; invalid schemes stay rejected
    const normalizedMailto = normalizeToSlackMrkdwn(
      '请联系 [值班运维](mailto:ops@example.com) 或 <mailto:sec@example.com>（拒绝 <mailto:invalid>）',
    );
    expect(normalizedMailto).toBe(
      '请联系 <mailto:ops@example.com|值班运维> 或 <mailto:sec@example.com>（拒绝 <mailto:invalid>）',
    );
    expect(hasRichSlackFormatting(normalizedMailto)).toBe(true);
    const mailtoBlocks = buildSlackRichTextBlocks(normalizedMailto);
    expect(mailtoBlocks?.[0]?.elements).toEqual([
      {
        type: 'rich_text_section',
        elements: [
          { type: 'text', text: '请联系 ' },
          { type: 'link', url: 'mailto:ops@example.com', text: '值班运维' },
          { type: 'text', text: ' 或 ' },
          { type: 'link', url: 'mailto:sec@example.com' },
          { type: 'text', text: '（拒绝 <mailto:invalid>）' },
        ],
      },
    ]);
  });
});
