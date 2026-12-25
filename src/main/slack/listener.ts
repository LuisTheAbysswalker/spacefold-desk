import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { z } from 'zod';
import { DEFAULT_SLACK_SYNC_HOURS } from '../../shared/constants';
import type {
  SlackListenerState,
  SlackTodoCounts,
  SlackTodoItem,
} from '../../shared/types';
import {
  buildSlackPermalink,
  extractSlackFilesFromRaw,
  SlackApiClient,
  SlackRateLimitError,
  type FetchLike,
  type SlackAuthIdentity,
  type SlackDirectoryAdapter,
  type SlackPersistentCache,
} from './api';
import { extractSlackMessageText } from './blocks-text';
import { formatDisplayHomePath, loadSlackEnv, redactSlackTokens, type SlackEnvConfig } from './env';
import {
  evaluateSlackMessage,
  extractMyReplyWatermark,
  parseSlackTsToMs,
  type SlackFilterOptions,
} from './filter';
import {
  enrichSlackMentionLabelsLocally,
  hasUnresolvedSlackMentionTag,
  type SlackInboxStore,
} from './store';

const execFileAsync = promisify(execFile);

export const MAX_ENVELOPE_DEDUP = 1000;
export const STABILITY_RESET_MS = 30_000;
export const FAST_RECONNECT_MS = 200;
export const BASE_BACKOFF_MS = 1_000;
export const MAX_BACKOFF_MS = 60_000;
export const WAKE_CHECK_INTERVAL_MS = 15_000;
export const WAKE_DRIFT_THRESHOLD_MS = 45_000;
export const WS_HANDSHAKE_TIMEOUT_MS = 15_000;
export const WS_FRAME_TIMEOUT_MS = 10 * 60_000;
export const WS_PING_GRACE_MS = 10_000;
export const DIRECTORY_SYNC_INTERVAL_MS = 24 * 60 * 60 * 1000;

const SocketNestedMessageSchema = z.object({
  ts: z.string().optional(),
  text: z.string().optional(),
  user: z.string().optional(),
  bot_id: z.string().optional(),
  files: z.array(z.unknown()).optional(),
  blocks: z.array(z.unknown()).optional(),
  attachments: z.array(z.unknown()).optional(),
  edited: z
    .object({
      user: z.string().optional(),
      ts: z.string().optional(),
    })
    .optional(),
});

const SocketFrameSchema = z.object({
  type: z.string(),
  envelope_id: z.string().optional(),
  reason: z.string().optional(),
  payload: z
    .object({
      event_id: z.string().optional(),
      event: z
        .object({
          type: z.string().optional(),
          subtype: z.string().optional(),
          hidden: z.boolean().optional(),
          channel: z.string().optional(),
          channel_type: z.string().optional(),
          user: z.string().optional(),
          bot_id: z.string().optional(),
          text: z.string().optional(),
          ts: z.string().optional(),
          thread_ts: z.string().optional(),
          deleted_ts: z.string().optional(),
          files: z.array(z.unknown()).optional(),
          blocks: z.array(z.unknown()).optional(),
          attachments: z.array(z.unknown()).optional(),
          message: SocketNestedMessageSchema.optional(),
          previous_message: SocketNestedMessageSchema.optional(),
        })
        .optional(),
    })
    .optional(),
});

export type SocketEventType = 'open' | 'close' | 'error' | 'message' | 'pong';

/**
 * Minimal WebSocket contract compatible with Node 22 global WebSocket and unit test doubles.
 */
export interface SocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  ping?(): void;
  addEventListener(type: SocketEventType, listener: (ev: unknown) => void): void;
  removeEventListener(type: SocketEventType, listener: (ev: unknown) => void): void;
}

export type WebSocketFactory = (url: string) => SocketLike;

/**
 * Computes exponential backoff delay (1s..60s) with ±20% jitter.
 */
export function computeBackoffDelayMs(
  attempt: number,
  randomFn: () => number = Math.random,
): number {
  const safeAttempt = Math.max(0, Math.min(10, Math.floor(attempt)));
  const base = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * Math.pow(2, safeAttempt));
  const jitterMultiplier = 0.8 + randomFn() * 0.4; // [0.8, 1.2)
  return Math.round(base * jitterMultiplier);
}

/**
 * Bounded FIFO ring set for Socket Mode `envelope_id` deduplication (max 1,000 entries).
 */
export class BoundedEnvelopeDedup {
  private readonly ids = new Set<string>();

  constructor(private readonly maxSize: number = MAX_ENVELOPE_DEDUP) {}

  get size(): number {
    return this.ids.size;
  }

  /**
   * Returns true if `envelopeId` was already seen; otherwise records it and returns false.
   */
  markAndCheckDuplicate(envelopeId: string): boolean {
    if (this.ids.has(envelopeId)) {
      return true;
    }
    if (this.ids.size >= this.maxSize) {
      const oldest = this.ids.values().next().value;
      if (oldest !== undefined) {
        this.ids.delete(oldest);
      }
    }
    this.ids.add(envelopeId);
    return false;
  }
}

export async function detectExternalSlackListener(): Promise<boolean> {
  try {
    const { stdout } = await execFileAsync(
      '/usr/bin/pgrep',
      ['-f', '[s]lack-inbox/listener\\.mjs'],
      { timeout: 3000 },
    );
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

export interface SlackListenerFilterPrefs {
  readonly mutedChannelIds: readonly string[];
  readonly mutedBotIds: readonly string[];
  readonly allowedBotIds: readonly string[];
}

export interface SlackManagedChannelSuppression {
  readonly channelId: string;
  readonly reason: 'managed_handoff';
  readonly todos: readonly SlackTodoItem[];
}

export interface SlackSocketListenerOptions {
  store: SlackInboxStore;
  loadEnv?: () => SlackEnvConfig;
  getSyncHours?: () => number;
  getFilterPrefs?: () => SlackListenerFilterPrefs;
  getManagedHandoffChannelIds?: () => ReadonlySet<string>;
  detectExternalListener?: () => Promise<boolean>;
  createWebSocket?: WebSocketFactory;
  fetchImpl?: FetchLike;
  random?: () => number;
  now?: () => number;
  stabilityResetMs?: number;
  fastReconnectMs?: number;
  wakeCheckIntervalMs?: number;
  wakeDriftThresholdMs?: number;
  handshakeTimeoutMs?: number;
  frameTimeoutMs?: number;
  pingGraceMs?: number;
  watchdogIntervalMs?: number;
  onStateChange?: (state: SlackListenerState) => void;
  onTodosUpdated?: (counts: SlackTodoCounts) => void;
  onNewTodos?: (todos: SlackTodoItem[], source: 'realtime' | 'sync') => void;
  onManagedChannelSuppressed?: (info: SlackManagedChannelSuppression) => void;
}

function defaultCreateWebSocket(url: string): SocketLike {
  const ws = new WebSocket(url);
  return {
    get readyState() {
      return ws.readyState;
    },
    send(data: string) {
      ws.send(data);
    },
    close(code?: number, reason?: string) {
      ws.close(code, reason);
    },
    addEventListener(type, listener) {
      if (type === 'pong') return;
      ws.addEventListener(type, listener);
    },
    removeEventListener(type, listener) {
      if (type === 'pong') return;
      ws.removeEventListener(type, listener);
    },
  };
}

function extractMessageEventData(ev: unknown): string | null {
  if (typeof ev === 'string') return ev;
  if (typeof ev === 'object' && ev !== null && 'data' in ev) {
    const data = ev.data;
    if (typeof data === 'string') return data;
    if (Buffer.isBuffer(data)) return data.toString('utf8');
    if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  }
  return null;
}

/**
 * Single-instance Slack Socket Mode listener embedded in Electron main process.
 * Implements:
 * - Immediate synchronous ACK (<3s deadline) + 1,000-entry FIFO envelope_id dedup
 * - `hello` 30s stability reset
 * - `disconnect` (`refresh_requested` / `warning`): clear activeSocket BEFORE close, fast 200ms reconnect
 * - Exponential backoff 1s..60s with ±20% jitter
 * - External `slack-inbox/listener.mjs` conflict detection
 * - Sleep/wake detection (`handleSystemResume` + 15s/45s drift timer) + incremental catch-up sync
 */
export class SlackSocketListener {
  private readonly store: SlackInboxStore;
  private readonly loadEnv: () => SlackEnvConfig;
  private readonly getSyncHours: () => number;
  private readonly getFilterPrefs?: () => SlackListenerFilterPrefs;
  private readonly getManagedHandoffChannelIds?: () => ReadonlySet<string>;
  private readonly detectExternalListener: () => Promise<boolean>;
  private readonly createWebSocket: WebSocketFactory;
  private readonly fetchImpl?: FetchLike;
  private readonly persistentCache: SlackPersistentCache;
  private readonly directoryAdapter: SlackDirectoryAdapter;
  private readonly random: () => number;
  private readonly now: () => number;
  private readonly stabilityResetMs: number;
  private readonly fastReconnectMs: number;
  private readonly wakeCheckIntervalMs: number;
  private readonly wakeDriftThresholdMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly frameTimeoutMs: number;
  private readonly pingGraceMs: number;
  private readonly watchdogIntervalMs: number;
  private readonly onStateChange?: (state: SlackListenerState) => void;
  private readonly onTodosUpdated?: (counts: SlackTodoCounts) => void;
  private readonly onNewTodos?: (todos: SlackTodoItem[], source: 'realtime' | 'sync') => void;
  private readonly onManagedChannelSuppressed?: (info: SlackManagedChannelSuppression) => void;

  private readonly envelopeDedup = new BoundedEnvelopeDedup(MAX_ENVELOPE_DEDUP);

  private state: SlackListenerState = {
    status: 'unconfigured',
    message: '尚未启动 Slack 实时监听',
  };
  private activeSocket: SocketLike | null = null;
  private activeApiClient: SlackApiClient | null = null;
  private fallbackApiClient: { cacheKey: string; client: SlackApiClient } | null = null;
  private identity: SlackAuthIdentity | null = null;
  private currentEnv: SlackEnvConfig | null = null;

  private attempt = 0;
  private stopped = true;
  private generation = 0;
  private pendingCatchUp = false;
  private syncing = false;
  private lastEventAt: number | null = null;
  private lastStateEventBroadcastAt = 0;
  private lastFrameAt: number | null = null;
  private pingSentAt: number | null = null;
  private lastTickAt = 0;

  private reconnectTimer: NodeJS.Timeout | null = null;
  private stabilityTimer: NodeJS.Timeout | null = null;
  private handshakeTimer: NodeJS.Timeout | null = null;
  private watchdogTimer: NodeJS.Timeout | null = null;
  private wakeTimer: NodeJS.Timeout | null = null;
  private snoozeTimer: NodeJS.Timeout | null = null;
  private readonly inFlightTasks = new Set<Promise<unknown>>();

  constructor(options: SlackSocketListenerOptions) {
    this.store = options.store;
    this.loadEnv = options.loadEnv ?? (() => loadSlackEnv());
    this.getSyncHours = options.getSyncHours ?? (() => DEFAULT_SLACK_SYNC_HOURS);
    this.getFilterPrefs = options.getFilterPrefs;
    this.getManagedHandoffChannelIds = options.getManagedHandoffChannelIds;
    this.detectExternalListener = options.detectExternalListener ?? detectExternalSlackListener;
    this.createWebSocket = options.createWebSocket ?? defaultCreateWebSocket;
    this.fetchImpl = options.fetchImpl;
    this.persistentCache = {
      get: (cacheKey, nowMs) => this.store.getCachedEntity(cacheKey, nowMs),
      set: (cacheKey, value, ttlMs, nowMs) =>
        this.store.setCachedEntity(cacheKey, value, ttlMs, nowMs),
    };
    this.directoryAdapter = {
      getUser: (userId) => this.store.getUser(userId),
      upsertUser: (user, nowMs) => this.store.upsertUser(user, nowMs),
      upsertUsersBatch: (users, nowMs) => this.store.upsertUsersBatch(users, nowMs),
      getUserGroup: (groupId) => this.store.getUserGroup(groupId),
      upsertUserGroup: (group, nowMs) => this.store.upsertUserGroup(group, nowMs),
      upsertUserGroupsBatch: (groups, nowMs) => this.store.upsertUserGroupsBatch(groups, nowMs),
    };
    this.random = options.random ?? Math.random;
    this.now = options.now ?? (() => Date.now());
    this.stabilityResetMs = options.stabilityResetMs ?? STABILITY_RESET_MS;
    this.fastReconnectMs = options.fastReconnectMs ?? FAST_RECONNECT_MS;
    this.wakeCheckIntervalMs = options.wakeCheckIntervalMs ?? WAKE_CHECK_INTERVAL_MS;
    this.wakeDriftThresholdMs = options.wakeDriftThresholdMs ?? WAKE_DRIFT_THRESHOLD_MS;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? WS_HANDSHAKE_TIMEOUT_MS;
    this.frameTimeoutMs = options.frameTimeoutMs ?? WS_FRAME_TIMEOUT_MS;
    this.pingGraceMs = options.pingGraceMs ?? WS_PING_GRACE_MS;
    this.watchdogIntervalMs =
      options.watchdogIntervalMs ??
      Math.min(30_000, Math.max(10, Math.floor(this.frameTimeoutMs / 2)));
    this.onStateChange = options.onStateChange;
    this.onTodosUpdated = options.onTodosUpdated;
    this.onNewTodos = options.onNewTodos;
    this.onManagedChannelSuppressed = options.onManagedChannelSuppressed;
  }

  private emitNotifiableNewTodos(todos: SlackTodoItem[], source: 'realtime' | 'sync'): void {
    if (todos.length === 0) {
      return;
    }
    const managedIds = this.getManagedHandoffChannelIds?.();
    if (!managedIds || managedIds.size === 0) {
      this.onNewTodos?.(todos, source);
      return;
    }
    const notifiable: SlackTodoItem[] = [];
    const suppressedByChannel = new Map<string, SlackTodoItem[]>();
    for (const todo of todos) {
      if (managedIds.has(todo.channelId)) {
        const list = suppressedByChannel.get(todo.channelId) ?? [];
        list.push(todo);
        suppressedByChannel.set(todo.channelId, list);
      } else {
        notifiable.push(todo);
      }
    }
    if (this.onManagedChannelSuppressed) {
      for (const [channelId, suppressedTodos] of suppressedByChannel) {
        try {
          this.onManagedChannelSuppressed({
            channelId,
            reason: 'managed_handoff',
            todos: suppressedTodos,
          });
        } catch {
          // Isolate suppression observer errors
        }
      }
    }
    if (notifiable.length > 0) {
      this.onNewTodos?.(notifiable, source);
    }
  }

  getState(): SlackListenerState {
    return this.state;
  }

  getApiClient(): SlackApiClient | null {
    if (this.activeApiClient) {
      return this.activeApiClient;
    }
    const env = this.loadEnv();
    if (!env.userTokenValid || !env.userToken) {
      this.fallbackApiClient = null;
      return null;
    }
    const cacheKey = `${env.envFilePath}\0${env.envFileExists ? '1' : '0'}\0${env.envFileMtimeMs ?? 'none'}\0${env.userToken}`;
    if (this.fallbackApiClient !== null && this.fallbackApiClient.cacheKey === cacheKey) {
      return this.fallbackApiClient.client;
    }
    const client = new SlackApiClient({
      userToken: env.userToken,
      fetchImpl: this.fetchImpl,
      now: this.now,
      persistentCache: this.persistentCache,
      directory: this.directoryAdapter,
    });
    this.fallbackApiClient = { cacheKey, client };
    return client;
  }

  private trackTask<T>(task: Promise<T>): Promise<T> {
    this.inFlightTasks.add(task);
    void task.finally(() => {
      this.inFlightTasks.delete(task);
    });
    return task;
  }

  private clearSnoozeTimer(): void {
    if (this.snoozeTimer !== null) {
      clearTimeout(this.snoozeTimer);
      this.snoozeTimer = null;
    }
  }

  /**
   * Arms a single timer for the earliest snoozed todo's `snoozed_until` timestamp so the tray
   * badge, desktop renderer, and paired mobile clients wake proactively when snooze expires.
   */
  scheduleSnoozeWakeup(): void {
    this.clearSnoozeTimer();
    if (this.stopped) {
      return;
    }
    let nextDue: number | null;
    try {
      nextDue = this.store.getNextSnoozeDueAtMs();
    } catch {
      return;
    }
    if (nextDue === null) {
      return;
    }
    const maxTimeoutMs = 2_147_483_647;
    const delayMs = Math.min(Math.max(0, nextDue - this.now()), maxTimeoutMs);
    this.snoozeTimer = setTimeout(() => {
      this.snoozeTimer = null;
      if (this.stopped) {
        return;
      }
      try {
        const { wokeCount, counts } = this.store.wakeDueSnoozed(this.now());
        if (wokeCount > 0) {
          this.onTodosUpdated?.(counts);
        }
      } catch {
        // Ignore store errors during shutdown race
      }
      this.scheduleSnoozeWakeup();
    }, delayMs);
    this.snoozeTimer.unref();
  }

  private recordActivityAndMaybeBroadcastState(nowMs: number): void {
    this.lastEventAt = nowMs;
    if (this.state.status !== 'connected') {
      return;
    }
    const throttleMs = 30_000;
    if (
      this.lastStateEventBroadcastAt === 0 ||
      nowMs - this.lastStateEventBroadcastAt >= throttleMs
    ) {
      this.lastStateEventBroadcastAt = nowMs;
      this.setState({
        ...this.state,
        lastEventAt: nowMs,
      });
    }
  }

  async start(): Promise<void> {
    this.stopped = false;
    this.generation += 1;
    this.attempt = 0;
    this.pendingCatchUp = true;
    this.lastStateEventBroadcastAt = 0;
    this.activeApiClient = null;
    this.fallbackApiClient = null;
    this.identity = null;
    this.currentEnv = null;
    this.clearTimers();
    this.teardownActiveSocket();
    this.startWakeMonitor();
    this.scheduleSnoozeWakeup();
    await this.connect(this.generation);
  }

  async restart(): Promise<void> {
    await this.start();
  }

  stop(): void {
    this.stopped = true;
    this.generation += 1;
    this.activeApiClient = null;
    this.fallbackApiClient = null;
    this.identity = null;
    this.currentEnv = null;
    this.clearTimers();
    this.stopWakeMonitor();
    this.teardownActiveSocket();
  }

  async stopAndDrain(timeoutMs: number = 1500): Promise<void> {
    this.stop();
    if (this.inFlightTasks.size === 0) {
      return;
    }
    const pending = Promise.allSettled(Array.from(this.inFlightTasks));
    let timeoutHandle: NodeJS.Timeout | null = null;
    const timeoutPromise = new Promise<void>((resolve) => {
      timeoutHandle = setTimeout(resolve, Math.max(0, timeoutMs));
      timeoutHandle.unref();
    });
    try {
      await Promise.race([pending, timeoutPromise]);
    } finally {
      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle);
      }
    }
  }

  /**
   * Called on Electron `powerMonitor.on('resume')` or sleep drift detection.
   * Immediately closes potentially half-open socket, reconnects, and triggers incremental catch-up sync.
   */
  handleSystemResume(): void {
    if (this.stopped) return;
    this.generation += 1;
    this.attempt = 0;
    this.pendingCatchUp = true;
    this.clearTimers();
    this.teardownActiveSocket();
    this.lastTickAt = this.now();
    this.scheduleSnoozeWakeup();
    void this.connect(this.generation);
  }

  /**
   * Triggers a manual or automatic incremental sync for missed mentions and 1v1 DMs,
   * automatically skipping already-replied items and reconciling existing pending/snoozed items.
   */
  async syncNow(hours?: number): Promise<{
    ok: boolean;
    insertedCount: number;
    skippedRepliedCount: number;
    autoResolvedCount: number;
    counts: SlackTodoCounts;
    message?: string;
  }> {
    if (this.syncing) {
      return {
        ok: true,
        insertedCount: 0,
        skippedRepliedCount: 0,
        autoResolvedCount: 0,
        counts: this.store.getCounts(this.now()),
        message: '已有同步任务正在运行',
      };
    }

    const env = this.loadEnv();
    if (!env.userTokenValid || !env.userToken) {
      return {
        ok: false,
        insertedCount: 0,
        skippedRepliedCount: 0,
        autoResolvedCount: 0,
        counts: this.store.getCounts(this.now()),
        message: '未配置有效的 SLACK_USER_TOKEN，无法同步',
      };
    }

    this.syncing = true;
    try {
      const api = this.activeApiClient ?? this.getApiClient();
      if (!api) {
        return {
          ok: false,
          insertedCount: 0,
          skippedRepliedCount: 0,
          autoResolvedCount: 0,
          counts: this.store.getCounts(this.now()),
          message: '未配置有效的 SLACK_USER_TOKEN，无法同步',
        };
      }

      await this.ensureDirectoryFresh(api);

      let identity = this.identity;
      if (!identity) {
        const auth = await api.authTest();
        if (!auth.ok) {
          return {
            ok: false,
            insertedCount: 0,
            skippedRepliedCount: 0,
            autoResolvedCount: 0,
            counts: this.store.getCounts(this.now()),
            message: `Slack 身份校验失败: ${redactSlackTokens(auth.error)}`,
          };
        }
        identity = auth.identity;
        this.identity = identity;
        this.store.setMeta('my_user_id', identity.userId);
        if (identity.workspaceUrl) {
          this.store.setMeta('workspace_url', identity.workspaceUrl);
        }
      }

      const nowSec = Math.floor(this.now() / 1000);
      const configuredHours = Math.max(1, Math.min(168, this.getSyncHours() || DEFAULT_SLACK_SYNC_HOURS));
      let oldestTs: number;
      if (hours !== undefined && hours > 0) {
        oldestTs = nowSec - Math.floor(Math.min(168, hours) * 3600);
      } else {
        const maxLookbackSec = Math.floor(configuredHours * 3600);
        const savedTsRaw = this.store.getMeta('last_event_ts');
        const savedTs = savedTsRaw ? Number(savedTsRaw) : 0;
        oldestTs =
          Number.isFinite(savedTs) && savedTs > 0
            ? Math.max(savedTs - 120, nowSec - maxLookbackSec)
            : nowSec - maxLookbackSec;
      }

      const filterOptions = this.resolveFilterOptions(env);
      const result = await api.syncMissedMessages({
        myUserId: identity.userId,
        workspaceUrl: identity.workspaceUrl,
        oldestTs,
        allowedBotIds: filterOptions.allowedBotIds,
        mutedChannelIds: filterOptions.mutedChannelIds,
        mutedBotIds: filterOptions.mutedBotIds,
        getExistingDedupKeys: (keys) => this.store.getExistingDedupKeys(keys),
        getEmptyTextDedupKeys: (keys) => this.store.getEmptyTextDedupKeys(keys),
        getPersistedWatermarks: (scopeKeys) => this.store.getReplyWatermarkMap(scopeKeys),
      });

      const enrichedWatermarks = await Promise.all(
        result.discoveredWatermarks.map(async (wm) => {
          if (!wm.replyText) {
            return wm;
          }
          const locallyEnriched = enrichSlackMentionLabelsLocally(wm.replyText, this.store);
          if (!hasUnresolvedSlackMentionTag(locallyEnriched)) {
            return locallyEnriched === wm.replyText ? wm : { ...wm, replyText: locallyEnriched };
          }
          const fullyEnriched = await api.enrichDisplayText(locallyEnriched);
          return fullyEnriched === wm.replyText ? wm : { ...wm, replyText: fullyEnriched };
        }),
      );

      const reconcile = this.store.recordMyReplyWatermarksBatch(enrichedWatermarks, this.now());

      const insertedTodos: SlackTodoItem[] = [];
      let skippedByWatermarkCount = 0;
      let healedEmptyCount = 0;
      for (const candidate of result.items) {
        const inserted = this.store.insertTodoIfNew({
          ...candidate,
          nowMs: this.now(),
        });
        if (inserted.inserted) {
          insertedTodos.push(inserted.todo);
          this.store.advanceLastEventTs(candidate.messageTs);
        } else if (inserted.skippedByWatermark) {
          skippedByWatermarkCount += 1;
        } else if (
          candidate.text.trim().length > 0 ||
          candidate.displayText.trim().length > 0 ||
          candidate.hasFiles
        ) {
          const healed = this.store.backfillEmptyTodoText(
            candidate.channelId,
            candidate.messageTs,
            {
              text: candidate.text,
              displayText: candidate.displayText,
              files: candidate.files,
              hasFiles: candidate.hasFiles,
              nowMs: this.now(),
            },
          );
          if (healed) {
            healedEmptyCount += 1;
          }
        }
      }

      if (!result.rateLimited) {
        healedEmptyCount += await this.repairEmptyTextTodos(api);
      }

      if (healedEmptyCount > 0 && insertedTodos.length > 0) {
        for (let i = 0; i < insertedTodos.length; i += 1) {
          const current = insertedTodos[i];
          if (current && current.displayText.trim().length === 0) {
            const refreshed = this.store.getTodoById(current.id, this.now());
            if (refreshed) {
              insertedTodos[i] = refreshed;
            }
          }
        }
      }

      const backfilledCount = await this.backfillExistingTodoDisplays(api);

      this.store.setMeta('last_sync_at', String(this.now()));
      const counts = this.store.getCounts(this.now());

      if (
        insertedTodos.length > 0 ||
        reconcile.resolvedIds.length > 0 ||
        healedEmptyCount > 0 ||
        backfilledCount > 0
      ) {
        this.onTodosUpdated?.(counts);
      }
      if (insertedTodos.length > 0) {
        this.emitNotifiableNewTodos(insertedTodos, 'sync');
      }

      const totalSkippedReplied = result.skippedRepliedCount + skippedByWatermarkCount;

      if (!result.ok) {
        return {
          ok: false,
          insertedCount: insertedTodos.length,
          skippedRepliedCount: totalSkippedReplied,
          autoResolvedCount: reconcile.resolvedIds.length,
          counts,
          message: result.message,
        };
      }

      return {
        ok: true,
        insertedCount: insertedTodos.length,
        skippedRepliedCount: totalSkippedReplied,
        autoResolvedCount: reconcile.resolvedIds.length,
        counts,
      };
    } finally {
      this.syncing = false;
    }
  }

  private setState(next: SlackListenerState): void {
    this.state = next;
    this.onStateChange?.(next);
  }

  private clearStabilityTimer(): void {
    if (this.stabilityTimer !== null) {
      clearTimeout(this.stabilityTimer);
      this.stabilityTimer = null;
    }
  }

  private clearHandshakeTimer(): void {
    if (this.handshakeTimer !== null) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
  }

  private clearWatchdogTimer(): void {
    if (this.watchdogTimer !== null) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    this.pingSentAt = null;
  }

  private clearTimers(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.clearStabilityTimer();
    this.clearHandshakeTimer();
    this.clearWatchdogTimer();
    this.clearSnoozeTimer();
  }

  private startHandshakeTimer(ws: SocketLike, gen: number): void {
    this.clearHandshakeTimer();
    this.handshakeTimer = setTimeout(() => {
      this.handshakeTimer = null;
      if (this.stopped || this.activeSocket !== ws || gen !== this.generation) {
        return;
      }
      this.teardownActiveSocket();
      this.scheduleBackoffReconnect('Slack Socket Mode 握手超时，准备自动重连', gen);
    }, this.handshakeTimeoutMs);
    this.handshakeTimer.unref();
  }

  private startFrameWatchdog(ws: SocketLike, gen: number): void {
    this.clearWatchdogTimer();
    this.lastFrameAt = this.now();
    this.pingSentAt = null;
    this.watchdogTimer = setInterval(() => {
      if (this.stopped || this.activeSocket !== ws || gen !== this.generation) {
        this.clearWatchdogTimer();
        return;
      }

      // Recover if the socket left OPEN (readyState !== 1) without delivering a `close` event.
      if (ws.readyState !== 1) {
        this.clearWatchdogTimer();
        this.clearStabilityTimer();
        this.teardownActiveSocket();
        this.scheduleBackoffReconnect('Socket Mode 连接已关闭，准备自动重连', gen);
        return;
      }

      // Node/Electron WHATWG WebSocket (undici) handles control Ping/Pong internally and does not
      // expose `ping()` / `'pong'`. Because Slack Socket Mode emits no application-level JSON
      // heartbeats on quiet workspaces, idle silence alone MUST NOT trigger false-positive error
      // disconnects (recovery relies on undici control frames, Slack `refresh_requested`, and wake drift).
      if (typeof ws.ping !== 'function') {
        return;
      }

      const nowMs = this.now();
      const lastFrame = this.lastFrameAt ?? nowMs;

      if (this.pingSentAt !== null) {
        if (nowMs - this.pingSentAt >= this.pingGraceMs) {
          this.clearWatchdogTimer();
          this.clearStabilityTimer();
          this.teardownActiveSocket();
          this.scheduleBackoffReconnect('Socket Mode 心跳响应超时，判定半开连接并重连', gen);
        }
        return;
      }

      if (nowMs - lastFrame >= this.frameTimeoutMs) {
        this.pingSentAt = nowMs;
        try {
          ws.ping();
        } catch {
          this.clearWatchdogTimer();
          this.clearStabilityTimer();
          this.teardownActiveSocket();
          this.scheduleBackoffReconnect('Socket Mode 心跳探测失败，准备自动重连', gen);
        }
      }
    }, this.watchdogIntervalMs);
    this.watchdogTimer.unref();
  }

  private startWakeMonitor(): void {
    this.stopWakeMonitor();
    this.lastTickAt = this.now();
    this.wakeTimer = setInterval(() => {
      const current = this.now();
      const elapsed = current - this.lastTickAt;
      this.lastTickAt = current;
      if (elapsed > this.wakeDriftThresholdMs) {
        this.handleSystemResume();
      }
    }, this.wakeCheckIntervalMs);
    this.wakeTimer.unref();
  }

  private stopWakeMonitor(): void {
    if (this.wakeTimer !== null) {
      clearInterval(this.wakeTimer);
      this.wakeTimer = null;
    }
  }

  /**
   * Clears `activeSocket` BEFORE closing so stale close callbacks cannot schedule conflicting reconnects.
   */
  private teardownActiveSocket(): void {
    this.clearHandshakeTimer();
    this.clearWatchdogTimer();
    const oldSocket = this.activeSocket;
    this.activeSocket = null;
    if (oldSocket) {
      try {
        oldSocket.close(1000, 'client_reset');
      } catch {
        // Ignore already-closed socket
      }
    }
  }

  private async connect(gen: number): Promise<void> {
    if (this.stopped || gen !== this.generation) return;

    // 1. Check external slack-inbox/listener.mjs conflict
    const hasExternal = await this.detectExternalListener().catch(() => false);
    if (this.stopped || gen !== this.generation) return;
    if (hasExternal) {
      this.setState({
        status: 'paused_external_conflict',
        message: '检测到外部 slack-inbox/listener.mjs 正在运行，已自动暂停内置监听避免抢占事件；停止外部进程后可点击重启监听',
      });
      return;
    }

    // 2. Dynamically reload env config on every connect (supports token rotation & custom path switches)
    const env = this.loadEnv();
    this.currentEnv = env;
    if (!env.appTokenValid || !env.appToken || !env.userTokenValid || !env.userToken) {
      this.activeApiClient = null;
      this.fallbackApiClient = null;
      this.identity = null;
      this.setState({
        status: 'unconfigured',
        message: `未检测到完整的 Slack Socket Mode 凭据（需在 ${formatDisplayHomePath(env.envFilePath)} 配置 SLACK_APP_TOKEN 与 SLACK_USER_TOKEN）`,
      });
      return;
    }

    this.setState({
      status: 'connecting',
      attempt: this.attempt,
    });

    const api = new SlackApiClient({
      userToken: env.userToken,
      fetchImpl: this.fetchImpl,
      now: this.now,
      persistentCache: this.persistentCache,
      directory: this.directoryAdapter,
    });
    this.activeApiClient = api;
    this.fallbackApiClient = null;

    // 3. Authenticate user identity via auth.test
    const authRes = await api.authTest();
    if (this.stopped || gen !== this.generation) return;
    if (!authRes.ok) {
      this.scheduleBackoffReconnect(`Slack 认证失败: ${redactSlackTokens(authRes.error)}`, gen);
      return;
    }
    this.identity = authRes.identity;
    this.store.setMeta('my_user_id', authRes.identity.userId);
    if (authRes.identity.workspaceUrl) {
      this.store.setMeta('workspace_url', authRes.identity.workspaceUrl);
    }

    // 4. Open Socket Mode WSS URL using App-Level Token (xapp-)
    const openRes = await api.openSocketConnection(env.appToken);
    if (this.stopped || gen !== this.generation) return;
    if (!openRes.ok) {
      this.scheduleBackoffReconnect(
        `apps.connections.open 失败: ${redactSlackTokens(openRes.error)}`,
        gen,
      );
      return;
    }

    // 5. Establish WebSocket connection
    let ws: SocketLike;
    try {
      ws = this.createWebSocket(openRes.url);
    } catch (err: unknown) {
      this.scheduleBackoffReconnect(
        `创建 WebSocket 失败: ${redactSlackTokens(err instanceof Error ? err.message : String(err))}`,
        gen,
      );
      return;
    }

    this.activeSocket = ws;
    this.lastFrameAt = this.now();
    this.pingSentAt = null;
    this.startHandshakeTimer(ws, gen);

    ws.addEventListener('open', () => {
      if (this.stopped || this.activeSocket !== ws || gen !== this.generation) return;
      this.lastFrameAt = this.now();
      this.pingSentAt = null;
    });

    ws.addEventListener('pong', () => {
      if (this.stopped || this.activeSocket !== ws || gen !== this.generation) return;
      this.lastFrameAt = this.now();
      this.pingSentAt = null;
    });

    ws.addEventListener('message', (ev) => {
      if (this.stopped || this.activeSocket !== ws) return;
      this.lastFrameAt = this.now();
      this.pingSentAt = null;
      const raw = extractMessageEventData(ev);
      if (raw !== null) {
        this.handleRawFrame(ws, raw, gen);
      }
    });

    ws.addEventListener('error', () => {
      if (this.stopped || this.activeSocket !== ws) return;
      // Close event typically follows error; if socket stays stuck handshake/watchdog will recover it
    });

    ws.addEventListener('close', () => {
      // CRITICAL: Ignore close if activeSocket was already cleared (e.g. during refresh_requested fast reconnect)
      if (this.stopped || this.activeSocket !== ws || gen !== this.generation) {
        return;
      }
      this.activeSocket = null;
      this.clearStabilityTimer();
      this.clearHandshakeTimer();
      this.clearWatchdogTimer();
      this.scheduleBackoffReconnect('Socket Mode 连接已断开，准备自动重连', gen);
    });
  }

  private handleRawFrame(ws: SocketLike, raw: string, gen: number): void {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      return;
    }

    const parsed = SocketFrameSchema.safeParse(parsedJson);
    if (!parsed.success) {
      return;
    }
    const frame = parsed.data;

    // 1. IMMEDIATE synchronous ACK within 3-second deadline BEFORE any async work
    if (frame.envelope_id && frame.envelope_id.length > 0) {
      try {
        ws.send(JSON.stringify({ envelope_id: frame.envelope_id }));
      } catch {
        // Socket may already be closing
      }
      if (this.envelopeDedup.markAndCheckDuplicate(frame.envelope_id)) {
        return;
      }
    }

    // 2. Lifecycle frames
    if (frame.type === 'hello') {
      const nowMs = this.now();
      this.clearHandshakeTimer();
      this.startFrameWatchdog(ws, gen);
      this.store.setMeta('last_connected_at', String(nowMs));
      const myAvatarUrl = this.identity?.userId
        ? (this.store.getUser(this.identity.userId)?.avatarUrl ?? null)
        : null;
      this.setState({
        status: 'connected',
        connectedSince: nowMs,
        userLabel: this.identity?.userLabel ?? '',
        team: this.identity?.team ?? '',
        avatarUrl: myAvatarUrl,
        lastEventAt: this.lastEventAt,
      });

      if (this.stabilityTimer !== null) {
        clearTimeout(this.stabilityTimer);
      }
      this.stabilityTimer = setTimeout(() => {
        if (!this.stopped && gen === this.generation && this.activeSocket === ws) {
          this.attempt = 0;
        }
      }, this.stabilityResetMs);
      this.stabilityTimer.unref();

      if (this.pendingCatchUp) {
        this.pendingCatchUp = false;
        void this.trackTask(this.syncNow()).catch(() => undefined);
      } else if (
        this.activeApiClient &&
        this.store.getMeta('users_avatar_backfilled_v1') !== '1' &&
        this.store.countUsersMissingAvatar() > 0
      ) {
        // One-time non-blocking avatar backfill for upgraded SQLite directories
        const apiForBackfill = this.activeApiClient;
        void this.trackTask(
          this.ensureDirectoryFresh(apiForBackfill)
            .then(() => {
              if (this.stopped || gen !== this.generation) return;
              this.refreshConnectedAvatarState();
              this.onTodosUpdated?.(this.store.getCounts(this.now()));
            }),
        ).catch(() => undefined);
      }
      return;
    }

    if (frame.type === 'disconnect') {
      // Clear activeSocket reference FIRST so old socket's `close` cannot trigger backoff
      if (this.activeSocket === ws) {
        this.activeSocket = null;
      }
      this.clearStabilityTimer();
      this.clearHandshakeTimer();
      this.clearWatchdogTimer();
      try {
        ws.close(1000, frame.reason ?? 'refresh_requested');
      } catch {
        // Ignore close errors
      }
      if (frame.reason === 'refresh_requested' || frame.reason === 'warning' || !frame.reason) {
        this.scheduleFastReconnect(gen);
      } else {
        this.scheduleBackoffReconnect(`Slack 要求断开连接: ${frame.reason}`, gen);
      }
      return;
    }

    // 3. Events API message pipeline (async, after synchronous ACK)
    if (frame.type === 'events_api' && frame.payload?.event) {
      void this.trackTask(
        this.handleEventsApiMessage(frame.payload.event, frame.payload.event_id ?? null),
      ).catch(() => undefined);
    }
  }

  private resolveFilterOptions(env?: SlackEnvConfig | null): SlackFilterOptions {
    const prefs = this.getFilterPrefs?.();
    const mutedChannelIds = new Set<string>(prefs?.mutedChannelIds ?? []);
    const mutedBotIds = new Set<string>(prefs?.mutedBotIds ?? []);
    const allowedBotIds = new Set<string>();
    if (env?.allowedBotIds) {
      for (const id of env.allowedBotIds) {
        if (!mutedBotIds.has(id)) {
          allowedBotIds.add(id);
        }
      }
    }
    if (prefs?.allowedBotIds) {
      for (const id of prefs.allowedBotIds) {
        if (!mutedBotIds.has(id)) {
          allowedBotIds.add(id);
        }
      }
    }
    return {
      allowedBotIds,
      mutedChannelIds,
      mutedBotIds,
    };
  }

  private async handleEventsApiMessage(
    event: NonNullable<NonNullable<z.infer<typeof SocketFrameSchema>['payload']>['event']>,
    eventId: string | null,
  ): Promise<void> {
    const identity = this.identity;
    const api = this.activeApiClient;
    if (!identity || !api) return;

    // 0a. Handle Slack `message_changed` edits for already-stored todos
    if (event.type === 'message' && event.subtype === 'message_changed') {
      const channelId = event.channel?.trim() ?? '';
      const editedMsg = event.message;
      const targetTs = editedMsg?.ts?.trim() || event.previous_message?.ts?.trim() || '';
      if (channelId.length > 0 && targetTs.length > 0 && editedMsg) {
        // Fast-path: read-only existence check BEFORE calling Slack API enrichment or opening a write tx
        if (!this.store.hasTodoByDedupKey(channelId, targetTs)) {
          this.recordActivityAndMaybeBroadcastState(this.now());
          return;
        }
        const rawText = extractSlackMessageText(editedMsg);
        const displayText = await api.enrichDisplayText(rawText);
        if (this.stopped) return;
        const files =
          editedMsg.files !== undefined ? extractSlackFilesFromRaw(editedMsg.files) : undefined;
        const editedAt = editedMsg.edited?.ts
          ? parseSlackTsToMs(editedMsg.edited.ts)
          : this.now();
        const changeRes = this.store.updateTodoFromMessageChanged(channelId, targetTs, {
          text: rawText,
          displayText,
          files,
          hasFiles: files !== undefined ? files.length > 0 : undefined,
          editedAt,
          nowMs: this.now(),
        });
        this.recordActivityAndMaybeBroadcastState(this.now());
        if (changeRes.updated) {
          this.onTodosUpdated?.(this.store.getCounts(this.now()));
        }
      }
      return;
    }

    // 0b. Handle Slack `message_deleted` revocations for already-stored todos
    if (event.type === 'message' && event.subtype === 'message_deleted') {
      const channelId = event.channel?.trim() ?? '';
      const deletedTs = event.deleted_ts?.trim() || event.previous_message?.ts?.trim() || '';
      if (channelId.length > 0 && deletedTs.length > 0) {
        // Fast-path: read-only existence check BEFORE opening a write tx
        if (!this.store.hasTodoByDedupKey(channelId, deletedTs)) {
          this.recordActivityAndMaybeBroadcastState(this.now());
          return;
        }
        const deleteRes = this.store.markTodoDeletedByTs(channelId, deletedTs, this.now());
        this.recordActivityAndMaybeBroadcastState(this.now());
        if (deleteRes.updated) {
          this.onTodosUpdated?.(this.store.getCounts(this.now()));
        }
      }
      return;
    }

    // 1. Capture user's own replies from any Slack client (mobile/desktop/web) to update
    //    local reply watermarks and auto-resolve matching pending/snoozed todos in real time.
    const myReply = extractMyReplyWatermark(event, identity.userId);
    if (myReply !== null) {
      let effectiveReplyText = myReply.replyText;
      if (effectiveReplyText.length > 0) {
        effectiveReplyText = enrichSlackMentionLabelsLocally(effectiveReplyText, this.store);
        if (hasUnresolvedSlackMentionTag(effectiveReplyText)) {
          effectiveReplyText = await api.enrichDisplayText(effectiveReplyText);
          if (this.stopped) return;
        }
      }
      const reconcile = this.store.recordMyReplyWatermark(
        effectiveReplyText === myReply.replyText
          ? myReply
          : { ...myReply, replyText: effectiveReplyText },
        this.now(),
      );
      this.store.advanceLastEventTs(myReply.replyTs);
      this.recordActivityAndMaybeBroadcastState(this.now());
      if (reconcile.resolvedIds.length > 0) {
        this.onTodosUpdated?.(reconcile.counts);
      }
      return;
    }

    const evaluated = evaluateSlackMessage(
      event,
      identity.userId,
      this.resolveFilterOptions(this.currentEnv),
    );
    if (!evaluated.matched) {
      return;
    }

    // Skip out-of-order incoming messages that already have a newer reply watermark
    if (
      this.store.hasRepliedAfter({
        channelId: evaluated.channelId,
        channelType: evaluated.channelType,
        messageTs: evaluated.messageTs,
        threadTs: evaluated.threadTs,
      })
    ) {
      this.store.advanceLastEventTs(evaluated.messageTs);
      return;
    }

    const senderName = await api.resolveUserName(evaluated.senderId);
    const channelInfo = await api.resolveChannelInfo(
      evaluated.channelId,
      evaluated.channelType,
      senderName,
    );
    const displayText = await api.enrichDisplayText(evaluated.text);
    const permalink = buildSlackPermalink(
      identity.workspaceUrl,
      evaluated.channelId,
      evaluated.messageTs,
      evaluated.threadTs,
    );

    const insertRes = this.store.insertTodoIfNew({
      eventId,
      source: evaluated.source,
      channelId: evaluated.channelId,
      channelName: channelInfo.name,
      channelType: channelInfo.channelType,
      messageTs: evaluated.messageTs,
      threadTs: evaluated.threadTs,
      senderId: evaluated.senderId,
      senderName,
      botId: evaluated.botId,
      text: evaluated.text,
      displayText,
      permalink,
      hasFiles: evaluated.hasFiles,
      files: evaluated.files,
      messageCreatedAt: evaluated.messageCreatedAt,
      nowMs: this.now(),
    });

    this.store.advanceLastEventTs(evaluated.messageTs);
    this.lastEventAt = this.now();
    if (this.state.status === 'connected') {
      this.setState({
        ...this.state,
        lastEventAt: this.lastEventAt,
      });
    }

    if (insertRes.inserted) {
      const counts = this.store.getCounts(this.now());
      this.onTodosUpdated?.(counts);
      this.emitNotifiableNewTodos([insertRes.todo], 'realtime');
    } else if (
      !insertRes.skippedByWatermark &&
      (evaluated.text.trim().length > 0 || evaluated.hasFiles)
    ) {
      const healed = this.store.backfillEmptyTodoText(
        evaluated.channelId,
        evaluated.messageTs,
        {
          text: evaluated.text,
          displayText,
          files: evaluated.files,
          hasFiles: evaluated.hasFiles,
          nowMs: this.now(),
        },
      );
      if (healed) {
        this.onTodosUpdated?.(this.store.getCounts(this.now()));
      }
    }
  }

  private refreshConnectedAvatarState(): void {
    if (this.state.status !== 'connected' || !this.identity?.userId) {
      return;
    }
    const freshAvatarUrl = this.store.getUser(this.identity.userId)?.avatarUrl ?? null;
    if (freshAvatarUrl && freshAvatarUrl !== this.state.avatarUrl) {
      this.setState({
        ...this.state,
        avatarUrl: freshAvatarUrl,
      });
    }
  }

  private async ensureDirectoryFresh(api: SlackApiClient): Promise<void> {
    const nowMs = this.now();
    const lastUsersSync = Number(this.store.getMeta('users_directory_synced_at') ?? '0');
    const needAvatarBackfill =
      this.store.getMeta('users_avatar_backfilled_v1') !== '1' &&
      this.store.countUsersMissingAvatar() > 0;
    const needUsersSync =
      this.store.countUsers() === 0 ||
      needAvatarBackfill ||
      !Number.isFinite(lastUsersSync) ||
      nowMs - lastUsersSync >= DIRECTORY_SYNC_INTERVAL_MS;

    const lastGroupsSync = Number(this.store.getMeta('usergroups_directory_synced_at') ?? '0');
    const needGroupsSync =
      !Number.isFinite(lastGroupsSync) ||
      lastGroupsSync <= 0 ||
      nowMs - lastGroupsSync >= DIRECTORY_SYNC_INTERVAL_MS;

    const tasks: Array<Promise<void>> = [];
    if (needUsersSync) {
      tasks.push(
        api
          .syncUserDirectory()
          .then((res) => {
            if (res.ok && res.count > 0) {
              this.store.setMeta('users_directory_synced_at', String(this.now()));
              this.store.setMeta('users_avatar_backfilled_v1', '1');
              this.refreshConnectedAvatarState();
            }
          })
          .catch(() => {
            // Never block message sync on directory refresh errors
          }),
      );
    }

    if (needGroupsSync) {
      tasks.push(
        api
          .syncUserGroupsDirectory()
          .then((res) => {
            if (res.ok) {
              this.store.setMeta('usergroups_directory_synced_at', String(this.now()));
            }
          })
          .catch(() => {
            // Optional scope (usergroups:read); degrade gracefully
          }),
      );
    }

    if (tasks.length > 0) {
      await Promise.all(tasks);
    }
  }

  private async repairEmptyTextTodos(api: SlackApiClient): Promise<number> {
    let healedCount = 0;
    const startGen = this.generation;
    try {
      const emptyTodos = this.store.listEmptyTextTodos(15);
      for (const todo of emptyTodos) {
        if (this.generation !== startGen) {
          break;
        }
        try {
          const fetched = await api.fetchSingleMessageText(
            todo.channelId,
            todo.messageTs,
            todo.threadTs,
          );
          if (!fetched) {
            continue;
          }
          const hasText = fetched.text.trim().length > 0;
          if (!hasText && !fetched.hasFiles) {
            continue;
          }
          const displayText = hasText ? await api.enrichDisplayText(fetched.text) : '';
          if (this.generation !== startGen) {
            break;
          }
          const healed = this.store.backfillEmptyTodoText(todo.channelId, todo.messageTs, {
            text: fetched.text,
            displayText,
            files: fetched.files,
            hasFiles: fetched.hasFiles,
            nowMs: this.now(),
          });
          if (healed) {
            healedCount += 1;
          }
        } catch (err: unknown) {
          if (err instanceof SlackRateLimitError) {
            break;
          }
          // Non-fatal per-item error: continue healing remaining empty-text todos
        }
      }
    } catch {
      // Non-fatal background repair pass
    }
    return healedCount;
  }

  private async backfillExistingTodoDisplays(api: SlackApiClient): Promise<number> {
    let updatedCount = 0;
    try {
      const candidates = this.store.listTodosForDisplayBackfill(120);
      for (const row of candidates) {
        const needsSender = /^[UW][A-Z0-9]{7,}$/.test(row.senderName);
        const nextSenderName = needsSender
          ? await api.resolveUserName(row.senderId)
          : row.senderName;
        const nextDisplayText = hasUnresolvedSlackMentionTag(row.displayText)
          ? await api.enrichDisplayText(row.text)
          : row.displayText;
        const nextReplyText =
          row.replyText && hasUnresolvedSlackMentionTag(row.replyText)
            ? await api.enrichDisplayText(row.replyText)
            : row.replyText;

        const senderChanged = nextSenderName !== row.senderName;
        const displayChanged = nextDisplayText !== row.displayText;
        const replyChanged = nextReplyText !== row.replyText;
        if (senderChanged || displayChanged || replyChanged) {
          this.store.updateTodoDisplay(row.id, {
            senderName: senderChanged ? nextSenderName : undefined,
            displayText: displayChanged ? nextDisplayText : undefined,
            replyText: replyChanged ? nextReplyText : undefined,
          });
          updatedCount += 1;
        }
      }
    } catch {
      // Non-fatal background display backfill
    }
    return updatedCount;
  }

  private scheduleFastReconnect(gen: number): void {
    if (this.stopped || gen !== this.generation) return;
    this.pendingCatchUp = true;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
    }
    this.setState({
      status: 'connecting',
      attempt: 0,
    });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect(gen);
    }, this.fastReconnectMs);
    this.reconnectTimer.unref();
  }

  private scheduleBackoffReconnect(message: string, gen: number): void {
    if (this.stopped || gen !== this.generation) return;
    this.pendingCatchUp = true;
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
    }
    const delayMs = computeBackoffDelayMs(this.attempt, this.random);
    this.attempt += 1;
    const nextRetryAt = this.now() + delayMs;
    this.setState({
      status: 'error',
      message: redactSlackTokens(message),
      nextRetryAt,
    });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect(gen);
    }, delayMs);
    this.reconnectTimer.unref();
  }
}
