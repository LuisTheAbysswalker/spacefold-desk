// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LocalImMessage, LocalImReactionState, SpacefoldDeskImApi } from '../../../shared/local-im-types';
import { ImMarkdownContent, formatImPlainPreview } from './im-markdown';
import {
  bufferPendingReaction,
  computeFolderCounts,
  hydratePendingReaction,
  reduceMarkAllReadInChats,
  reduceMarkAllReadInTopics,
} from './im-pts-reducer';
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
  clampMenuPosition,
  createImComposerCache,
  flushAllPendingImDrafts,
  flushPendingImDraft,
  getDraftEntry,
  getTopicBadgeMeta,
  getUnifiedApprovalStatusMeta,
  insertOptimisticUserMessage,
  isChatProtected,
  reconcileCanonicalMessage,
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

  it('Batch 2: reconciles incremental delta im_stream frames, drops duplicate/out-of-order seq, upserts traceStepOp, and applies final snapshot', () => {
    const base: ImDisplayMessage[] = [makeMessage({ id: 'm-1', seq: 1 })];

    // 1. Initial snapshot frame (seq=0)
    const s0 = applyStreamFrameToMessages(base, {
      chatId: 'assistant:main',
      topicId: null,
      messageId: 'm-stream-delta',
      seq: 0,
      mode: 'snapshot',
      textMd: 'Hello',
      status: 'streaming',
      activeTool: 'read_file',
    });
    expect(s0).toHaveLength(2);
    expect(s0[1]?.textMd).toBe('Hello');
    expect(s0[1]?._activeTool).toBe('read_file');
    expect(s0[1]?._streamSeq).toBe(0);

    // 2. Delta frame (seq=1) appends textDelta, upserts new trace step, and preserves activeTool when omitted
    const s1 = applyStreamFrameToMessages(s0, {
      chatId: 'assistant:main',
      topicId: null,
      messageId: 'm-stream-delta',
      seq: 1,
      mode: 'delta',
      textDelta: ', world',
      traceStepOp: {
        op: 'upsert',
        step: { id: 'step-1', title: 'read_file app.ts', status: 'in_progress' },
      },
      status: 'streaming',
    });
    expect(s1[1]?.textMd).toBe('Hello, world');
    expect(s1[1]?._activeTool).toBe('read_file');
    expect(s1[1]?.card?.traceSteps).toEqual([
      { id: 'step-1', title: 'read_file app.ts', status: 'in_progress' },
    ]);

    // 3. Duplicate or out-of-order delta (seq <= 1) MUST be dropped with exact reference identity!
    expect(
      applyStreamFrameToMessages(s1, {
        chatId: 'assistant:main',
        topicId: null,
        messageId: 'm-stream-delta',
        seq: 1,
        mode: 'delta',
        textDelta: ', world',
        status: 'streaming',
      }),
    ).toBe(s1);
    expect(
      applyStreamFrameToMessages(s1, {
        chatId: 'assistant:main',
        topicId: null,
        messageId: 'm-stream-delta',
        seq: 0,
        mode: 'delta',
        textDelta: 'STALE',
        status: 'streaming',
      }),
    ).toBe(s1);

    // 4. Delta frame (seq=2) updates existing trace step in place and explicitly clears activeTool via null
    const s2 = applyStreamFrameToMessages(s1, {
      chatId: 'assistant:main',
      topicId: null,
      messageId: 'm-stream-delta',
      seq: 2,
      mode: 'delta',
      textDelta: '!',
      traceStepOp: {
        op: 'upsert',
        step: { id: 'step-1', title: 'read_file app.ts', status: 'complete', durationSeconds: 0.3 },
      },
      activeTool: null,
      status: 'streaming',
    });
    expect(s2[1]?.textMd).toBe('Hello, world!');
    expect(s2[1]?._activeTool).toBeNull();
    expect(s2[1]?.card?.traceSteps).toEqual([
      { id: 'step-1', title: 'read_file app.ts', status: 'complete', durationSeconds: 0.3 },
    ]);

    // 5. Final snapshot frame (seq=3) replaces full canonical text and clears showStopButton
    const s3 = applyStreamFrameToMessages(s2, {
      chatId: 'assistant:main',
      topicId: null,
      messageId: 'm-stream-delta',
      seq: 3,
      mode: 'snapshot',
      textMd: 'Hello, world! (final)',
      status: 'final',
    });
    expect(s3[1]?.textMd).toBe('Hello, world! (final)');
    expect(s3[1]?.status).toBe('final');
    expect(s3[1]?.card?.showStopButton).toBe(false);
  });

  it('Batch 2 R2: detects delta seq gaps, ignores gapped deltas until keyframe snapshot, and holds cold-start deltas in thinking state', () => {
    const base: ImDisplayMessage[] = [makeMessage({ id: 'm-1', seq: 1 })];

    // Case A: seq 3 -> 5 gap does NOT append gapped text, marks _streamNeedsSnapshot, ignores seq 6, recovers on seq 7 snapshot
    const atSeq3 = applyStreamFrameToMessages(base, {
      chatId: 'assistant:main',
      topicId: null,
      messageId: 'm-gap',
      seq: 3,
      mode: 'snapshot',
      textMd: 'Part A ',
      status: 'streaming',
    });
    expect(atSeq3[1]?.textMd).toBe('Part A ');
    expect(atSeq3[1]?._streamSeq).toBe(3);

    // Missed seq=4, received seq=5 -> MUST NOT append 'Part C', marks needs snapshot
    const afterGap5 = applyStreamFrameToMessages(atSeq3, {
      chatId: 'assistant:main',
      topicId: null,
      messageId: 'm-gap',
      seq: 5,
      mode: 'delta',
      textDelta: 'Part C',
      status: 'streaming',
    });
    expect(afterGap5[1]?.textMd).toBe('Part A ');
    expect(afterGap5[1]?._streamNeedsSnapshot).toBe(true);
    expect(afterGap5[1]?._streamSeq).toBe(3);

    // Further delta seq=6 while needs-snapshot MUST be ignored with exact reference identity
    const afterGap6 = applyStreamFrameToMessages(afterGap5, {
      chatId: 'assistant:main',
      topicId: null,
      messageId: 'm-gap',
      seq: 6,
      mode: 'delta',
      textDelta: ' Part D',
      status: 'streaming',
    });
    expect(afterGap6).toBe(afterGap5);
    expect(afterGap6[1]?.textMd).toBe('Part A ');

    // Next keyframe snapshot (seq=7) restores full text cleanly and clears _streamNeedsSnapshot
    const afterKeyframe7 = applyStreamFrameToMessages(afterGap6, {
      chatId: 'assistant:main',
      topicId: null,
      messageId: 'm-gap',
      seq: 7,
      mode: 'snapshot',
      textMd: 'Part A Part B Part C Part D',
      status: 'streaming',
    });
    expect(afterKeyframe7[1]?.textMd).toBe('Part A Part B Part C Part D');
    expect(afterKeyframe7[1]?._streamNeedsSnapshot).toBe(false);
    expect(afterKeyframe7[1]?._streamSeq).toBe(7);

    // Contiguous delta seq=8 resumes cleanly after keyframe recovery
    const afterDelta8 = applyStreamFrameToMessages(afterKeyframe7, {
      chatId: 'assistant:main',
      topicId: null,
      messageId: 'm-gap',
      seq: 8,
      mode: 'delta',
      textDelta: ' Part E',
      status: 'streaming',
    });
    expect(afterDelta8[1]?.textMd).toBe('Part A Part B Part C Part D Part E');
    expect(afterDelta8[1]?._streamSeq).toBe(8);

    // Case B: Cold-start delta with no existing placeholder (e.g. renderer reload mid-run)
    const coldDelta = applyStreamFrameToMessages(base, {
      chatId: 'assistant:main',
      topicId: null,
      messageId: 'm-cold',
      seq: 12,
      mode: 'delta',
      textDelta: 'dangling mid-sentence fragment',
      activeTool: 'read_file',
      status: 'streaming',
    });
    expect(coldDelta).toHaveLength(2);
    expect(coldDelta[1]?.textMd).toBe('');
    expect(coldDelta[1]?._streamNeedsSnapshot).toBe(true);
    expect(coldDelta[1]?._activeTool).toBe('read_file');

    // Subsequent delta seq=13 is ignored while awaiting keyframe
    expect(
      applyStreamFrameToMessages(coldDelta, {
        chatId: 'assistant:main',
        topicId: null,
        messageId: 'm-cold',
        seq: 13,
        mode: 'delta',
        textDelta: ' more fragment',
        status: 'streaming',
      }),
    ).toBe(coldDelta);

    // Keyframe snapshot seq=25 restores full text and resumes normal delta streaming
    const recoveredCold = applyStreamFrameToMessages(coldDelta, {
      chatId: 'assistant:main',
      topicId: null,
      messageId: 'm-cold',
      seq: 25,
      mode: 'snapshot',
      textMd: 'Full recovered response',
      status: 'streaming',
    });
    expect(recoveredCold[1]?.textMd).toBe('Full recovered response');
    expect(recoveredCold[1]?._streamNeedsSnapshot).toBe(false);
    expect(recoveredCold[1]?._streamSeq).toBe(25);
  });

  it('skips stale remote draft_updated while local debounce timer, in-flight save, or send is active and forwards baseSeq', async () => {
    vi.useFakeTimers();
    let resolveSave!: () => void;
    const saveDraft = vi.fn(
      () =>
        new Promise<{ ok: true; pts: number }>((resolve) => {
          resolveSave = () => resolve({ ok: true, pts: 1 });
        }),
    );
    const mockImApi = { saveDraft } as unknown as SpacefoldDeskImApi;
    const cache = createImComposerCache();
    const scope = chatScopeKey('assistant:main', null);

    cache.draftsByScope[scope] = { text: 'local typing', replyTo: null, attachments: [] };
    schedulePersistImDraft(mockImApi, cache, 'assistant:main', null, 5);

    // Remote draft arrives while local debounce is still pending -> MUST NOT overwrite
    applyRemoteImDraftUpdate(cache, 'assistant:main', null, 'stale remote draft');
    expect(getDraftEntry(cache, scope).text).toBe('local typing');

    // Flushing immediately persists local text with baseSeq and clears timer
    flushPendingImDraft(mockImApi, cache, 'assistant:main', null);
    expect(saveDraft).toHaveBeenCalledTimes(1);
    expect(saveDraft).toHaveBeenCalledWith({
      chatId: 'assistant:main',
      topicId: undefined,
      text: 'local typing',
      replyToId: null,
      baseSeq: 5,
    });

    // While saveDraft is still in-flight (inFlightDraftSaves > 0), remote echo MUST NOT clobber
    applyRemoteImDraftUpdate(cache, 'assistant:main', null, 'in-flight remote race');
    expect(getDraftEntry(cache, scope).text).toBe('local typing');

    // Settle in-flight save -> now remote updates apply cleanly
    resolveSave();
    await Promise.resolve();
    await Promise.resolve();

    // While sendingScopes has the scope, remote updates MUST NOT clobber
    cache.sendingScopes.add(scope);
    applyRemoteImDraftUpdate(cache, 'assistant:main', null, 'sending race');
    expect(getDraftEntry(cache, scope).text).toBe('local typing');
    cache.sendingScopes.delete(scope);

    // Now that debounce timer, in-flight save, and send lock are all clear, remote updates apply
    applyRemoteImDraftUpdate(cache, 'assistant:main', null, 'synced from mobile');
    expect(getDraftEntry(cache, scope).text).toBe('synced from mobile');
  });

  it('clamps context menu coordinates inside viewport bounds and flushes structured draft timers safely', () => {
    vi.useFakeTimers();
    const pos = clampMenuPosition(5000, 4000, 176, 124);
    expect(pos.x).toBeLessThanOrEqual(window.innerWidth - 176 - 8);
    expect(pos.y).toBeLessThanOrEqual(window.innerHeight - 124 - 8);
    expect(clampMenuPosition(-20, -10, 176, 124)).toEqual({ x: 8, y: 8 });

    const saveDraft = vi.fn(async () => ({ ok: true as const, pts: 2 }));
    const mockImApi = { saveDraft } as unknown as SpacefoldDeskImApi;
    const cache = createImComposerCache();
    // Chat ID containing "::" must survive flushAllPendingImDrafts cleanly via structured timer entries
    const scopedChatId = 'forum::nested';
    const scope = chatScopeKey(scopedChatId, 'topic-1');
    cache.draftsByScope[scope] = { text: 'structured draft', replyTo: null, attachments: [] };
    schedulePersistImDraft(mockImApi, cache, scopedChatId, 'topic-1');
    flushAllPendingImDrafts(mockImApi, cache);
    expect(saveDraft).toHaveBeenCalledWith({
      chatId: 'forum::nested',
      topicId: 'topic-1',
      text: 'structured draft',
      replyToId: null,
    });
  });

  it('hydrates and consumes early-arriving buffered reactions cleanly honoring queued < working < done/error monotonicity', () => {
    const pending = new Map<string, LocalImReactionState>();
    bufferPendingReaction(pending, 'm-early', 'working');
    // Lower-rank queued reaction must NOT regress buffered working state
    bufferPendingReaction(pending, 'm-early', 'queued');

    const hydrated = hydratePendingReaction(
      makeMessage({ id: 'm-early', senderRole: 'user', reactionState: 'queued' }),
      pending,
    );
    expect(hydrated.reactionState).toBe('working');
    expect(pending.has('m-early')).toBe(false);

    // Higher-rank buffered 'done' upgrades canonical 'working'
    bufferPendingReaction(pending, 'm-upgrade', 'done');
    const upgraded = hydratePendingReaction(
      makeMessage({ id: 'm-upgrade', senderRole: 'user', reactionState: 'working' }),
      pending,
    );
    expect(upgraded.reactionState).toBe('done');

    // Lower-rank buffered 'queued' never downgrades canonical 'done'
    bufferPendingReaction(pending, 'm-canonical', 'queued');
    const keptCanonical = hydratePendingReaction(
      makeMessage({ id: 'm-canonical', senderRole: 'user', reactionState: 'done' }),
      pending,
    );
    expect(keptCanonical.reactionState).toBe('done');
    expect(pending.has('m-canonical')).toBe(false);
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

  it('preserves live reactionState during HTTP 200 reconciliation, allows canonical null clear on updates, and stabilizes partial streaming markdown', () => {
    const withLiveReaction: ImDisplayMessage[] = [
      makeMessage({ id: 'm-1', seq: 1, senderRole: 'user', reactionState: 'working' }),
    ];
    // Stale HTTP 200 / message_created returns reactionState: null -> preserveLiveReaction keeps live 'working'
    const reconciledHttp200 = reconcileCanonicalMessage(
      withLiveReaction,
      makeMessage({ id: 'm-1', seq: 1, senderRole: 'user', reactionState: null }),
      { preserveLiveReaction: true },
    );
    expect(reconciledHttp200[0]?.reactionState).toBe('working');

    // Canonical getMessages / message_updated with explicit reactionState: null clears stale reaction
    const clearedCanonical = reconcileCanonicalMessage(
      withLiveReaction,
      makeMessage({ id: 'm-1', seq: 1, senderRole: 'user', reactionState: null }),
    );
    expect(clearedCanonical[0]?.reactionState).toBeNull();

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

    // Bare URL inside Chinese parentheses must stop before `）`, and single-line fence keeps first word
    const onOpenUrl = vi.fn();
    const { container: c2 } = render(
      <ImMarkdownContent
        text={'- 已回复：`@troy-agent merge`（https://at-chief.slack.com/archives/C1/p99）\n```hello world```'}
        onOpenUrl={onOpenUrl}
      />,
    );
    const linkBtn = screen.getByRole('button', { name: 'at-chief.slack.com/archives/C1/p99' });
    fireEvent.click(linkBtn);
    expect(onOpenUrl).toHaveBeenCalledWith('https://at-chief.slack.com/archives/C1/p99');
    expect(c2.querySelector('pre code')?.textContent).toBe('hello world');
  });

  it('protects built-in forums, maps topic/unified-approval badges, and reduces markAllRead cleanly', () => {
    expect(isChatProtected('assistant:main')).toBe(true);
    expect(isChatProtected('forum:engineering')).toBe(true);
    expect(isChatProtected('forum:automation')).toBe(true);
    expect(isChatProtected('channel:alerts')).toBe(true);
    expect(isChatProtected('forum:custom')).toBe(false);
    expect(isChatProtected('assistant:custom')).toBe(false);

    expect(getTopicBadgeMeta('running')?.label).toBe('执行中');
    expect(getTopicBadgeMeta('awaiting_approval')?.tone).toBe('amber');
    expect(getTopicBadgeMeta('watching')?.label).toBe('监控中');
    expect(getTopicBadgeMeta('warning')?.label).toBe('需关注');
    expect(getTopicBadgeMeta('merged')?.label).toBe('已合并');
    expect(getTopicBadgeMeta('completed')?.label).toBe('已完成');
    expect(getTopicBadgeMeta('failed')?.tone).toBe('crimson');
    expect(getTopicBadgeMeta('paused')?.label).toBe('已暂停');
    expect(getTopicBadgeMeta(null)).toBeNull();

    expect(getUnifiedApprovalStatusMeta('pending')).toMatchObject({
      label: '待审批',
      tone: 'amber',
      resolved: false,
    });
    expect(getUnifiedApprovalStatusMeta('executed')).toMatchObject({
      label: '已执行',
      tone: 'emerald',
      resolved: true,
    });
    expect(getUnifiedApprovalStatusMeta('superseded_manual')).toMatchObject({
      label: '已自动取消',
      resolved: true,
    });

    const chats = [
      {
        id: 'assistant:main',
        kind: 'dm' as const,
        title: '主助手',
        folder: 'chats' as const,
        pinnedRank: 100,
        mutedUntil: null,
        unreadCount: 2,
        readSeq: 1,
        lastSeq: 3,
        isRunning: false,
        hasPendingApproval: false,
        createdAt: '2026-12-08T00:00:00Z',
        updatedAt: '2026-12-08T00:00:00Z',
      },
      {
        id: 'forum:engineering',
        kind: 'forum' as const,
        title: '工程交付',
        folder: 'topics' as const,
        pinnedRank: 90,
        mutedUntil: null,
        unreadCount: 3,
        readSeq: 0,
        lastSeq: 5,
        isRunning: false,
        hasPendingApproval: true,
        pendingApprovalCount: 2,
        createdAt: '2026-12-08T00:00:00Z',
        updatedAt: '2026-12-08T00:00:00Z',
      },
    ];
    const counts = computeFolderCounts(chats);
    expect(counts.all).toBe(5);
    expect(counts.pendingApprovalTotal).toBe(2);
    expect(counts.approvalByFolder.topics).toBe(true);

    const clearedChats = reduceMarkAllReadInChats(chats, { folder: 'topics' });
    expect(clearedChats[0]?.unreadCount).toBe(2);
    expect(clearedChats[1]?.unreadCount).toBe(0);

    const topicsMap = {
      'forum:engineering': [
        {
          id: 't1',
          chatId: 'forum:engineering',
          title: 'PR #1',
          status: 'open' as const,
          pinnedRank: 0,
          sessionKey: 's1',
          unreadCount: 3,
          readSeq: 2,
          lastSeq: 5,
          isRunning: false,
          hasPendingApproval: true,
          createdAt: '2026-12-08T00:00:00Z',
          updatedAt: '2026-12-08T00:00:00Z',
        },
      ],
    };
    const clearedTopics = reduceMarkAllReadInTopics(topicsMap, chats, { folder: 'topics' });
    expect(clearedTopics['forum:engineering']?.[0]?.unreadCount).toBe(0);
    expect(clearedTopics['forum:engineering']?.[0]?.readSeq).toBe(5);
  });

  it('renders nested Markdown lists with indentation, indented continuations, Slack angle tokens, and collapsible long code blocks', () => {
    const onOpenUrl = vi.fn();
    const longCode = Array.from({ length: 20 }, (_, i) => `console.log(${i + 1});`).join('\n');
    const md = [
      '1. **头条标题**',
      '   这是一段缩进续行说明，归属于第一条。',
      '   - **看点**：测试二级缩进',
      '     - 三级缩进项',
      '请 <@U01DEV001|Alice> 在 <#C01OPS001|ops> 确认 <!here> <https://example.com/run|查看报告>',
      '```ts',
      longCode,
      '```',
    ].join('\n');

    const { container } = render(<ImMarkdownContent text={md} onOpenUrl={onOpenUrl} />);
    const listItems = Array.from(container.querySelectorAll('li'));
    expect(listItems).toHaveLength(3);
    expect(listItems[0]?.textContent).toContain('这是一段缩进续行说明');
    expect(listItems[1]?.getAttribute('style')).toContain('padding-left: 16px');
    expect(listItems[2]?.getAttribute('style')).toContain('padding-left: 32px');

    expect(screen.getByText('@Alice')).toBeInTheDocument();
    expect(screen.getByText('#ops')).toBeInTheDocument();
    expect(screen.getByText('@here')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '查看报告' }));
    expect(onOpenUrl).toHaveBeenCalledWith('https://example.com/run');

    const toggleBtn = screen.getByRole('button', { name: '展开全部 (20 行)' });
    expect(toggleBtn).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggleBtn);
    expect(screen.getByRole('button', { name: '收起代码' })).toHaveAttribute('aria-expanded', 'true');
  });

  it('formats Slack angle mention/channel/link tokens cleanly in plain sidebar previews', () => {
    expect(
      formatImPlainPreview(
        '<@U0CEV58BZL3|troy-agent> Please review <#C0CJQ7SNY9Y|eng-pr> <!here> <https://github.com/getBigDog/office-agent/pull/1922|PR #1922>',
      ),
    ).toBe('@troy-agent Please review #eng-pr @here PR #1922');
  });
});
