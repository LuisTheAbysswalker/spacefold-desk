import { describe, expect, it } from 'vitest';
import {
  buildSlackPermalinkCacheKey,
  extractSlackPermalinksFromText,
  findMatchingSlackTodoByPermalink,
  parseSlackPermalink,
  stripRedundantSlackPermalinkMarkup,
} from './slack-permalink';

describe('slack-permalink parser and markup helpers', () => {
  it('parses channel, private group, DM, and threaded Slack permalinks strictly', () => {
    const threaded = parseSlackPermalink(
      'https://acme.slack.com/archives/C01ENG001/p1798261315870959?thread_ts=1798260281.003499&cid=C01ENG001',
    );
    expect(threaded).toEqual({
      permalink:
        'https://acme.slack.com/archives/C01ENG001/p1798261315870959?thread_ts=1798260281.003499&cid=C01ENG001',
      workspaceSlug: 'acme',
      channelId: 'C01ENG001',
      messageTs: '1798261315.870959',
      threadTs: '1798260281.003499',
      key: 'C01ENG001:1798261315.870959:1798260281.003499',
    });

    const dm = parseSlackPermalink('https://acme-team.slack.com/archives/D01DM0009/p1733300000000100');
    expect(dm).not.toBeNull();
    expect(dm?.channelId).toBe('D01DM0009');
    expect(dm?.messageTs).toBe('1733300000.000100');
    expect(dm?.threadTs).toBeNull();

    // Handles trailing punctuation cleanly
    const punctuated = parseSlackPermalink(
      'https://acme.slack.com/archives/G01PRIV01/p1733300000000200）',
    );
    expect(punctuated?.channelId).toBe('G01PRIV01');
    expect(punctuated?.messageTs).toBe('1733300000.000200');
  });

  it('fails closed on non-Slack, insecure HTTP, reserved hosts, or malformed URLs', () => {
    expect(parseSlackPermalink('http://acme.slack.com/archives/C01ENG001/p1733300000000100')).toBeNull();
    expect(parseSlackPermalink('https://evil.example.com/archives/C01ENG001/p1733300000000100')).toBeNull();
    expect(parseSlackPermalink('https://files.slack.com/archives/C01ENG001/p1733300000000100')).toBeNull();
    expect(parseSlackPermalink('https://api.slack.com/archives/C01ENG001/p1733300000000100')).toBeNull();
    expect(parseSlackPermalink('https://acme.slack.com/archives/X01INVALID/p1733300000000100')).toBeNull();
    expect(parseSlackPermalink('https://acme.slack.com/archives/C01ENG001/not-a-ts')).toBeNull();
    expect(parseSlackPermalink('javascript:alert(1)')).toBeNull();
    expect(buildSlackPermalinkCacheKey({ channelId: 'c01eng001', messageTs: '1700000000.000100' })).toBe(
      'C01ENG001:1700000000.000100:',
    );
  });

  it('extracts unique permalinks while skipping fenced/inline code blocks and self-references', () => {
    const text = [
      '已回复：`@bot merge` · [查看原消息](https://acme.slack.com/archives/C01ENG001/p1798261315870959?thread_ts=1798260281.003499&cid=C01ENG001)',
      '代码里的链接不应提取：`https://acme.slack.com/archives/C01CODE01/p1733300000000100`',
      '```text',
      'https://acme.slack.com/archives/C01CODE02/p1733300000000200',
      '```',
      '重复链接：https://acme.slack.com/archives/C01ENG001/p1798261315870959?thread_ts=1798260281.003499',
      '自身消息：https://acme.slack.com/archives/C01SELF01/p1733300000000999',
      'Slack 隐形锚点：<https://acme.slack.com/archives/C01ENG002/p1733300000000300|\u200b>',
    ].join('\n');

    const extracted = extractSlackPermalinksFromText(text, {
      excludeChannelId: 'C01SELF01',
      excludeMessageTs: '1733300000.000999',
    });

    expect(extracted).toHaveLength(2);
    expect(extracted[0]?.channelId).toBe('C01ENG001');
    expect(extracted[0]?.threadTs).toBe('1798260281.003499');
    expect(extracted[1]?.channelId).toBe('C01ENG002');
  });

  it('strips redundant link wrappers cleanly while preserving code blocks and inline prose', () => {
    const url =
      'https://acme.slack.com/archives/C01ENG001/p1798261315870959?thread_ts=1798260281.003499&cid=C01ENG001';
    const permalinks = extractSlackPermalinksFromText(url);

    // 1. Markdown trailing generic link
    const mdMsg = [
      '🚀 **PR #1830 已通过审查**',
      `- 已回复：\`@reviewer merge\` · [查看原消息](${url})`,
      '- 合并后将自动开启监控。',
    ].join('\n');
    expect(stripRedundantSlackPermalinkMarkup(mdMsg, permalinks)).toBe(
      ['🚀 **PR #1830 已通过审查**', '- 已回复：`@reviewer merge`', '- 合并后将自动开启监控。'].join(
        '\n',
      ),
    );

    // 2. Parenthesized raw URL (historical notification format)
    const parenMsg = `- 已回复：\`@reviewer merge\`（${url}）`;
    expect(stripRedundantSlackPermalinkMarkup(parenMsg, permalinks)).toBe(
      '- 已回复：`@reviewer merge`',
    );

    // 3. Standalone link line + invisible mrkdwn anchor
    const standaloneMsg = [
      '请看这条消息',
      `- 消息链接：${url}`,
      `<${url}|\u200b>`,
    ].join('\n');
    expect(stripRedundantSlackPermalinkMarkup(standaloneMsg, permalinks)).toBe('请看这条消息');

    // 4. Inline code block remains untouched
    const codeMsg = `示例 \`${url}\`\n${url}`;
    expect(stripRedundantSlackPermalinkMarkup(codeMsg, permalinks)).toBe(`示例 \`${url}\``);

    // 5. Custom descriptive Markdown link is preserved intact (not mangled by paren stripping)
    const customLinkMsg = `请参考 [发布窗口讨论](${url}) 中的结论`;
    expect(stripRedundantSlackPermalinkMarkup(customLinkMsg, permalinks)).toBe(customLinkMsg);

    // 6. Bare slack.com fallback permalink works cleanly
    const bareSlack = parseSlackPermalink('https://slack.com/archives/C12345/p1733300000000100');
    expect(bareSlack?.channelId).toBe('C12345');
    expect(bareSlack?.messageTs).toBe('1733300000.000100');
  });

  it('matches local Slack todos by exact message first, then same thread', () => {
    const todos = [
      { id: 1, channelId: 'C01ENG001', messageTs: '1798260281.003499', threadTs: null },
      { id: 2, channelId: 'C01ENG001', messageTs: '1798261315.870959', threadTs: '1798260281.003499' },
    ];
    const replyLink = parseSlackPermalink(
      'https://acme.slack.com/archives/C01ENG001/p1798261315870959?thread_ts=1798260281.003499',
    )!;
    expect(findMatchingSlackTodoByPermalink(todos, replyLink)?.id).toBe(2);

    const otherReplyLink = parseSlackPermalink(
      'https://acme.slack.com/archives/C01ENG001/p1798269999000001?thread_ts=1798260281.003499',
    )!;
    expect(findMatchingSlackTodoByPermalink(todos, otherReplyLink)?.id).toBe(1);
  });
});
