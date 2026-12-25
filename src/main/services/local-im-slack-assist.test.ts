import { describe, expect, it, vi } from 'vitest';
import type { AgyAssistRequest } from './agy-assist';
import {
  LocalImSlackAssistService,
  type LocalImSlackAssistBridgeLike,
} from './local-im-slack-assist';

function makeRequest(overrides: Partial<AgyAssistRequest> = {}): AgyAssistRequest {
  return {
    action: 'draft',
    todo: {
      channelId: 'C_ENG_1',
      channelName: 'eng-updates',
      channelType: 'channel',
      source: 'mention',
      senderName: 'Alice',
      displayText: 'Can you confirm the release checklist?',
      messageTs: '1700000000.000100',
      threadTs: '1700000000.000100',
      permalink: 'https://slack.com/archives/C_ENG_1/p1700000000000100',
    },
    draftText: '',
    contextMessages: [
      { senderName: 'Alice', text: 'Can you confirm the release checklist?', isTarget: true },
    ],
    model: 'gemini-4-neon',
    effort: 'medium',
    tone: 'concise',
    ...overrides,
  };
}

describe('LocalImSlackAssistService', () => {
  it('routes through LocalImBridgeService with streaming deltas and normalizes >1500/>4000 char payloads safely', async () => {
    const assistMock = vi.fn<LocalImSlackAssistBridgeLike['assistSlackReply']>(
      async (input, options) => {
        options?.onStreamDelta?.('收到，', '收到，');
        options?.onStreamDelta?.('已确认。', '收到，已确认。');
        return {
          ok: true,
          text: `收到，已确认。(ctx=${input.contextMessages?.length ?? 0})`,
          model: 'gemini-4-neon-medium',
          durationMs: 240,
        };
      },
    );
    const fallbackMock = vi.fn();

    const service = new LocalImSlackAssistService({
      bridge: {
        getStatus: () => ({ connected: true }),
        assistSlackReply: assistMock,
      },
      fallbackAgyAssist: {
        assistReply: fallbackMock,
        cancelActive: vi.fn(() => false),
      },
    });

    const deltas: Array<{ delta: string; full: string }> = [];
    const longContext = Array.from({ length: 35 }, (_, idx) => ({
      senderName: `User-${idx}`,
      text: idx === 0 ? `${'x'.repeat(3999)}🚀${'y'.repeat(2000)}` : `msg-${idx}`,
      isTarget: idx === 0,
    }));
    const longDraft = `${'a'.repeat(7999)}🚀${'b'.repeat(500)}`;

    const res = await service.assistReply(
      makeRequest({
        draftText: longDraft,
        contextMessages: longContext,
        onStreamDelta: (delta, full) => deltas.push({ delta, full }),
      }),
    );

    expect(res.ok).toBe(true);
    expect(fallbackMock).not.toHaveBeenCalled();
    expect(assistMock).toHaveBeenCalledTimes(1);
    expect(deltas).toEqual([
      { delta: '收到，', full: '收到，' },
      { delta: '已确认。', full: '收到，已确认。' },
    ]);

    const sentInput = assistMock.mock.calls[0]?.[0];
    expect(sentInput?.contextMessages).toHaveLength(30);
    expect(sentInput?.contextMessages?.[0]?.isTarget).toBe(true);
    expect(sentInput?.contextMessages?.[0]?.text.length).toBe(3999);
    expect(sentInput?.draftText?.length).toBe(7999);
    expect(sentInput?.stream).toBe(true);
  });

  it('aborts in-flight bridge stream immediately on cancelActive without triggering fallback', async () => {
    let observedSignal: AbortSignal | undefined;
    const assistMock = vi.fn<LocalImSlackAssistBridgeLike['assistSlackReply']>(
      (_input, options) =>
        new Promise((resolve) => {
          observedSignal = options?.signal;
          options?.signal?.addEventListener(
            'abort',
            () => resolve({ ok: false, message: '已取消 AI 生成' }),
            { once: true },
          );
        }),
    );
    const fallbackMock = vi.fn();

    const service = new LocalImSlackAssistService({
      bridge: {
        getStatus: () => ({ connected: true }),
        assistSlackReply: assistMock,
      },
      fallbackAgyAssist: {
        assistReply: fallbackMock,
        cancelActive: vi.fn(() => false),
      },
    });

    const pending = service.assistReply(makeRequest());
    expect(observedSignal?.aborted).toBe(false);
    expect(service.cancelActive()).toBe(true);
    expect(observedSignal?.aborted).toBe(true);

    const res = await pending;
    expect(res).toEqual({ ok: false, message: '已取消 AI 生成' });
    expect(fallbackMock).not.toHaveBeenCalled();
  });

  it('surfaces real execution errors when bridge IS connected without silently hiding behind fallback', async () => {
    const assistMock = vi.fn<LocalImSlackAssistBridgeLike['assistSlackReply']>(async () => ({
      ok: false,
      message: 'Agent IM 认证失败，请检查设置中的访问令牌（Token）',
    }));
    const fallbackMock = vi.fn();
    const logs: string[] = [];

    const service = new LocalImSlackAssistService({
      bridge: {
        getStatus: () => ({ connected: true }),
        assistSlackReply: assistMock,
      },
      fallbackAgyAssist: {
        assistReply: fallbackMock,
        cancelActive: vi.fn(() => false),
      },
      log: (_level, message) => logs.push(message),
    });

    const res = await service.assistReply(makeRequest());
    expect(res).toEqual({
      ok: false,
      message: 'Agent IM 认证失败，请检查设置中的访问令牌（Token）',
    });
    expect(fallbackMock).not.toHaveBeenCalled();
    expect(logs).toHaveLength(0);
  });

  it('logs structured [FALLBACK-FIRED] and delegates to AgyAssistService only when bridge is disconnected', async () => {
    const fallbackReply = vi.fn(async () => ({
      ok: true as const,
      text: 'fallback draft reply',
      model: 'gemini-4-hydrogen-low',
      durationMs: 310,
    }));
    const fallbackCancel = vi.fn(() => true);
    const logEntries: Array<{ level: string; message: string; meta?: Record<string, unknown> }> =
      [];

    const service = new LocalImSlackAssistService({
      bridge: {
        getStatus: () => ({ connected: false }),
        assistSlackReply: vi.fn(),
      },
      fallbackAgyAssist: {
        assistReply: fallbackReply,
        cancelActive: fallbackCancel,
      },
      log: (level, message, meta) => {
        logEntries.push({ level, message, meta: meta ? { ...meta } : undefined });
      },
    });

    const res = await service.assistReply(makeRequest());
    expect(res).toEqual({
      ok: true,
      text: 'fallback draft reply',
      model: 'gemini-4-hydrogen-low',
      durationMs: 310,
    });
    expect(fallbackReply).toHaveBeenCalledTimes(1);
    expect(logEntries).toHaveLength(1);
    expect(logEntries[0]?.level).toBe('warn');
    expect(logEntries[0]?.message).toContain('[FALLBACK-FIRED]');
    expect(logEntries[0]?.meta).toMatchObject({
      severity: 'warn',
      reason: 'bridge_disconnected',
      action: 'draft',
    });
  });

  it('fails closed with actionable error when bridge is offline and no fallback exists', async () => {
    const service = new LocalImSlackAssistService({
      bridge: null,
      fallbackAgyAssist: null,
    });

    const res = await service.assistReply(makeRequest());
    expect(res).toEqual({
      ok: false,
      message: '本地 Agent IM 引擎未连接，无法生成 AI 回复',
    });
  });
});
