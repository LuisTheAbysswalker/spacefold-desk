import {
  normalizeSlackAssistContextMessages,
  normalizeSlackAssistDraftText,
  type LocalImSlackAssistInput,
  type LocalImSlackAssistResult,
  type LocalImStatus,
  type SlackReplyAssistResult,
} from '../../shared/types';
import type { SlackInboxAgyAssistLike } from '../slack/inbox-service';
import type { AgyAssistRequest } from './agy-assist';

export interface LocalImSlackAssistBridgeLike {
  getStatus(): Pick<LocalImStatus, 'connected'>;
  assistSlackReply(
    input: LocalImSlackAssistInput,
    options?: {
      readonly signal?: AbortSignal;
      readonly onStreamDelta?: (delta: string, fullText: string) => void;
    },
  ): Promise<LocalImSlackAssistResult>;
}

export type LocalImSlackAssistLogFn = (
  level: 'warn' | 'info' | 'error',
  message: string,
  meta?: Readonly<Record<string, unknown>>,
) => void;

export interface LocalImSlackAssistServiceDeps {
  readonly bridge:
    | LocalImSlackAssistBridgeLike
    | null
    | (() => LocalImSlackAssistBridgeLike | null);
  readonly fallbackAgyAssist?:
    | SlackInboxAgyAssistLike
    | null
    | (() => SlackInboxAgyAssistLike | null);
  readonly log?: LocalImSlackAssistLogFn;
}

const defaultLog: LocalImSlackAssistLogFn = (level, message, meta) => {
  const payload = meta ? `${message} ${JSON.stringify(meta)}` : message;
  if (level === 'error') {
    console.error(payload);
  } else if (level === 'warn') {
    console.warn(payload);
  } else {
    console.info(payload);
  }
};

/**
 * Unified AI writing assistant adapter for Slack Inbox.
 *
 * Routes requests through `LocalImBridgeService` (`/api/im/v1/slack/assist`) when connected
 * so Slack replies share `local-im-agent`'s unified memory, rules, and streaming pipeline.
 * Falls back to local `AgyAssistService` ONLY when `local-im-agent` is offline/unavailable
 * (emitting a structured `[FALLBACK-FIRED]` warning); never swallows or masks actual
 * execution/auth/abort errors returned while connected.
 */
export class LocalImSlackAssistService implements SlackInboxAgyAssistLike {
  private readonly bridgeProvider: () => LocalImSlackAssistBridgeLike | null;
  private readonly fallbackProvider: () => SlackInboxAgyAssistLike | null;
  private readonly log: LocalImSlackAssistLogFn;

  private activeController: AbortController | null = null;
  private activeFallback: SlackInboxAgyAssistLike | null = null;

  constructor(deps: LocalImSlackAssistServiceDeps) {
    const bridgeDep = deps.bridge;
    this.bridgeProvider =
      typeof bridgeDep === 'function' ? bridgeDep : () => bridgeDep ?? null;
    const fallbackDep = deps.fallbackAgyAssist;
    this.fallbackProvider =
      typeof fallbackDep === 'function' ? fallbackDep : () => fallbackDep ?? null;
    this.log = deps.log ?? defaultLog;
  }

  cancelActive(): boolean {
    let canceled = false;
    if (this.activeController) {
      this.activeController.abort();
      this.activeController = null;
      canceled = true;
    }
    if (this.activeFallback) {
      const fb = this.activeFallback;
      this.activeFallback = null;
      if (fb.cancelActive()) {
        canceled = true;
      }
    }
    return canceled;
  }

  dispose(): void {
    this.cancelActive();
  }

  async assistReply(req: AgyAssistRequest): Promise<SlackReplyAssistResult> {
    if (
      req.action !== 'draft' &&
      req.action !== 'summarize' &&
      req.draftText.trim().length === 0
    ) {
      return {
        ok: false,
        message: '请先输入草稿内容，或先点击「拟草稿」生成初稿',
      };
    }

    if (req.signal?.aborted) {
      return { ok: false, message: '请求已取消' };
    }

    this.cancelActive();

    const bridge = this.bridgeProvider();
    const isConnected = bridge?.getStatus().connected === true;

    if (isConnected && bridge) {
      const controller = new AbortController();
      this.activeController = controller;

      const onExternalAbort = (): void => {
        controller.abort();
      };
      if (req.signal) {
        req.signal.addEventListener('abort', onExternalAbort, { once: true });
      }

      const normalizedContext = normalizeSlackAssistContextMessages(req.contextMessages);
      const normalizedDraft = normalizeSlackAssistDraftText(req.draftText);

      try {
        const res = await bridge.assistSlackReply(
          {
            action: req.action,
            todo: {
              ...(req.todo.channelId ? { channelId: req.todo.channelId } : {}),
              channelName: req.todo.channelName,
              channelType: req.todo.channelType,
              source: req.todo.source,
              senderName: req.todo.senderName,
              displayText: req.todo.displayText,
              ...(req.todo.messageTs ? { messageTs: req.todo.messageTs } : {}),
              ...(req.todo.threadTs !== undefined ? { threadTs: req.todo.threadTs } : {}),
              ...(req.todo.permalink !== undefined ? { permalink: req.todo.permalink } : {}),
            },
            draftText: normalizedDraft,
            contextMessages: normalizedContext,
            ...(req.model ? { model: req.model } : {}),
            ...(req.effort ? { effort: req.effort } : {}),
            ...(req.tone ? { tone: req.tone } : {}),
            ...(req.stylePrompt ? { stylePrompt: req.stylePrompt } : {}),
            stream: true,
          },
          {
            signal: controller.signal,
            onStreamDelta: req.onStreamDelta,
          },
        );

        if (controller.signal.aborted) {
          return { ok: false, message: '已取消 AI 生成' };
        }
        return res;
      } catch (err: unknown) {
        if (controller.signal.aborted) {
          return { ok: false, message: '已取消 AI 生成' };
        }
        const msg = err instanceof Error && err.message.trim().length > 0
          ? err.message.trim()
          : '调用本地 Agent IM AI 助手失败';
        return { ok: false, message: msg };
      } finally {
        if (req.signal) {
          req.signal.removeEventListener('abort', onExternalAbort);
        }
        if (this.activeController === controller) {
          this.activeController = null;
        }
      }
    }

    const fallback = this.fallbackProvider();
    if (fallback) {
      const reason = bridge ? 'bridge_disconnected' : 'bridge_unavailable';
      this.log(
        'warn',
        '[FALLBACK-FIRED] Local Agent IM bridge unavailable; falling back to local AgyAssistService',
        {
          severity: 'warn',
          reason,
          action: req.action,
        },
      );
      this.activeFallback = fallback;
      try {
        return await fallback.assistReply(req);
      } finally {
        if (this.activeFallback === fallback) {
          this.activeFallback = null;
        }
      }
    }

    return {
      ok: false,
      message: '本地 Agent IM 引擎未连接，无法生成 AI 回复',
    };
  }
}
