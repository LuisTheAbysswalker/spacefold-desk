import { describe, expect, it } from 'vitest';
import {
  extractGitHubLinksFromText,
  parseGitHubLink,
  stripRedundantGitHubLinkMarkup,
} from './github-link';

describe('github-link parser and markup helpers', () => {
  it('parses PR, Issue, Commit, and Repo URLs accurately', () => {
    expect(parseGitHubLink('https://github.com/acme/demo-app/pull/42/files')).toEqual({
      url: 'https://github.com/acme/demo-app/pull/42',
      kind: 'pull',
      owner: 'acme',
      repo: 'demo-app',
      number: 42,
      key: 'pull:acme/demo-app#42',
    });

    expect(parseGitHubLink('https://github.com/acme/demo-app/issues/108#issuecomment-999')).toEqual(
      {
        url: 'https://github.com/acme/demo-app/issues/108',
        kind: 'issue',
        owner: 'acme',
        repo: 'demo-app',
        number: 108,
        key: 'issue:acme/demo-app#108',
      },
    );

    expect(parseGitHubLink('https://github.com/acme/demo-app/commit/152737a39f12')).toEqual({
      url: 'https://github.com/acme/demo-app/commit/152737a39f12',
      kind: 'commit',
      owner: 'acme',
      repo: 'demo-app',
      sha: '152737a39f12',
      key: 'commit:acme/demo-app@152737a39f12',
    });

    expect(parseGitHubLink('https://www.github.com/acme/demo-app.git')).toEqual({
      url: 'https://github.com/acme/demo-app',
      kind: 'repo',
      owner: 'acme',
      repo: 'demo-app',
      key: 'repo:acme/demo-app',
    });
  });

  it('fails closed on non-GitHub hosts, HTTP, reserved routes, and unsupported subpaths', () => {
    expect(parseGitHubLink('http://github.com/acme/demo-app/pull/42')).toBeNull();
    expect(parseGitHubLink('https://gitlab.com/acme/demo-app/pull/42')).toBeNull();
    expect(parseGitHubLink('https://github.com/settings/tokens')).toBeNull();
    expect(parseGitHubLink('https://github.com/orgs/acme')).toBeNull();
    expect(parseGitHubLink('https://github.com/acme/demo-app/actions/runs/999')).toBeNull();
    expect(parseGitHubLink('https://github.com/acme/demo-app/pull/0')).toBeNull();
    expect(parseGitHubLink('https://github.com/acme/demo-app/commit/zzzzzzz')).toBeNull();
  });

  it('extracts unique links while skipping fenced and inline code spans', () => {
    const text = [
      '- PR：[#42 fix(auth): refresh session](https://github.com/acme/demo-app/pull/42)',
      '代码里的不应提取：`https://github.com/acme/demo-app/issues/99`',
      '```bash',
      'git clone https://github.com/acme/ignored-repo',
      '```',
      '重复 PR：https://github.com/acme/demo-app/pull/42/checks',
      '关联 Commit：https://github.com/acme/demo-app/commit/abcdef1234',
    ].join('\n');

    const extracted = extractGitHubLinksFromText(text);
    expect(extracted).toHaveLength(2);
    expect(extracted[0]?.key).toBe('pull:acme/demo-app#42');
    expect(extracted[1]?.key).toBe('commit:acme/demo-app@abcdef1234');
  });

  it('strips standalone and redundant link wrappers while preserving mid-sentence Markdown links and code', () => {
    const prUrl = 'https://github.com/acme/demo-app/pull/42';
    const links = extractGitHubLinksFromText(prUrl);

    // Mid-sentence semantic Markdown link stays intact in prose
    const inlineProse = `已合并 [#42 fix(auth): refresh session](${prUrl}) 并开启上线监控`;
    expect(stripRedundantGitHubLinkMarkup(inlineProse, links)).toBe(inlineProse);

    // Standalone PR link line (even with title label) is stripped because card renders it right below
    const standaloneTitled = [
      '🎉 PR #42 已合并 · Demo App',
      `- PR：[#42 fix(auth): refresh session](${prUrl})`,
    ].join('\n');
    expect(stripRedundantGitHubLinkMarkup(standaloneTitled, links)).toBe(
      '🎉 PR #42 已合并 · Demo App',
    );

    // Standalone bare PR link line is stripped
    const standalone = ['🚀 PR #42 已通过检查', `- 链接：${prUrl}`, '- 等待合并'].join('\n');
    expect(stripRedundantGitHubLinkMarkup(standalone, links)).toBe(
      ['🚀 PR #42 已通过检查', '- 等待合并'].join('\n'),
    );

    // Parenthesized raw URL and trailing generic link are stripped
    const paren = `已更新 PR #42（${prUrl}）`;
    expect(stripRedundantGitHubLinkMarkup(paren, links)).toBe('已更新 PR #42');

    const trailing = `请看 PR #42 · [查看 PR](${prUrl})`;
    expect(stripRedundantGitHubLinkMarkup(trailing, links)).toBe('请看 PR #42');

    // Inline code untouched
    const withCode = `命令 \`open ${prUrl}\`\n${prUrl}`;
    expect(stripRedundantGitHubLinkMarkup(withCode, links)).toBe(`命令 \`open ${prUrl}\``);
  });
});
