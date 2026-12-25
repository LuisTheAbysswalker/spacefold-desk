// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { formatSlackPlainPreview, SlackMessageContent } from './slack-mrkdwn';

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
});
