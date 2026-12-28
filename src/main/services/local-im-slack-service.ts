import { z } from 'zod';
import {
  DEFAULT_SLACK_AGY_EFFORT,
  DEFAULT_SLACK_AGY_MODEL,
  DEFAULT_SLACK_SYNC_HOURS,
  clampAgyEffortForModel,
  stripAgyEffortSuffix,
} from '../../shared/constants';
import {
  ActionResultSchema,
  AgyEffortLevelSchema,
  SlackActionResultSchema,
  SlackAgyModelInputSchema,
  SlackBatchStatusUpdateInputSchema,
  SlackContextResultSchema,
  SlackDoctorResultSchema,
  SlackDraftsResultSchema,
  SlackFilePreviewInputSchema,
  SlackFrequentReactionsInputSchema,
  SlackFrequentReactionsResultSchema,
  SlackLinkThreadInputSchema,
  SlackLinkThreadResultSchema,
  SlackListResultSchema,
  SlackListenerStateSchema,
  SlackMentionTargetsInputSchema,
  SlackMentionTargetsResultSchema,
  SlackPermalinkPreviewResultSchema,
  SlackPermalinkResolveInputSchema,
  SlackReactionInputSchema,
  SlackReplyAssistInputSchema,
  SlackReplyByLinkInputSchema,
  SlackReplyByLinkResultSchema,
  SlackReplyInputSchema,
  SlackSaveDraftInputSchema,
  SlackStatusUpdateInputSchema,
  SlackSyncHoursSchema,
  SlackTodoCountsSchema,
  SlackTodoDraftSchema,
  SlackTodoFilterSchema,
  createEmptySlackCounts,
  formatFirstZodIssue,
  type ActionResult,
  type AgyEffortLevel,
  type DeskPreferences,
  type SlackActionResult,
  type SlackContextResult,
  type SlackDoctorResult,
  type SlackDraftsResult,
  type SlackFilePreviewResult,
  type SlackFrequentReactionsResult,
  type SlackLinkThreadResult,
  type SlackListResult,
  type SlackListenerState,
  type SlackMentionTargetsResult,
  type SlackPermalinkPreviewResult,
  type SlackPushEvent,
  type SlackReplyAssistResult,
  type SlackReplyByLinkResult,
  type SlackSyncHours,
  type SlackTodoCounts,
  type SlackTodoDraft,
  type SlackTodoItem,
} from '../../shared/types';
import { redactSlackTokens } from '../utils/slack-redaction';
import type {
  MobileCompanionSlackServiceLike,
  SlackFilePreviewBytesResult,
} from './companion/companion-types';
import type { LocalImBridgeService } from './local-im-bridge';

const PositiveIntSchema = z.number().int().positive();
const OptionalHoursSchema = z.number().positive().max(168).optional();
const SlackReplyAssistWithOverridesSchema = SlackReplyAssistInputSchema.extend({
  model: SlackAgyModelInputSchema.optional(),
  effort: AgyEffortLevelSchema.optional(),
});

const UpstreamSlackPreferencesSchema = z.object({
  slackSyncHours: SlackSyncHoursSchema.default(DEFAULT_SLACK_SYNC_HOURS),
  slackAgyModel: z.string().default(DEFAULT_SLACK_AGY_MODEL),
  slackAgyEffort: AgyEffortLevelSchema.default(DEFAULT_SLACK_AGY_EFFORT),
  slackAgyStylePrompt: z.string().default(''),
  slackMutedChannelIds: z.array(z.string()).default([]),
  slackMutedChannelNames: z.record(z.string(), z.string()).default({}),
  slackMutedBotIds: z.array(z.string()).default([]),
  slackAllowedBotIds: z.array(z.string()).default([]),
  slackNotifyDmOnly: z.boolean().default(false),
  slackDndStart: z.string().default(''),
  slackDndEnd: z.string().default(''),
});

export type UpstreamSlackPreferences = z.infer<typeof UpstreamSlackPreferencesSchema>;

const SlackStateResponseSchema = z.object({
  ok: z.literal(true),
  configured: z.boolean().optional(),
  listenerState: SlackListenerStateSchema,
  counts: SlackTodoCountsSchema,
  preferences: UpstreamSlackPreferencesSchema,
  hasPersistedPreferences: z.boolean().optional(),
});

const SlackPreferencesResponseSchema = z.object({
  ok: z.literal(true),
  preferences: UpstreamSlackPreferencesSchema,
  hasPersistedPreferences: z.boolean().optional(),
});

const UpstreamNewTodoSchema = z.object({
  id: z.number().int(),
  source: z.string(),
  channelId: z.string().default(''),
  channelName: z.string(),
  senderName: z.string(),
  displayText: z.string(),
});

const UpstreamSlackInboxSseEventSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('listener_state'),
    state: SlackListenerStateSchema,
  }),
  z.object({
    type: z.literal('todos_updated'),
    counts: SlackTodoCountsSchema,
    newTodos: z.array(UpstreamNewTodoSchema).optional(),
  }),
  z.object({
    type: z.literal('draft_updated'),
    todoId: z.number().int().positive(),
    draft: SlackTodoDraftSchema.nullable(),
  }),
  z.object({
    type: z.literal('preferences_updated'),
    preferences: UpstreamSlackPreferencesSchema,
  }),
]);

export interface SlackNewTodoDesktopNotice {
  readonly id: number;
  readonly source: string;
  readonly channelId: string;
  readonly channelName: string;
  readonly senderName: string;
  readonly displayText: string;
}

export interface LocalImSlackServiceDeps {
  readonly bridge: () => LocalImBridgeService | null;
  readonly getLocalPreferences: () => Promise<DeskPreferences>;
  readonly getAgyConfig: () => {
    readonly model: string;
    readonly effort: AgyEffortLevel;
    readonly stylePrompt?: string;
  };
  readonly onListenerStateChanged?: (state: SlackListenerState) => void;
  readonly onCountsChanged?: (
    counts: SlackTodoCounts,
    options: {
      readonly broadcast: boolean;
      readonly newTodos?: readonly SlackNewTodoDesktopNotice[];
    },
  ) => void;
  readonly onDraftUpdated?: (todoId: number, draft: SlackTodoDraft | null) => void;
  readonly onAssistStream?: (event: Extract<SlackPushEvent, { type: 'assist_stream' }>) => void;
  readonly onUpstreamPreferencesSynced?: (prefs: UpstreamSlackPreferences) => Promise<void> | void;
}

export const LOCAL_IM_OFFLINE_MESSAGE =
  'local-im-agent 未连接，请先启动 local-im-agent 服务后恢复 Slack 收件箱';

function createOfflineListenerState(): SlackListenerState {
  return {
    status: 'error',
    message: LOCAL_IM_OFFLINE_MESSAGE,
    nextRetryAt: null,
  };
}

/**
 * Thin `local-im-agent` Slack Service Plugin client embedded in Spacefold Desk.
 * Zero direct Slack Socket Mode connections, zero Slack credentials, zero local SQLite.
 * Preserves 100% compatibility with Desk IPC, Mobile Companion routes, and tray notifications.
 */
export class LocalImSlackService implements MobileCompanionSlackServiceLike {
  private readonly bridgeProvider: () => LocalImBridgeService | null;
  private readonly getLocalPreferences: () => Promise<DeskPreferences>;
  private readonly getAgyConfig: () => {
    readonly model: string;
    readonly effort: AgyEffortLevel;
    readonly stylePrompt?: string;
  };
  private readonly onListenerStateChanged?: (state: SlackListenerState) => void;
  private readonly onCountsChanged?: (
    counts: SlackTodoCounts,
    options: {
      readonly broadcast: boolean;
      readonly newTodos?: readonly SlackNewTodoDesktopNotice[];
    },
  ) => void;
  private readonly onDraftUpdated?: (todoId: number, draft: SlackTodoDraft | null) => void;
  private readonly onAssistStream?: (
    event: Extract<SlackPushEvent, { type: 'assist_stream' }>,
  ) => void;
  private readonly onUpstreamPreferencesSynced?: (
    prefs: UpstreamSlackPreferences,
  ) => Promise<void> | void;

  private listenerState: SlackListenerState = { status: 'connecting', attempt: 0 };
  private counts: SlackTodoCounts = createEmptySlackCounts();
  private activeAssistController: AbortController | null = null;
  private hydrateInFlight: Promise<void> | null = null;
  private disposed = false;

  constructor(deps: LocalImSlackServiceDeps) {
    this.bridgeProvider = deps.bridge;
    this.getLocalPreferences = deps.getLocalPreferences;
    this.getAgyConfig = deps.getAgyConfig;
    this.onListenerStateChanged = deps.onListenerStateChanged;
    this.onCountsChanged = deps.onCountsChanged;
    this.onDraftUpdated = deps.onDraftUpdated;
    this.onAssistStream = deps.onAssistStream;
    this.onUpstreamPreferencesSynced = deps.onUpstreamPreferencesSynced;
  }

  private getConnectedBridge(): LocalImBridgeService | null {
    const bridge = this.bridgeProvider();
    if (!bridge || !bridge.getStatus().connected) {
      return null;
    }
    return bridge;
  }

  private setListenerState(next: SlackListenerState): void {
    this.listenerState = next;
    this.onListenerStateChanged?.(next);
  }

  private setCounts(
    next: SlackTodoCounts,
    options: {
      readonly broadcast: boolean;
      readonly newTodos?: readonly SlackNewTodoDesktopNotice[];
    },
  ): void {
    this.counts = next;
    this.onCountsChanged?.(next, options);
  }

  getListenerState(): SlackListenerState {
    if (!this.getConnectedBridge()) {
      return createOfflineListenerState();
    }
    return this.listenerState;
  }

  getCounts(): SlackTodoCounts {
    return { ...this.counts };
  }

  handleBridgeDisconnected(): void {
    if (this.disposed) return;
    this.setListenerState(createOfflineListenerState());
  }

  handleBridgeConnected(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    if (this.hydrateInFlight) {
      return this.hydrateInFlight;
    }
    const run = this.hydrateFromUpstream().finally(() => {
      if (this.hydrateInFlight === run) {
        this.hydrateInFlight = null;
      }
    });
    this.hydrateInFlight = run;
    return run;
  }

  private async hydrateFromUpstream(): Promise<void> {
    const bridge = this.bridgeProvider();
    if (!bridge || this.disposed) return;

    const stateRes = await bridge.requestSlackJson(
      'GET',
      '/api/im/v1/slack/state',
      SlackStateResponseSchema,
    );
    if (this.disposed) return;
    if (!stateRes.ok) {
      this.setListenerState({
        status: 'error',
        message: redactSlackTokens(stateRes.message),
        nextRetryAt: null,
      });
      return;
    }

    const { listenerState, counts, preferences, hasPersistedPreferences } = stateRes.data;
    this.setListenerState(listenerState);
    this.setCounts(counts, { broadcast: true });

    // One-time seamless seed: if `local-im-agent` hasn't stored Slack Inbox preferences yet,
    // push Desk's existing personal Slack settings up once; otherwise adopt upstream as SOT.
    if (hasPersistedPreferences === false) {
      try {
        const localPrefs = await this.getLocalPreferences();
        const seeded = await this.syncPreferencesToUpstream({
          slackSyncHours: localPrefs.slackSyncHours,
          slackAgyModel: localPrefs.slackAgyModel,
          slackAgyEffort: localPrefs.slackAgyEffort,
          slackAgyStylePrompt: localPrefs.slackAgyStylePrompt,
          slackMutedChannelIds: localPrefs.slackMutedChannelIds,
          slackMutedChannelNames: localPrefs.slackMutedChannelNames,
          slackMutedBotIds: localPrefs.slackMutedBotIds,
          slackAllowedBotIds: localPrefs.slackAllowedBotIds,
          slackNotifyDmOnly: localPrefs.slackNotifyDmOnly,
          slackDndStart: localPrefs.slackDndStart,
          slackDndEnd: localPrefs.slackDndEnd,
        });
        if (seeded) {
          await this.onUpstreamPreferencesSynced?.(seeded);
        }
      } catch {
        // Non-fatal: keep defaults
      }
    } else {
      await this.onUpstreamPreferencesSynced?.(preferences);
    }
  }

  handleInboxSseEvent(rawPayload: unknown): void {
    if (this.disposed) return;
    const parsed = UpstreamSlackInboxSseEventSchema.safeParse(rawPayload);
    if (!parsed.success) {
      return;
    }
    const event = parsed.data;
    switch (event.type) {
      case 'listener_state': {
        this.setListenerState(event.state);
        return;
      }
      case 'todos_updated': {
        this.setCounts(event.counts, {
          broadcast: true,
          ...(event.newTodos && event.newTodos.length > 0 ? { newTodos: event.newTodos } : {}),
        });
        return;
      }
      case 'draft_updated': {
        this.onDraftUpdated?.(event.todoId, event.draft);
        return;
      }
      case 'preferences_updated': {
        void Promise.resolve(this.onUpstreamPreferencesSynced?.(event.preferences)).catch(
          () => undefined,
        );
        return;
      }
    }
  }

  async syncPreferencesToUpstream(
    patch: Partial<{
      slackSyncHours: SlackSyncHours;
      slackAgyModel: string;
      slackAgyEffort: AgyEffortLevel;
      slackAgyStylePrompt: string;
      slackMutedChannelIds: string[];
      slackMutedChannelNames: Record<string, string>;
      slackMutedBotIds: string[];
      slackAllowedBotIds: string[];
      slackNotifyDmOnly: boolean;
      slackDndStart: string;
      slackDndEnd: string;
    }>,
  ): Promise<UpstreamSlackPreferences | null> {
    const bridge = this.getConnectedBridge();
    if (!bridge) return null;
    const res = await bridge.requestSlackJson(
      'PATCH',
      '/api/im/v1/slack/preferences',
      SlackPreferencesResponseSchema,
      patch,
    );
    return res.ok ? res.data.preferences : null;
  }

  async restartListener(): Promise<ActionResult> {
    const bridge = this.getConnectedBridge();
    if (!bridge) {
      return { ok: false, message: LOCAL_IM_OFFLINE_MESSAGE };
    }
    const res = await bridge.requestSlackJson(
      'POST',
      '/api/im/v1/slack/restart',
      ActionResultSchema,
      {},
      30_000,
    );
    if (!res.ok) {
      return { ok: false, message: redactSlackTokens(res.message) };
    }
    void this.handleBridgeConnected();
    return res.data;
  }

  async listTodos(rawFilter: unknown): Promise<SlackListResult> {
    const parsed = SlackTodoFilterSchema.safeParse(rawFilter);
    if (!parsed.success) {
      return { ok: false, message: '筛选状态参数无效' };
    }
    const bridge = this.getConnectedBridge();
    if (!bridge) {
      return { ok: false, message: LOCAL_IM_OFFLINE_MESSAGE };
    }
    const res = await bridge.requestSlackJson(
      'GET',
      `/api/im/v1/slack/todos?status=${encodeURIComponent(parsed.data)}`,
      SlackListResultSchema,
    );
    if (!res.ok) {
      return { ok: false, message: redactSlackTokens(res.message) };
    }
    if (res.data.ok) {
      this.setCounts(res.data.counts, { broadcast: false });
    }
    return res.data;
  }

  async getTodoById(rawTodoId: unknown): Promise<SlackActionResult> {
    const parsedId = PositiveIntSchema.safeParse(rawTodoId);
    if (!parsedId.success) {
      return { ok: false, message: '待办 ID 无效' };
    }
    const bridge = this.getConnectedBridge();
    if (!bridge) {
      return { ok: false, message: LOCAL_IM_OFFLINE_MESSAGE };
    }
    const res = await bridge.requestSlackJson(
      'GET',
      `/api/im/v1/slack/todos/${parsedId.data}`,
      SlackActionResultSchema,
    );
    if (!res.ok) {
      return { ok: false, message: redactSlackTokens(res.message) };
    }
    return res.data;
  }

  async getTodoContext(rawTodoId: unknown): Promise<SlackContextResult> {
    const parsed = PositiveIntSchema.safeParse(rawTodoId);
    if (!parsed.success) return { ok: false, message: '待办 ID 无效' };
    const bridge = this.getConnectedBridge();
    if (!bridge) return { ok: false, message: LOCAL_IM_OFFLINE_MESSAGE };
    const res = await bridge.requestSlackJson(
      'GET',
      `/api/im/v1/slack/todos/${parsed.data}/context`,
      SlackContextResultSchema,
      undefined,
      30_000,
    );
    return res.ok ? res.data : { ok: false, message: redactSlackTokens(res.message) };
  }

  async resolvePermalinkPreview(rawInput: unknown): Promise<SlackPermalinkPreviewResult> {
    const parsed = SlackPermalinkResolveInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return { ok: false, code: 'invalid_url', message: formatFirstZodIssue(parsed.error) };
    }
    const bridge = this.getConnectedBridge();
    if (!bridge) {
      return { ok: false, code: 'unconfigured', message: LOCAL_IM_OFFLINE_MESSAGE };
    }
    const res = await bridge.requestSlackJson(
      'POST',
      '/api/im/v1/slack/permalink/resolve',
      SlackPermalinkPreviewResultSchema,
      { url: parsed.data.url },
    );
    return res.ok
      ? res.data
      : { ok: false, code: 'api_error', message: redactSlackTokens(res.message) };
  }

  async getThreadByLink(rawInput: unknown): Promise<SlackLinkThreadResult> {
    const parsed = SlackLinkThreadInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return { ok: false, code: 'invalid_url', message: formatFirstZodIssue(parsed.error) };
    }
    const bridge = this.getConnectedBridge();
    if (!bridge) {
      return { ok: false, code: 'unconfigured', message: LOCAL_IM_OFFLINE_MESSAGE };
    }
    const res = await bridge.requestSlackJson(
      'POST',
      '/api/im/v1/slack/permalink/thread',
      SlackLinkThreadResultSchema,
      { url: parsed.data.url },
      30_000,
    );
    return res.ok
      ? res.data
      : { ok: false, code: 'api_error', message: redactSlackTokens(res.message) };
  }

  async replyByLink(rawInput: unknown): Promise<SlackReplyByLinkResult> {
    const parsed = SlackReplyByLinkInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        message: `发送回复参数校验失败（必须显式确认 confirmed: true）: ${formatFirstZodIssue(parsed.error)}`,
      };
    }
    const bridge = this.getConnectedBridge();
    if (!bridge) return { ok: false, message: LOCAL_IM_OFFLINE_MESSAGE };
    const res = await bridge.requestSlackJson(
      'POST',
      '/api/im/v1/slack/permalink/reply',
      SlackReplyByLinkResultSchema,
      parsed.data,
      30_000,
    );
    return res.ok ? res.data : { ok: false, message: redactSlackTokens(res.message) };
  }

  async fetchFilePreviewBytes(rawInput: unknown): Promise<SlackFilePreviewBytesResult> {
    const parsed = SlackFilePreviewInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        message: `附件预览参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      };
    }
    const bridge = this.getConnectedBridge();
    if (!bridge) return { ok: false, message: LOCAL_IM_OFFLINE_MESSAGE };
    const res = await bridge.downloadSlackFilePreview(parsed.data.todoId, parsed.data.fileId);
    if (!res.ok) {
      return { ok: false, message: redactSlackTokens(res.message) };
    }
    return res;
  }

  async fetchFilePreview(rawInput: unknown): Promise<SlackFilePreviewResult> {
    const res = await this.fetchFilePreviewBytes(rawInput);
    if (!res.ok) return res;
    return {
      ok: true,
      dataUrl: `data:${res.mimetype};base64,${res.bytes.toString('base64')}`,
      mimetype: res.mimetype,
      name: res.name,
      size: res.size,
    };
  }

  async updateTodoStatus(rawInput: unknown): Promise<SlackActionResult> {
    const parsed = SlackStatusUpdateInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        message: `状态更新参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      };
    }
    const bridge = this.getConnectedBridge();
    if (!bridge) return { ok: false, message: LOCAL_IM_OFFLINE_MESSAGE };
    const { todoId, ...body } = parsed.data;
    const res = await bridge.requestSlackJson(
      'POST',
      `/api/im/v1/slack/todos/${todoId}/status`,
      SlackActionResultSchema,
      body,
    );
    if (!res.ok) return { ok: false, message: redactSlackTokens(res.message) };
    if (res.data.ok && res.data.counts) {
      this.setCounts(res.data.counts, { broadcast: false });
    }
    return res.data;
  }

  async batchUpdateStatus(rawInput: unknown): Promise<SlackActionResult> {
    const parsed = SlackBatchStatusUpdateInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        message: `批量状态更新参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      };
    }
    const bridge = this.getConnectedBridge();
    if (!bridge) return { ok: false, message: LOCAL_IM_OFFLINE_MESSAGE };
    const res = await bridge.requestSlackJson(
      'POST',
      '/api/im/v1/slack/todos/batch-status',
      SlackActionResultSchema,
      parsed.data,
    );
    if (!res.ok) return { ok: false, message: redactSlackTokens(res.message) };
    if (res.data.ok && res.data.counts) {
      this.setCounts(res.data.counts, { broadcast: false });
    }
    return res.data;
  }

  async listDrafts(): Promise<SlackDraftsResult> {
    const bridge = this.getConnectedBridge();
    if (!bridge) return { ok: false, message: LOCAL_IM_OFFLINE_MESSAGE };
    const res = await bridge.requestSlackJson(
      'GET',
      '/api/im/v1/slack/drafts',
      SlackDraftsResultSchema,
    );
    return res.ok ? res.data : { ok: false, message: redactSlackTokens(res.message) };
  }

  async saveDraft(rawInput: unknown): Promise<ActionResult> {
    const parsed = SlackSaveDraftInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        message: `草稿保存参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      };
    }
    const bridge = this.getConnectedBridge();
    if (!bridge) return { ok: false, message: LOCAL_IM_OFFLINE_MESSAGE };
    const res = await bridge.requestSlackJson(
      'PUT',
      `/api/im/v1/slack/drafts/${parsed.data.todoId}`,
      ActionResultSchema,
      {
        draftText: parsed.data.draftText,
        pickedMentions: parsed.data.pickedMentions,
      },
    );
    return res.ok ? res.data : { ok: false, message: redactSlackTokens(res.message) };
  }

  async deleteDraft(rawTodoId: unknown): Promise<ActionResult> {
    const parsed = PositiveIntSchema.safeParse(rawTodoId);
    if (!parsed.success) return { ok: false, message: '待办 ID 无效' };
    const bridge = this.getConnectedBridge();
    if (!bridge) return { ok: false, message: LOCAL_IM_OFFLINE_MESSAGE };
    const res = await bridge.requestSlackJson(
      'DELETE',
      `/api/im/v1/slack/drafts/${parsed.data}`,
      ActionResultSchema,
    );
    return res.ok ? res.data : { ok: false, message: redactSlackTokens(res.message) };
  }

  async syncTodos(rawHours?: unknown): Promise<SlackActionResult> {
    const parsed = OptionalHoursSchema.safeParse(rawHours);
    if (!parsed.success) return { ok: false, message: '同步小时数参数无效' };
    const bridge = this.getConnectedBridge();
    if (!bridge) return { ok: false, message: LOCAL_IM_OFFLINE_MESSAGE };
    const res = await bridge.requestSlackJson(
      'POST',
      '/api/im/v1/slack/sync',
      SlackActionResultSchema,
      parsed.data !== undefined ? { hours: parsed.data } : {},
      45_000,
    );
    if (!res.ok) return { ok: false, message: redactSlackTokens(res.message) };
    if (res.data.ok && res.data.counts) {
      this.setCounts(res.data.counts, { broadcast: false });
    }
    return res.data;
  }

  async replyTodo(rawInput: unknown): Promise<SlackActionResult> {
    const parsed = SlackReplyInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        message: `发送回复参数校验失败（必须显式确认 confirmed: true）: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      };
    }
    const bridge = this.getConnectedBridge();
    if (!bridge) return { ok: false, message: LOCAL_IM_OFFLINE_MESSAGE };
    const { todoId, ...body } = parsed.data;
    const res = await bridge.requestSlackJson(
      'POST',
      `/api/im/v1/slack/todos/${todoId}/reply`,
      SlackActionResultSchema,
      body,
      30_000,
    );
    if (!res.ok) return { ok: false, message: redactSlackTokens(res.message) };
    if (res.data.ok && res.data.counts) {
      this.setCounts(res.data.counts, { broadcast: false });
    }
    return res.data;
  }

  async reactTodo(rawInput: unknown): Promise<SlackActionResult> {
    const parsed = SlackReactionInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return {
        ok: false,
        message: `表情回应参数校验失败（必须显式确认 confirmed: true）: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      };
    }
    const bridge = this.getConnectedBridge();
    if (!bridge) return { ok: false, message: LOCAL_IM_OFFLINE_MESSAGE };
    const { todoId, ...body } = parsed.data;
    const res = await bridge.requestSlackJson(
      'POST',
      `/api/im/v1/slack/todos/${todoId}/react`,
      SlackActionResultSchema,
      body,
      20_000,
    );
    if (!res.ok) return { ok: false, message: redactSlackTokens(res.message) };
    if (res.data.ok && res.data.counts) {
      this.setCounts(res.data.counts, { broadcast: false });
    }
    return res.data;
  }

  async getFrequentReactions(rawInput?: unknown): Promise<SlackFrequentReactionsResult> {
    const parsed = SlackFrequentReactionsInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return { ok: false, message: '常用表情请求参数无效', reactions: [] };
    }
    const bridge = this.getConnectedBridge();
    if (!bridge) {
      return { ok: false, message: LOCAL_IM_OFFLINE_MESSAGE, reactions: [] };
    }
    const qs = parsed.data?.forceRefresh ? '?forceRefresh=1' : '';
    const res = await bridge.requestSlackJson(
      'GET',
      `/api/im/v1/slack/reactions/frequent${qs}`,
      SlackFrequentReactionsResultSchema,
    );
    return res.ok
      ? res.data
      : { ok: false, message: redactSlackTokens(res.message), reactions: [] };
  }

  async listMentionTargets(rawInput?: unknown): Promise<SlackMentionTargetsResult> {
    const parsed = SlackMentionTargetsInputSchema.safeParse(rawInput);
    if (!parsed.success) {
      return { ok: false, message: '通讯录查询参数无效', candidates: [] };
    }
    const bridge = this.getConnectedBridge();
    if (!bridge) {
      return { ok: false, message: LOCAL_IM_OFFLINE_MESSAGE, candidates: [] };
    }
    const qs = parsed.data?.forceRefresh ? '?forceRefresh=1' : '';
    const res = await bridge.requestSlackJson(
      'GET',
      `/api/im/v1/slack/mentions${qs}`,
      SlackMentionTargetsResultSchema,
      undefined,
      30_000,
    );
    return res.ok
      ? res.data
      : { ok: false, message: redactSlackTokens(res.message), candidates: [] };
  }

  async runDoctor(): Promise<SlackDoctorResult> {
    const bridge = this.getConnectedBridge();
    if (!bridge) {
      return {
        ok: false,
        envFilePath: 'local-im-agent (.env)',
        envFileExists: false,
        dbOk: false,
        userAuthOk: false,
        socketModeOk: false,
        externalListenerRunning: false,
        missingRequiredScopes: [],
        missingRecommendedScopes: [],
        error: LOCAL_IM_OFFLINE_MESSAGE,
      };
    }
    const res = await bridge.requestSlackJson(
      'GET',
      '/api/im/v1/slack/doctor',
      SlackDoctorResultSchema,
      undefined,
      20_000,
    );
    if (!res.ok) {
      return {
        ok: false,
        envFilePath: 'local-im-agent (.env)',
        envFileExists: false,
        dbOk: false,
        userAuthOk: false,
        socketModeOk: false,
        externalListenerRunning: false,
        missingRequiredScopes: [],
        missingRecommendedScopes: [],
        error: redactSlackTokens(res.message),
      };
    }
    return res.data;
  }

  async assistReply(
    rawInput: unknown,
    options?: { readonly signal?: AbortSignal },
  ): Promise<SlackReplyAssistResult> {
    const parsed = SlackReplyAssistWithOverridesSchema.safeParse(rawInput);
    if (!parsed.success) {
      return { ok: false, message: `AGY 助手参数无效: ${formatFirstZodIssue(parsed.error)}` };
    }
    const bridge = this.getConnectedBridge();
    if (!bridge) {
      return { ok: false, message: LOCAL_IM_OFFLINE_MESSAGE };
    }

    const todoLookup = await this.getTodoById(parsed.data.todoId);
    if (!todoLookup.ok || !todoLookup.todo) {
      return {
        ok: false,
        message: todoLookup.ok ? `未找到待办 #${parsed.data.todoId}` : todoLookup.message,
      };
    }
    const todo: SlackTodoItem = todoLookup.todo;

    const agyConfig = this.getAgyConfig();
    const effectiveModel = parsed.data.model
      ? stripAgyEffortSuffix(parsed.data.model)
      : stripAgyEffortSuffix(agyConfig.model);
    const requestedEffort = parsed.data.effort ?? agyConfig.effort;
    const effectiveEffort = clampAgyEffortForModel(effectiveModel, requestedEffort);

    // Cancel any previous in-flight assist request
    if (this.activeAssistController) {
      this.activeAssistController.abort();
      this.activeAssistController = null;
    }

    const controller = new AbortController();
    this.activeAssistController = controller;
    const onExternalAbort = (): void => controller.abort();
    if (options?.signal) {
      if (options.signal.aborted) {
        controller.abort();
      } else {
        options.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }

    let streamed = false;
    try {
      const result = await bridge.assistSlackReply(
        {
          action: parsed.data.action,
          todo: {
            source: todo.source,
            channelId: todo.channelId,
            channelName: todo.channelName,
            channelType: todo.channelType,
            messageTs: todo.messageTs,
            threadTs: todo.threadTs,
            senderName: todo.senderName,
            displayText: todo.displayText,
            permalink: todo.permalink,
          },
          draftText: parsed.data.draftText,
          contextMessages: parsed.data.contextMessages,
          model: effectiveModel,
          effort: effectiveEffort,
          tone: parsed.data.tone,
          stylePrompt: agyConfig.stylePrompt,
          stream: true,
        },
        {
          signal: controller.signal,
          onStreamDelta: (delta, fullText) => {
            streamed = true;
            this.onAssistStream?.({
              type: 'assist_stream',
              todoId: todo.id,
              action: parsed.data.action,
              ...(parsed.data.requestId ? { requestId: parsed.data.requestId } : {}),
              delta,
              fullText,
              done: false,
            });
          },
        },
      );

      if (result.ok) {
        this.onAssistStream?.({
          type: 'assist_stream',
          todoId: todo.id,
          action: parsed.data.action,
          ...(parsed.data.requestId ? { requestId: parsed.data.requestId } : {}),
          delta: streamed ? '' : result.text,
          fullText: result.text,
          done: true,
        });
      } else if (streamed) {
        this.onAssistStream?.({
          type: 'assist_stream',
          todoId: todo.id,
          action: parsed.data.action,
          ...(parsed.data.requestId ? { requestId: parsed.data.requestId } : {}),
          delta: '',
          fullText: '',
          done: true,
        });
      }
      return result;
    } finally {
      if (options?.signal) {
        options.signal.removeEventListener('abort', onExternalAbort);
      }
      if (this.activeAssistController === controller) {
        this.activeAssistController = null;
      }
    }
  }

  cancelAssist(): ActionResult {
    if (this.activeAssistController) {
      this.activeAssistController.abort();
      this.activeAssistController = null;
    }
    return { ok: true };
  }

  dispose(): void {
    this.disposed = true;
    this.cancelAssist();
  }
}
