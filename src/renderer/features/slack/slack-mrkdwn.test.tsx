// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatSlackPlainPreview, SlackInlinePreview, SlackMessageContent } from './slack-mrkdwn';
import { SlackEmojiVisual } from './SlackEmojiPickerPopover';

afterEach(() => {
  cleanup();
});

describe('Slack mrkdwn parser & renderer', () => {
  it('renders links, mentions, channels, inline code, emphasis, emoji, quotes, lists, and code blocks safely', () => {
    const onOpenUrl = vi.fn();
    const raw = [
      'Hey <@U123|alice> &amp; <!here>, check <https://github.com/org/repo/pull/42|PR #42> in <#C99|infra> :eyes:',
      'Use `pnpm test` with *strict* _mode_ and ~old~ flow (keep snake_case_var intact).',
      '&gt; Quoted reminder with &lt;tag&gt;',
      '- First item :white_check_mark:',
      '- Second item',
      '```ts',
      'const ok = a < b && c > d;',
      '```',
    ].join('\n');

    const { container } = render(<SlackMessageContent text={raw} onOpenUrl={onOpenUrl} />);

    // Clickable Slack link opens via safe callback
    const linkBtn = screen.getByRole('button', { name: 'PR #42' });
    fireEvent.click(linkBtn);
    expect(onOpenUrl).toHaveBeenCalledWith('https://github.com/org/repo/pull/42');

    // Mentions, channel, broadcast, emoji, decoded entities
    expect(screen.getByText('@alice')).toBeInTheDocument();
    expect(screen.getByText('@here')).toBeInTheDocument();
    expect(screen.getByText('#infra')).toBeInTheDocument();
    expect(container.textContent).toContain('👀');
    expect(container.textContent).toContain('✅');
    expect(container.textContent).toContain('snake_case_var');
    expect(container.textContent).toContain('Quoted reminder with <tag>');
    expect(container.querySelector('strong')?.textContent).toBe('strict');
    expect(container.querySelector('em')?.textContent).toBe('mode');
    expect(container.querySelector('del')?.textContent).toBe('old');
    expect(container.querySelector('blockquote')).not.toBeNull();
    expect(container.querySelector('pre code')?.textContent).toContain('const ok = a < b && c > d;');
  });

  it('renders inline bold, italic, and strikethrough adjacent to CJK text without mutating snake_case or math', () => {
    const { container } = render(
      <SlackMessageContent text="这是*重点*和_补充_以及~旧流程~，保留 snake_case_var 和 2*3*4" />,
    );
    expect(container.querySelector('strong')?.textContent).toBe('重点');
    expect(container.querySelector('em')?.textContent).toBe('补充');
    expect(container.querySelector('del')?.textContent).toBe('旧流程');
    expect(container.textContent).toContain('snake_case_var');
    expect(container.textContent).toContain('2*3*4');
  });

  it('never executes javascript: URLs and cleans preview text for the left todo list', () => {
    const onOpenUrl = vi.fn();
    render(<SlackMessageContent text="Try <javascript:alert(1)|evil>" onOpenUrl={onOpenUrl} />);
    expect(screen.queryByRole('button', { name: 'evil' })).not.toBeInTheDocument();

    const preview = formatSlackPlainPreview(
      '> <@U1|dev> 请看 <https://example.com/pr/9|PR #9> *今天* 合并 :rocket: &amp; <#C1|ops>',
    );
    expect(preview).toBe('@dev 请看 PR #9 今天 合并 🚀 & #ops');
  });

  it('keeps multi-word user mentions intact in one pill and renders resolved or unresolved user groups cleanly', () => {
    render(
      <SlackMessageContent
        text="<@U1|jordan wu> <@U2|Noah(devon) Wu> <!subteam^S0000GROUP1|@backend-team> <!subteam^S999>"
      />,
    );

    expect(screen.getByText('@jordan wu')).toBeInTheDocument();
    expect(screen.getByText('@Noah(devon) Wu')).toBeInTheDocument();
    expect(screen.getByText('@backend-team')).toBeInTheDocument();
    const unresolvedGroup = screen.getByText('@S999');
    expect(unresolvedGroup).toBeInTheDocument();
    expect(unresolvedGroup).toHaveAttribute('title', expect.stringContaining('usergroups:read'));
  });

  it('formats enriched Slack mention/channel tags inside code blocks, inline code, and previews without raw IDs while keeping regular code intact', () => {
    const handoffMsg = [
      '可直接复制的 Handoff 草稿：',
      '```<@U0CEV58BZL3|troy-agent> Please review https://github.com/getBigDog/office-agent/pull/1809 in <#C01ENG|eng> cc <!subteam^S01QA|@qa-team>```',
      'Inline `<@U0CEV58BZL3|troy-agent>` and normal `Array<string>` `a < b && c > d` stay safe.',
    ].join('\n');

    const { container } = render(<SlackMessageContent text={handoffMsg} />);
    const preCode = container.querySelector('pre code')?.textContent ?? '';
    expect(preCode).toContain('@troy-agent Please review');
    expect(preCode).toContain('#eng');
    expect(preCode).toContain('@qa-team');
    expect(preCode).not.toContain('U0CEV58BZL3');
    expect(preCode).not.toContain('<@');

    const inlineCodes = Array.from(container.querySelectorAll('p code')).map((n) => n.textContent);
    expect(inlineCodes).toEqual(['@troy-agent', 'Array<string>', 'a < b && c > d']);

    const preview = formatSlackPlainPreview(handoffMsg);
    expect(preview).toContain('[代码: @troy-agent Please review');
    expect(preview).not.toContain('U0CEV58BZL3');
  });

  it('supports nested emphasis wrapping code/mentions/links, \\uE005 dividers, nested bullets, tel: links, extra emojis, single-line fences, and CJK-enclosed URLs', () => {
    const onOpenUrl = vi.fn();
    const raw = [
      ':clipboard: *PR #1809 is merged (`152737a39`) and on dev.* \uE005 *Hold until <@U04H6MC8HU7|Angel He> checks <https://github.com/org/repo/pull/1809|#1809>.*',
      '• *`JOBS_CHAT_STARTED`:* ok :repeat: :point_up: :loudspeaker: :mag_right: :grey_question:',
      '  ◦ nested hollow bullet item',
      '    ▪ deeply nested square bullet',
      '联系 <tel:+393339294948|+393339294948>，链接（https://at-chief.slack.com/archives/C1/p123）',
      '```hello world```',
    ].join('\n');

    const { container } = render(<SlackMessageContent text={raw} onOpenUrl={onOpenUrl} />);

    // 1. Nested *bold* wrapping `code` and <@mention> / <url> — zero stray `*`!
    const strongTexts = Array.from(container.querySelectorAll('strong')).map((n) => n.textContent);
    expect(strongTexts).toContain('PR #1809 is merged (152737a39) and on dev.');
    expect(strongTexts).toContain('Hold until @Angel He checks #1809.');
    expect(strongTexts).toContain('JOBS_CHAT_STARTED:');
    expect(container.textContent).not.toContain('*PR #1809');
    expect(container.textContent).not.toContain(':*');

    // 2. \uE005 PUA control separator cleaned out
    expect(container.textContent).not.toContain('\uE005');

    // 3. Nested lists preserve indent and bullets
    const listItems = Array.from(container.querySelectorAll('li'));
    expect(listItems).toHaveLength(3);
    expect(listItems[1]?.getAttribute('style')).toContain('padding-left: 16px');
    expect(listItems[2]?.getAttribute('style')).toContain('padding-left: 32px');

    // 4. <tel:...> link rendered cleanly without angle brackets
    expect(container.textContent).toContain('+393339294948');
    expect(container.textContent).not.toContain('<tel:');

    // 5. Extra Slack emoji shortcodes mapped
    expect(container.textContent).toContain('📋');
    expect(container.textContent).toContain('🔁');
    expect(container.textContent).toContain('☝️');
    expect(container.textContent).toContain('📢');
    expect(container.textContent).toContain('🔎');
    expect(container.textContent).toContain('❔');

    // 6. Single-line fenced code block MUST NOT eat first word `hello` as language
    expect(container.querySelector('pre code')?.textContent).toBe('hello world');

    // 7. Bare URL inside Chinese parentheses stops before `）`
    const slackBtn = screen.getByRole('button', { name: 'at-chief.slack.com/archives/C1/p123' });
    fireEvent.click(slackBtn);
    expect(onOpenUrl).toHaveBeenCalledWith('https://at-chief.slack.com/archives/C1/p123');

    // 8. Plain preview cleans \uE005, <tel:>, nested bold+code, and single-line fence
    const preview = formatSlackPlainPreview(raw);
    expect(preview).not.toContain('\uE005');
    expect(preview).not.toContain('<tel:');
    expect(preview).not.toContain('*PR #1809');
    expect(preview).toContain('📋 PR #1809 is merged (152737a39) and on dev.');
    expect(preview).toContain('[代码: hello world]');
  });

  it('renders Slack markdown-block syntax (headings, **bold**, ~~strike~~, [label](url)) and collapses long code blocks', () => {
    const onOpenUrl = vi.fn();
    const longCode = Array.from({ length: 20 }, (_, i) => `line_${i + 1}();`).join('\n');
    const raw = [
      '### State of dev',
      '**Deploys**: both are green ([PR #42](https://github.com/acme/demo/pull/42)), ~~old build~~ removed.',
      '```ts',
      longCode,
      '```',
    ].join('\n');

    const { container } = render(<SlackMessageContent text={raw} onOpenUrl={onOpenUrl} />);
    expect(screen.getByText('State of dev')).toBeInTheDocument();
    expect(container.querySelector('strong')?.textContent).toBe('Deploys');
    expect(container.querySelector('del')?.textContent).toBe('old build');

    const mdLink = screen.getByRole('button', { name: 'PR #42' });
    fireEvent.click(mdLink);
    expect(onOpenUrl).toHaveBeenCalledWith('https://github.com/acme/demo/pull/42');

    const expandBtn = screen.getByRole('button', { name: '展开全部 (20 行)' });
    expect(expandBtn).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(expandBtn);
    expect(screen.getByRole('button', { name: '收起' })).toHaveAttribute('aria-expanded', 'true');

    const preview = formatSlackPlainPreview(raw);
    expect(preview).toContain('State of dev Deploys: both are green (PR #42), old build removed.');
    expect(preview).not.toContain('**');
    expect(preview).not.toContain('~~');
  });

  it('renders custom Slack workspace emojis (:lu-seen:, :lu-ship:) inline with image fallback and leaves inline code untouched', () => {
    const customEmojiMap = {
      'lu-seen': 'https://emoji.slack-edge.com/T1/lu-seen/a.gif',
      'lu-ship': 'https://emoji.slack-edge.com/T1/lu-ship/b.gif',
      evil: 'javascript:alert(1)',
    };
    const raw =
      ':lu-ship: *PR #2142 已合并* :lu-seen:，保留代码 `:lu-seen:` 与未知 :unknown-custom: 以及 :evil:';

    const { container } = render(
      <SlackMessageContent text={raw} customEmojiMap={customEmojiMap} />,
    );

    const shipImg = container.querySelector('img[data-slack-inline-emoji="lu-ship"]');
    const seenImg = container.querySelector('img[data-slack-inline-emoji="lu-seen"]');
    expect(shipImg).toHaveAttribute('src', 'https://emoji.slack-edge.com/T1/lu-ship/b.gif');
    expect(seenImg).toHaveAttribute('src', 'https://emoji.slack-edge.com/T1/lu-seen/a.gif');
    // Inline code remains literal, unknown & non-HTTP emoji URLs never become <img>
    expect(container.querySelector('code')?.textContent).toBe(':lu-seen:');
    expect(container.querySelector('img[data-slack-inline-emoji="evil"]')).toBeNull();
    expect(container.textContent).toContain(':unknown-custom:');

    // Image load error degrades cleanly back to `:lu-seen:` text
    fireEvent.error(seenImg!);
    expect(container.querySelector('img[data-slack-inline-emoji="lu-seen"]')).toBeNull();

    // SlackInlinePreview also upgrades custom shortcodes inside compact sidebar preview text
    const { container: previewContainer } = render(
      <SlackInlinePreview text=":lu-seen: 正在排查 *线上告警*" customEmojiMap={customEmojiMap} />,
    );
    expect(
      previewContainer.querySelector('img[data-slack-inline-emoji="lu-seen"]'),
    ).toHaveAttribute('src', 'https://emoji.slack-edge.com/T1/lu-seen/a.gif');
    expect(previewContainer.textContent).toContain('正在排查 线上告警');
  });

  it('SlackEmojiVisual prefers live customEmojiMap URL over stale snapshot imageUrl and falls back when unmapped', () => {
    const { container, rerender } = render(
      <SlackEmojiVisual
        emoji="lu-review"
        imageUrl="https://emoji.slack-edge.com/T1/lu-review/old-404.gif"
        customEmojiMap={{
          'lu-review': 'https://emoji.slack-edge.com/T1/lu-review/new-live.gif',
        }}
      />,
    );
    const img = container.querySelector('img');
    expect(img).toHaveAttribute('src', 'https://emoji.slack-edge.com/T1/lu-review/new-live.gif');

    rerender(
      <SlackEmojiVisual
        emoji="lu-legacy"
        imageUrl="https://emoji.slack-edge.com/T1/lu-legacy/snap.gif"
        customEmojiMap={{
          'lu-review': 'https://emoji.slack-edge.com/T1/lu-review/new-live.gif',
        }}
      />,
    );
    expect(container.querySelector('img')).toHaveAttribute(
      'src',
      'https://emoji.slack-edge.com/T1/lu-legacy/snap.gif',
    );
  });
});
