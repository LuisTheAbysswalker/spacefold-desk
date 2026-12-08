// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LocalImMessage, SpacefoldDeskImApi } from '../../../shared/local-im-types';
import { ImMarkdownContent, formatImPlainPreview } from './im-markdown';
import { stabilizeStreamingMarkdown } from './useSmoothStreamText';
import {
  applySlashCommandSelection,
  detectActiveSlashCommand,
  filterSlashCommands,
} from './im-slash-commands';
import {
  applyRemoteImDraftUpdate,
  applyStreamFrameToMessages,
  chatScopeKey,
  createImComposerCache,
  flushPendingImDraft,
  getDraftEntry,
  insertOptimisticUserMessage,
  reconcileCanonicalMessage,
  resolveDeliveryTick,
  schedulePersistImDraft,
  type ImDisplayMessage,
} from './im-ui-utils';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function makeMessage(overrides: Partial<LocalImMessage>): LocalImMessage {
  return {
    id: 'msg-1',
    seq: 1,
    chatId: 'assistant:main',
    topicId: null,
    clientMsgId: null,
    senderRole: 'assistant',
    senderName: 'Agent',
    msgKind: 'text',
    textMd: 'hello',
    card: null,
    replyToId: null,
    replyTo: null,
    attachments: [],
    reactionState: null,
    status: 'final',
    createdAt: '2026-12-08T10:00:00.000Z',
    editedAt: null,
    ...overrides,
  };
}

describe('im-ui-utils: SSE/HTTP ordering race & draft sync invariants', () => {
  it('never inverts [User, Assistant] when SSE assistant seq arrives BEFORE HTTP 200 user response', () => {
    const base: ImDisplayMessage[] = [
      makeMessage({ id: 'm-9', seq: 9, senderRole: 'assistant', textMd: 'prior' }),
    ];

    // 1. User sends message -> optimistic entry anchored at 9.1
    const afterOptimistic = insertOptimisticUserMessage(base, {
      chatId: 'assistant:main',
      clientMsgId: 'client-10',
      text: 'run build',
    });
    expect(afterOptimistic.map((m) => m.id)).toEqual(['m-9', 'client-10']);

    // 2. SSE pushes assistant message seq=11 BEFORE HTTP 200 resolves user seq=10
    const afterEarlyAssistant = reconcileCanonicalMessage(
      afterOptimistic,
      makeMessage({ id: 'm-11', seq: 11, senderRole: 'assistant', textMd: 'building...' }),
    );
    expect(afterEarlyAssistant.map((m) => m.id)).toEqual(['m-9', 'client-10', 'm-11']);

    // 3. HTTP 200 finally arrives with canonical user message seq=10 & matching clientMsgId
    const afterHttp200 = reconcileCanonicalMessage(
      afterEarlyAssistant,
      makeMessage({
        id: 'm-10',
        seq: 10,
        clientMsgId: 'client-10',
        senderRole: 'user',
        textMd: 'run build',
        status: 'sent',
      }),
    );
    expect(afterHttp200.map((m) => m.id)).toEqual(['m-9', 'm-10', 'm-11']);
    expect(afterHttp200.filter((m) => m.clientMsgId === 'client-10')).toHaveLength(1);
  });

  it('orders SSE im_stream frame after optimistic user message and deduplicates on canonical finalize', () => {
    const base: ImDisplayMessage[] = [makeMessage({ id: 'm-5', seq: 5 })];
    const withUser = insertOptimisticUserMessage(base, {
      chatId: 'assistant:main',
      clientMsgId: 'c-6',
      text: 'explain',
    });
    const withStream = applyStreamFrameToMessages(withUser, {
      chatId: 'assistant:main',
      topicId: null,
      messageId: 'm-7',
      textMd: 'Streaming chunk...',
      status: 'streaming',
      activeTool: 'read_file',
    });
    expect(withStream.map((m) => m.id)).toEqual(['m-5', 'c-6', 'm-7']);
    expect(withStream[2]?._activeTool).toBe('read_file');

    const withCanonicalUser = reconcileCanonicalMessage(
      withStream,
      makeMessage({ id: 'm-6', seq: 6, clientMsgId: 'c-6', senderRole: 'user', textMd: 'explain' }),
    );
    // U3: MUST preserve [User(6), Assistant(streaming)] even BEFORE assistant canonical seq arrives!
    expect(withCanonicalUser.map((m) => m.id)).toEqual(['m-5', 'm-6', 'm-7']);

    const withCanonicalAsst = reconcileCanonicalMessage(
      withCanonicalUser,
      makeMessage({ id: 'm-7', seq: 7, senderRole: 'assistant', textMd: 'Final answer' }),
    );
    expect(withCanonicalAsst.map((m) => m.id)).toEqual(['m-5', 'm-6', 'm-7']);
    expect(withCanonicalAsst[2]?.textMd).toBe('Final answer');
  });

  it('prevents [Assistant, User] inversion when remote SSE stream precedes canonical user message', () => {
    const base: ImDisplayMessage[] = [makeMessage({ id: 'm-5', seq: 5 })];
    const withStreamFirst = applyStreamFrameToMessages(base, {
      chatId: 'assistant:main',
      topicId: null,
      messageId: 'm-7',
      textMd: 'Working on mobile prompt...',
      status: 'streaming',
    });
    expect(withStreamFirst.map((m) => m.id)).toEqual(['m-5', 'm-7']);

    const afterUserLands = reconcileCanonicalMessage(
      withStreamFirst,
      makeMessage({ id: 'm-6', seq: 6, senderRole: 'user', textMd: 'from mobile' }),
    );
    expect(afterUserLands.map((m) => m.id)).toEqual(['m-5', 'm-6', 'm-7']);
  });

  it('removes ephemeral stream placeholder immediately on aborted/failed frames and never conjures phantom bubbles', () => {
    const base: ImDisplayMessage[] = [makeMessage({ id: 'm-5', seq: 5 })];
    const streaming = applyStreamFrameToMessages(base, {
      chatId: 'assistant:main',
      topicId: null,
      messageId: 'm-stream-stop',
      textMd: '✨ **Antigravity** · `neon-med`\n\n🧠 思考中…',
      status: 'streaming',
    });
    expect(streaming.map((m) => m.id)).toEqual(['m-5', 'm-stream-stop']);

    // Aborted frame clears placeholder cleanly (even if a legacy engine leaked statusSummary text)
    const afterAbort = applyStreamFrameToMessages(streaming, {
      chatId: 'assistant:main',
      topicId: null,
      messageId: 'm-stream-stop',
      textMd: '✨ **Antigravity** · `neon-med` · 7.6s\n\n✅ 处理完成',
      status: 'aborted',
    });
    expect(afterAbort.map((m) => m.id)).toEqual(['m-5']);

    // Out-of-order terminal frame without an active placeholder never inserts a phantom bubble
    const afterStrayFailed = applyStreamFrameToMessages(afterAbort, {
      chatId: 'assistant:main',
      topicId: null,
      messageId: 'm-never-existed',
      textMd: 'stray',
      status: 'failed',
    });
    expect(afterStrayFailed.map((m) => m.id)).toEqual(['m-5']);

    // Canonical abort system pill also prunes any lingering stream placeholder if SSE missed im_stream(aborted)
    const afterSystemAbort = reconcileCanonicalMessage(
      streaming,
      makeMessage({
        id: 'm-6',
        seq: 6,
        senderRole: 'system',
        msgKind: 'system',
        status: 'aborted',
        textMd: '已停止当前任务',
      }),
    );
    expect(afterSystemAbort.map((m) => m.id)).toEqual(['m-5', 'm-6']);
  });

  it('skips stale remote draft_updated while local debounce timer is active and flushes on switch', () => {
    vi.useFakeTimers();
    const saveDraft = vi.fn(async () => ({ ok: true as const, pts: 1 }));
    const mockImApi = { saveDraft } as unknown as SpacefoldDeskImApi;
    const cache = createImComposerCache();
    const scope = chatScopeKey('assistant:main', null);

    cache.draftsByScope[scope] = { text: 'local typing', replyTo: null, attachments: [] };
    schedulePersistImDraft(mockImApi, cache, 'assistant:main', null);

    // Remote draft arrives while local debounce is still pending -> MUST NOT overwrite
    applyRemoteImDraftUpdate(cache, 'assistant:main', null, 'stale remote draft');
    expect(getDraftEntry(cache, scope).text).toBe('local typing');

    // Flushing immediately persists local text and clears timer
    flushPendingImDraft(mockImApi, cache, 'assistant:main', null);
    expect(saveDraft).toHaveBeenCalledTimes(1);
    expect(saveDraft).toHaveBeenCalledWith({
      chatId: 'assistant:main',
      topicId: undefined,
      text: 'local typing',
      replyToId: null,
    });

    // Now that debounce timer is cleared, remote updates apply cleanly
    applyRemoteImDraftUpdate(cache, 'assistant:main', null, 'synced from mobile');
    expect(getDraftEntry(cache, scope).text).toBe('synced from mobile');
  });

  it('resolves all five delivery & agent reaction tick states accurately', () => {
    expect(resolveDeliveryTick(makeMessage({ senderRole: 'user', status: 'sending' }))?.symbol).toBe('⏱');
    expect(resolveDeliveryTick(makeMessage({ senderRole: 'user', status: 'sent' }))?.symbol).toBe('✓');
    expect(resolveDeliveryTick(makeMessage({ senderRole: 'user', status: 'sent', reactionState: 'queued' }))?.symbol).toBe('🫡');
    expect(resolveDeliveryTick(makeMessage({ senderRole: 'user', status: 'sent', reactionState: 'working' }))?.symbol).toBe('👀');
    expect(resolveDeliveryTick(makeMessage({ senderRole: 'user', status: 'final', reactionState: 'done' }))?.symbol).toBe('✓✓');
    expect(resolveDeliveryTick(makeMessage({ senderRole: 'user', status: 'failed' }))?.symbol).toBe('!');
    expect(resolveDeliveryTick(makeMessage({ senderRole: 'assistant' }))).toBeNull();
  });
});

describe('im-slash-commands', () => {
  it('detects, filters, and applies leading slash commands cleanly', () => {
    const active = detectActiveSlashCommand('/re', 3);
    expect(active).toEqual({ query: 're', start: 0, end: 3 });

    const matches = filterSlashCommands(active!.query);
    expect(matches[0]?.command).toBe('/remember');

    const applied = applySlashCommandSelection('/re', active!, matches[0]!);
    expect(applied.nextText).toBe('/remember ');
    expect(applied.nextCursorPos).toBe(10);

    // Must not trigger mid-argument after whitespace
    expect(detectActiveSlashCommand('/cd /tmp', 8)).toBeNull();
  });
});

describe('ImMarkdownContent', () => {
  it('renders code blocks with copy button, clickable file:/// chips, and safe http links', () => {
    const onOpenFileChip = vi.fn();
    const onOpenUrl = vi.fn();
    const onCopyCode = vi.fn();

    const md = [
      '## 架构变更',
      '请查看 [设计文档](file:///workspace/docs/plan.md) 或 file:///workspace/src/app.ts 。',
      '外部链接：[官网](https://example.com) 以及 [恶意](javascript:alert(1))。',
      '```ts',
      'const ok = true;',
      '```',
    ].join('\n');

    render(
      <ImMarkdownContent
        text={md}
        onOpenFileChip={onOpenFileChip}
        onOpenUrl={onOpenUrl}
        onCopyCode={onCopyCode}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '设计文档' }));
    expect(onOpenFileChip).toHaveBeenCalledWith('file:///workspace/docs/plan.md', '设计文档');

    fireEvent.click(screen.getByRole('button', { name: 'src/app.ts' }));
    expect(onOpenFileChip).toHaveBeenCalledWith('file:///workspace/src/app.ts', 'src/app.ts');

    fireEvent.click(screen.getByRole('button', { name: '官网' }));
    expect(onOpenUrl).toHaveBeenCalledWith('https://example.com');

    // javascript: link is rendered as inert text, never a clickable button
    expect(screen.queryByRole('button', { name: '恶意' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '复制代码' }));
    expect(onCopyCode).toHaveBeenCalledWith('const ok = true;');

    expect(formatImPlainPreview('**标题** `code` [link](https://a.com)')).toBe('标题 code link');
  });

  it('preserves live reactionState during HTTP 200 reconciliation and stabilizes partial streaming markdown', () => {
    const withLiveReaction: ImDisplayMessage[] = [
      makeMessage({ id: 'm-1', seq: 1, senderRole: 'user', reactionState: 'working' }),
    ];
    // Stale HTTP 200 returns reactionState: null -> must NOT clobber live 'working' reaction
    const reconciled = reconcileCanonicalMessage(
      withLiveReaction,
      makeMessage({ id: 'm-1', seq: 1, senderRole: 'user', reactionState: null }),
    );
    expect(reconciled[0]?.reactionState).toBe('working');

    expect(stabilizeStreamingMarkdown('正在分析 **核心架构')).toBe('正在分析 **核心架构**');
    expect(stabilizeStreamingMarkdown('执行 `pnpm build')).toBe('执行 `pnpm build`');
    expect(stabilizeStreamingMarkdown('**修改 `ImComposer')).toBe('**修改 `ImComposer`**');
    expect(stabilizeStreamingMarkdown('执行 `**not bold')).toBe('执行 `**not bold`');
    expect(stabilizeStreamingMarkdown('```ts\nconst x = `unclosed')).toBe('```ts\nconst x = `unclosed');
  });

  it('renders bold, italic, and strikethrough wrapping inline code and links without leaking markers', () => {
    const onOpenUrl = vi.fn();
    const onOpenFileChip = vi.fn();

    const md = [
      '请 **修改 `ImComposer.tsx` 文件** 并查阅 **[官方文档](https://example.com/docs)**。',
      '同时 **[设计稿](file:///workspace/docs/spec.md)** 与 ~~移除 `legacyFn` 接口~~ 以及 *强调 `token` 参数*。',
    ].join('\n');

    const { container } = render(
      <ImMarkdownContent
        text={md}
        onOpenUrl={onOpenUrl}
        onOpenFileChip={onOpenFileChip}
      />,
    );

    // Zero leaked emphasis markers
    expect(container.textContent).not.toContain('**');
    expect(container.textContent).not.toContain('~~');

    const strongs = Array.from(container.querySelectorAll('strong'));
    expect(strongs).toHaveLength(3);
    expect(strongs[0]?.querySelector('code')?.textContent).toBe('ImComposer.tsx');
    expect(strongs[0]?.textContent).toBe('修改 ImComposer.tsx 文件');

    const docBtn = strongs[1]?.querySelector('button');
    expect(docBtn?.textContent).toBe('官方文档');
    fireEvent.click(docBtn!);
    expect(onOpenUrl).toHaveBeenCalledWith('https://example.com/docs');

    const fileBtn = strongs[2]?.querySelector('button');
    expect(fileBtn?.textContent).toBe('设计稿');
    fireEvent.click(fileBtn!);
    expect(onOpenFileChip).toHaveBeenCalledWith('file:///workspace/docs/spec.md', '设计稿');

    const delEl = container.querySelector('del');
    expect(delEl?.querySelector('code')?.textContent).toBe('legacyFn');

    const emEl = container.querySelector('em');
    expect(emEl?.querySelector('code')?.textContent).toBe('token');
  });

  it('renders H4-H6 headings cleanly and handles single-line & incremental streaming fences', () => {
    const md = [
      '#### 四级小节',
      '##### 五级标题',
      '###### 六级标题',
      '```ts',
    ].join('\n');

    const { container, rerender } = render(<ImMarkdownContent text={md} />);

    expect(container.textContent).toContain('四级小节');
    expect(container.textContent).toContain('五级标题');
    expect(container.textContent).toContain('六级标题');
    expect(container.textContent).not.toContain('####');
    expect(container.textContent).not.toContain('#####');
    expect(container.textContent).not.toContain('######');
    // Unclosed single-line streaming fence renders as a code block (never raw ```ts text)
    expect(container.textContent).not.toContain('```');
    expect(container.querySelector('pre code')).toBeInTheDocument();

    // Incremental update appends code body while keeping completed headings intact
    rerender(
      <ImMarkdownContent
        text={`${md}\nconst ready = true;\n\`\`\`\n\n完成收尾段落`}
      />,
    );
    expect(container.querySelector('pre code')?.textContent).toBe('const ready = true;');
    expect(container.textContent).toContain('完成收尾段落');
  });
});
