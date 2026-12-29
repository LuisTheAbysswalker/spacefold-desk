import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import {
  createServer,
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PassThrough } from 'node:stream';
import { z } from 'zod';
import {
  LOCAL_IM_MAX_ATTACHMENT_BYTES,
  MacFsDirectoryListingSchema,
  MacFsFilePreviewSchema,
  SlackActionResultSchema,
  SlackBatchStatusUpdateInputSchema,
  SlackContextResultSchema,
  SlackListResultSchema,
  SlackReactionInputSchema,
  SlackReplyAssistInputSchema,
  SlackReplyAssistResultSchema,
  SlackReplyInputSchema,
  SlackSaveDraftInputSchema,
  SlackStatusUpdateInputSchema,
  SlackTodoFilterSchema,
  clampAgyEffortForModel,
  stripAgyEffortSuffix,
  type AgyEffortLevel,
  type MobileBridgePushEvent,
  type SlackListenerState,
  type SlackPushEvent,
  type SlackSyncHours,
  type SlackTodoCounts,
  type SlackTodoDraft,
  type SlackTodoItem,
} from '../../shared/types';
import { LocalImBridgeService } from './local-im-bridge';
import { MacFsBrowserService } from './mac-fs-browser';
import { PasswordVaultService } from './password-vault';
import {
  MobileCompanionServer,
  isAllowedCompanionHostHeader,
  isLoopbackIp,
  isTailnetIpv4,
  resolveMacComputerName,
  type BridgeClipboardAdapter,
  type BridgeClipboardImageData,
  type MobileCompanionServerOptions,
  type MobileCompanionSlackPreferences,
  type MobileCompanionSlackServiceLike,
} from './mobile-companion';
import { MobileDropStore } from './mobile-drop-store';
import type { MacPowerControlLike } from './mac-power-control';
import type { MacWindowControlLike } from './mac-window-control';

const ErrorBodySchema = z.object({
  ok: z.literal(false),
  error: z.string(),
  message: z.string(),
});

const PairSuccessBodySchema = z.object({
  ok: z.literal(true),
  deviceId: z.string().min(1),
  deviceToken: z.string().regex(/^[0-9a-f]{64}$/),
  macName: z.string().min(1),
  protocolVersion: z.literal(1),
});

const HealthBodySchema = z.object({
  ok: z.literal(true),
  macName: z.string(),
  listenerState: z.object({ status: z.string() }).passthrough(),
  agyConfig: z.object({ model: z.string(), effort: z.string() }),
  syncHours: z.number(),
  counts: z.object({
    pending: z.number(),
    snoozed: z.number(),
    replied: z.number(),
    done: z.number(),
    ignored: z.number(),
    total: z.number(),
  }),
});

interface HttpJsonResponse {
  status: number;
  headers: IncomingMessage['headers'];
  body: unknown;
  rawText: string;
  rawBuffer: Buffer;
}

function sendHttpRequest(options: {
  port: number;
  method: 'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  path: string;
  token?: string;
  body?: unknown;
  rawBody?: string | Buffer;
  headers?: Record<string, string | number>;
}): Promise<HttpJsonResponse> {
  return new Promise((resolve, reject) => {
    const payload: Buffer | undefined =
      options.rawBody !== undefined
        ? Buffer.isBuffer(options.rawBody)
          ? options.rawBody
          : Buffer.from(options.rawBody, 'utf8')
        : options.body !== undefined
          ? Buffer.from(JSON.stringify(options.body), 'utf8')
          : undefined;
    const headers: Record<string, string | number> = { ...(options.headers ?? {}) };
    if (options.token) {
      headers.Authorization = `Bearer ${options.token}`;
    }
    if (payload !== undefined) {
      if (headers['Content-Type'] === undefined && headers['content-type'] === undefined) {
        headers['Content-Type'] = 'application/json';
      }
      if (headers['Content-Length'] === undefined && headers['content-length'] === undefined) {
        headers['Content-Length'] = payload.length;
      }
    }

    let settled = false;
    let receivedResponse = false;
    let writeTimer: ReturnType<typeof setTimeout> | null = null;
    const clearWriteTimer = (): void => {
      if (writeTimer !== null) {
        clearTimeout(writeTimer);
        writeTimer = null;
      }
    };

    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        headers,
      },
      (res) => {
        receivedResponse = true;
        clearWriteTimer();
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          if (settled) return;
          settled = true;
          clearWriteTimer();
          const rawBuffer = Buffer.concat(chunks);
          const rawText = rawBuffer.toString('utf8');
          let parsed: unknown = null;
          try {
            parsed = JSON.parse(rawText);
          } catch {
            parsed = rawText;
          }
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: parsed,
            rawText,
            rawBuffer,
          });
        });
      },
    );

    req.on('error', (err: NodeJS.ErrnoException) => {
      clearWriteTimer();
      if (settled) return;
      if (receivedResponse && (err.code === 'EPIPE' || err.code === 'ECONNRESET')) {
        return;
      }
      settled = true;
      reject(err);
    });

    if (payload === undefined || payload.length <= 64 * 1024) {
      if (payload !== undefined) {
        req.write(payload);
      }
      req.end();
    } else {
      // Stream >64KB bodies in chunks across poll ticks so early 413 + Connection: close
      // responses on loopback are read cleanly before saturating socket buffers (macOS EPIPE).
      const chunkSize = 64 * 1024;
      let offset = 0;
      const scheduleNext = (): void => {
        if (settled || receivedResponse || req.destroyed) return;
        writeTimer = setTimeout(writeNext, 5);
        writeTimer.unref();
      };
      const writeNext = (): void => {
        writeTimer = null;
        if (settled || receivedResponse || req.destroyed) return;
        if (offset >= payload.length) {
          req.end();
          return;
        }
        const chunk = payload.subarray(offset, Math.min(offset + chunkSize, payload.length));
        offset += chunk.length;
        const canContinue = req.write(chunk);
        if (offset >= payload.length) {
          req.end();
        } else if (canContinue) {
          scheduleNext();
        } else {
          req.once('drain', scheduleNext);
        }
      };
      writeNext();
    }
  });
}

interface SseConnection {
  readonly statusCode: number;
  readonly chunks: string[];
  waitForText: (substring: string, timeoutMs?: number) => Promise<void>;
  waitForClose: (timeoutMs?: number) => Promise<void>;
  close: () => void;
}

function openSseConnection(
  port: number,
  token: string,
  path: string = '/api/v1/slack/events',
): Promise<SseConnection> {
  return new Promise((resolve, reject) => {
    const req: ClientRequest = httpRequest(
      {
        host: '127.0.0.1',
        port,
        method: 'GET',
        path,
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'text/event-stream',
        },
      },
      (res: IncomingMessage) => {
        const chunks: string[] = [];
        let closed = false;
        const textWaiters: Array<{
          substring: string;
          resolve: () => void;
          timer: ReturnType<typeof setTimeout>;
        }> = [];
        const closeWaiters: Array<{
          resolve: () => void;
          timer: ReturnType<typeof setTimeout>;
        }> = [];

        const notifyTextWaiters = (): void => {
          const combined = chunks.join('');
          for (let i = textWaiters.length - 1; i >= 0; i -= 1) {
            const waiter = textWaiters[i];
            if (waiter && combined.includes(waiter.substring)) {
              clearTimeout(waiter.timer);
              textWaiters.splice(i, 1);
              waiter.resolve();
            }
          }
        };

        const markClosed = (): void => {
          if (closed) return;
          closed = true;
          while (closeWaiters.length > 0) {
            const waiter = closeWaiters.pop();
            if (waiter) {
              clearTimeout(waiter.timer);
              waiter.resolve();
            }
          }
        };

        res.setEncoding('utf8');
        res.on('data', (chunk: string) => {
          chunks.push(chunk);
          notifyTextWaiters();
        });
        res.on('end', markClosed);
        res.on('close', markClosed);
        res.on('error', markClosed);

        resolve({
          statusCode: res.statusCode ?? 0,
          chunks,
          waitForText: (substring: string, timeoutMs = 3000) => {
            if (chunks.join('').includes(substring)) {
              return Promise.resolve();
            }
            return new Promise<void>((resWait, rejWait) => {
              const timer = setTimeout(() => {
                rejWait(
                  new Error(
                    `Timed out waiting for SSE text "${substring}". Received: ${chunks.join('')}`,
                  ),
                );
              }, timeoutMs);
              textWaiters.push({ substring, resolve: resWait, timer });
            });
          },
          waitForClose: (timeoutMs = 3000) => {
            if (closed) {
              return Promise.resolve();
            }
            return new Promise<void>((resClose, rejClose) => {
              const timer = setTimeout(() => {
                rejClose(new Error('Timed out waiting for SSE connection close'));
              }, timeoutMs);
              closeWaiters.push({ resolve: resClose, timer });
            });
          },
          close: () => {
            req.destroy();
            res.destroy();
          },
        });
      },
    );

    req.on('error', reject);
    req.end();
  });
}

interface InMemorySlackStub {
  readonly service: MobileCompanionSlackServiceLike;
  readonly getCounts: () => SlackTodoCounts;
  readonly insertTodo: (input: {
    source: string;
    channelId: string;
    channelName: string;
    channelType: string;
    messageTs: string;
    threadTs: string | null;
    senderId: string;
    senderName: string;
    displayText: string;
    permalink: string | null;
    hasFiles: boolean;
    messageCreatedAt: number;
  }) => SlackTodoItem;
  readonly api: {
    postMessage: ReturnType<typeof vi.fn>;
    addReaction: ReturnType<typeof vi.fn>;
    getFrequentReactions: ReturnType<typeof vi.fn>;
    syncUserDirectory: ReturnType<typeof vi.fn>;
  };
  readonly listener: {
    syncNow: ReturnType<typeof vi.fn>;
  };
}

function createInMemorySlackStub(options?: {
  readonly getAgyConfig?: () => { model: string; effort: AgyEffortLevel };
  readonly assistMock?: ReturnType<typeof vi.fn>;
  readonly cancelAssistMock?: ReturnType<typeof vi.fn>;
}): InMemorySlackStub {
  const todos: SlackTodoItem[] = [];
  const drafts = new Map<number, SlackTodoDraft>();
  let nextId = 1;

  const getCounts = (): SlackTodoCounts => {
    const counts: SlackTodoCounts = {
      pending: 0,
      snoozed: 0,
      replied: 0,
      done: 0,
      ignored: 0,
      total: todos.length,
    };
    for (const todo of todos) {
      counts[todo.status] += 1;
    }
    return counts;
  };

  const api = {
    postMessage: vi.fn(async (_channelId: string, _text: string) => ({
      ok: true as const,
      ts: '1700000500.000100',
    })),
    addReaction: vi.fn(async (_channelId: string, _ts: string, _emoji: string) => ({
      ok: true as const,
      alreadyReacted: false,
    })),
    getFrequentReactions: vi.fn(async (_opts?: { forceRefresh?: boolean }) => ({
      ok: true as const,
      reactions: [{ emoji: 'eyes', count: 12, source: 'frequent' as const }],
      customEmojis: {},
      fromCache: false,
      hasCustomEmojiImages: false,
      scannedItems: 12,
    })),
    syncUserDirectory: vi.fn(async () => ({ ok: true, count: 1 })),
  };

  const listener = {
    syncNow: vi.fn(async (_hours?: unknown) => ({
      ok: true as const,
      insertedCount: 1,
      skippedRepliedCount: 0,
      autoResolvedCount: 0,
      counts: getCounts(),
    })),
  };

  const listenerState: SlackListenerState = {
    status: 'connected',
    connectedSince: 1700000000000,
    userLabel: 'Lu',
    team: 'Spacefold',
    lastEventAt: 1700000100000,
  };

  const insertTodo: InMemorySlackStub['insertTodo'] = (input) => {
    const item: SlackTodoItem = {
      id: nextId++,
      source: input.source,
      channelId: input.channelId,
      channelName: input.channelName,
      channelType: input.channelType,
      messageTs: input.messageTs,
      threadTs: input.threadTs,
      senderId: input.senderId,
      senderName: input.senderName,
      displayText: input.displayText,
      permalink: input.permalink,
      hasFiles: input.hasFiles,
      status: 'pending',
      snoozedUntil: null,
      replyTs: null,
      replyText: null,
      note: null,
      messageCreatedAt: input.messageCreatedAt,
      updatedAt: input.messageCreatedAt,
    };
    todos.push(item);
    return item;
  };

  const service: MobileCompanionSlackServiceLike = {
    getListenerState: () => listenerState,
    listTodos: (rawFilter) => {
      const parsed = SlackTodoFilterSchema.safeParse(rawFilter);
      if (!parsed.success) return { ok: false, message: 'invalid filter' };
      const items =
        parsed.data === 'all' ? [...todos] : todos.filter((t) => t.status === parsed.data);
      return { ok: true, status: parsed.data, counts: getCounts(), items };
    },
    getTodoById: (rawTodoId) => {
      const id = Number(rawTodoId);
      const todo = todos.find((t) => t.id === id);
      if (!todo) return { ok: false, message: `待办 #${id} 不存在` };
      return { ok: true, todo, counts: getCounts() };
    },
    getTodoContext: async () => ({
      ok: true,
      mode: 'thread',
      messages: [
        {
          ts: '1700000100.000100',
          time: '10:00',
          senderName: 'Alice',
          text: 'Need review',
          isTarget: true,
        },
      ],
    }),
    fetchFilePreviewBytes: async () => ({ ok: false, message: '未找到附件' }),
    updateTodoStatus: (rawInput) => {
      const parsed = SlackStatusUpdateInputSchema.safeParse(rawInput);
      if (!parsed.success) return { ok: false, message: '状态更新参数无效' };
      const todo = todos.find((t) => t.id === parsed.data.todoId);
      if (!todo) return { ok: false, message: '待办不存在' };
      todo.status = parsed.data.status;
      todo.snoozedUntil = parsed.data.status === 'snoozed' ? Date.now() + 3600_000 : null;
      if (parsed.data.note !== undefined) todo.note = parsed.data.note;
      return { ok: true, todo: { ...todo }, counts: getCounts() };
    },
    batchUpdateStatus: (rawInput) => {
      const parsed = SlackBatchStatusUpdateInputSchema.safeParse(rawInput);
      if (!parsed.success) return { ok: false, message: '批量状态更新参数无效' };
      let updatedCount = 0;
      for (const id of parsed.data.todoIds) {
        const todo = todos.find((t) => t.id === id);
        if (todo) {
          todo.status = parsed.data.status;
          updatedCount += 1;
        }
      }
      return { ok: true, updatedCount, counts: getCounts() };
    },
    listDrafts: () => ({ ok: true, drafts: Array.from(drafts.values()) }),
    saveDraft: (rawInput) => {
      const parsed = SlackSaveDraftInputSchema.safeParse(rawInput);
      if (!parsed.success) return { ok: false, message: '草稿保存参数无效' };
      if (!parsed.data.draftText.trim() && (parsed.data.pickedMentions?.length ?? 0) === 0) {
        drafts.delete(parsed.data.todoId);
      } else {
        drafts.set(parsed.data.todoId, {
          todoId: parsed.data.todoId,
          draftText: parsed.data.draftText,
          pickedMentions: parsed.data.pickedMentions ?? [],
          updatedAt: Date.now(),
        });
      }
      return { ok: true };
    },
    deleteDraft: (rawTodoId) => {
      drafts.delete(Number(rawTodoId));
      return { ok: true };
    },
    syncTodos: async (rawHours) => {
      await listener.syncNow(rawHours);
      return { ok: true, insertedCount: 1, counts: getCounts() };
    },
    replyTodo: async (rawInput) => {
      const parsed = SlackReplyInputSchema.safeParse(rawInput);
      if (!parsed.success) return { ok: false, message: '发送回复参数校验失败' };
      const todo = todos.find((t) => t.id === parsed.data.todoId);
      if (!todo) return { ok: false, message: '待办不存在' };
      await api.postMessage(todo.channelId, parsed.data.text);
      todo.status = 'replied';
      todo.replyText = parsed.data.text;
      drafts.delete(todo.id);
      return { ok: true, todo: { ...todo }, counts: getCounts() };
    },
    reactTodo: async (rawInput) => {
      const parsed = SlackReactionInputSchema.safeParse(rawInput);
      if (!parsed.success) return { ok: false, message: '表情回应参数校验失败' };
      const todo = todos.find((t) => t.id === parsed.data.todoId);
      if (!todo) return { ok: false, message: '待办不存在' };
      await api.addReaction(todo.channelId, parsed.data.targetTs ?? todo.messageTs, parsed.data.emoji);
      if (parsed.data.markDone && !parsed.data.remove) {
        todo.status = 'done';
      }
      return { ok: true, todo: { ...todo }, counts: getCounts() };
    },
    getFrequentReactions: async (rawInput) => {
      const forceRefresh = Boolean((rawInput as { forceRefresh?: boolean } | undefined)?.forceRefresh);
      return api.getFrequentReactions({ forceRefresh });
    },
    listMentionTargets: async (rawInput) => {
      const forceRefresh = Boolean((rawInput as { forceRefresh?: boolean } | undefined)?.forceRefresh);
      if (forceRefresh) {
        await api.syncUserDirectory();
      }
      return { ok: true, candidates: [], userCount: 1, groupCount: 0, refreshed: forceRefresh };
    },
    assistReply: async (rawInput) => {
      const parsed = SlackReplyAssistInputSchema.extend({
        model: z.string().optional(),
        effort: z.enum(['low', 'medium', 'high', 'xhigh']).optional(),
      }).safeParse(rawInput);
      if (!parsed.success) return { ok: false, message: '辅助请求参数无效' };
      const base = options?.getAgyConfig?.() ?? { model: 'gemini-4-hydrogen', effort: 'low' as const };
      const model = stripAgyEffortSuffix(parsed.data.model ?? base.model);
      const effort = clampAgyEffortForModel(model, parsed.data.effort ?? base.effort);
      if (options?.assistMock) {
        return options.assistMock({ ...parsed.data, model, effort });
      }
      return { ok: true, text: `suggested(${model}/${effort})`, model, durationMs: 100 };
    },
    cancelAssist: () => {
      options?.cancelAssistMock?.();
      return { ok: true };
    },
  };

  return { service, getCounts, insertTodo, api, listener };
}

describe('isTailnetIpv4 & isLoopbackIp', () => {
  it('accurately validates RFC 6598 Tailnet CGNAT 100.64.0.0/10 and ::ffff: mapped forms', () => {
    expect(isTailnetIpv4('100.64.0.0')).toBe(true);
    expect(isTailnetIpv4('100.64.0.1')).toBe(true);
    expect(isTailnetIpv4('100.100.100.100')).toBe(true);
    expect(isTailnetIpv4('100.127.255.255')).toBe(true);
    expect(isTailnetIpv4('::ffff:100.64.1.2')).toBe(true);
    expect(isTailnetIpv4('::FFFF:100.127.0.1')).toBe(true);

    // Out of range / non-tailnet / malformed
    expect(isTailnetIpv4('100.63.255.255')).toBe(false);
    expect(isTailnetIpv4('100.128.0.0')).toBe(false);
    expect(isTailnetIpv4('127.0.0.1')).toBe(false);
    expect(isTailnetIpv4('0.0.0.0')).toBe(false);
    expect(isTailnetIpv4('192.168.1.10')).toBe(false);
    expect(isTailnetIpv4('10.0.0.5')).toBe(false);
    expect(isTailnetIpv4('::1')).toBe(false);
    expect(isTailnetIpv4('::ffff:192.168.1.10')).toBe(false);
    expect(isTailnetIpv4('::ffff:127.0.0.1')).toBe(false);
    expect(isTailnetIpv4('100.064.0.1')).toBe(false);
    expect(isTailnetIpv4(' 100.64.0.1')).toBe(false);
    expect(isTailnetIpv4('100.64.0.1:19488')).toBe(false);
    expect(isTailnetIpv4('100.64.0.1/10')).toBe(false);
    expect(isTailnetIpv4('')).toBe(false);

    expect(isLoopbackIp('127.0.0.1')).toBe(true);
    expect(isLoopbackIp('::1')).toBe(true);
    expect(isLoopbackIp('::ffff:127.0.0.1')).toBe(true);
    expect(isLoopbackIp('100.64.0.1')).toBe(false);
  });
});

describe('MobileCompanionServer (real loopback HTTP + SSE integration)', () => {
  const tempDirs: string[] = [];
  const servers: MobileCompanionServer[] = [];
  const sseConns: SseConnection[] = [];

  async function makeTempDir(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'spacefold-mobile-companion-'));
    tempDirs.push(dir);
    return dir;
  }

  function createHarness(
    dir: string,
    overrides: Partial<MobileCompanionServerOptions> = {},
  ) {
    let agyConfig: { model: string; effort: AgyEffortLevel } = {
      model: 'gemini-4-hydrogen',
      effort: 'low',
    };
    const syncHours: SlackSyncHours = 24;

    const assistMock = vi.fn(async (req: { model?: string; effort?: string }) => ({
      ok: true as const,
      text: `suggested(${req.model}/${req.effort})`,
      model: req.model ?? agyConfig.model,
      durationMs: 120,
    }));
    const cancelAssistMock = vi.fn(() => true);

    const stub = createInMemorySlackStub({
      getAgyConfig: () => agyConfig,
      assistMock,
      cancelAssistMock,
    });
    const todo = stub.insertTodo({
      source: 'mention',
      channelId: 'C100',
      channelName: '#eng',
      channelType: 'channel',
      messageTs: '1700000100.000100',
      threadTs: null,
      senderId: 'U_ALICE',
      senderName: 'Alice',
      displayText: '<@U_ME|Lu> please check',
      permalink: 'https://example.slack.com/archives/C100/p1700000100000100',
      hasFiles: false,
      messageCreatedAt: 1700000100000,
    });

    const server = new MobileCompanionServer({
      userDataPath: dir,
      port: 0,
      enabled: false,
      macName: 'Studio-Mac',
      resolveBindHost: async () => '127.0.0.1',
      slackInboxService: stub.service,
      getAgyConfig: () => agyConfig,
      updateAgyConfig: async (input) => {
        agyConfig = { model: input.model, effort: input.effort };
        return agyConfig;
      },
      getSyncHours: () => syncHours,
      getCounts: () => stub.getCounts(),
      allowLoopbackForTest: true,
      sseHeartbeatMs: 5000,
      ...overrides,
    });
    servers.push(server);

    return {
      server,
      todoId: todo.id,
      api: stub.api,
      listener: stub.listener,
      assistMock,
      cancelAssistMock,
    };
  }

  afterEach(async () => {
    while (sseConns.length > 0) {
      sseConns.pop()?.close();
    }
    while (servers.length > 0) {
      await servers.pop()?.dispose();
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await rm(dir, { recursive: true, force: true });
      }
    }
  });

  it('fails closed and refuses to listen when Tailnet 100.x bind host is missing or non-Tailnet', async () => {
    const dir = await makeTempDir();
    let candidateHost: string | null = null;
    const { server } = createHarness(dir, {
      allowLoopbackForTest: false,
      resolveBindHost: async () => candidateHost,
    });

    for (const badHost of [null, '', '0.0.0.0', '192.168.1.25', '127.0.0.1', '100.128.0.1']) {
      candidateHost = badHost;
      const status = await server.setEnabled(true);
      expect(status.running).toBe(false);
      expect(status.bindHost).toBeNull();
      expect(status.error).toContain('未检测到 Tailnet 100.x 网卡地址，请先连接 Tailscale');
    }

    const pairAttempt = await server.createPairingSession();
    expect(pairAttempt.ok).toBe(false);
    if (!pairAttempt.ok) {
      expect(pairAttempt.message).toContain('未检测到 Tailnet 100.x 网卡地址');
    }
  });

  it('rejects untrusted source IPs with 403 and allows Tailnet ::ffff:100.x clients', async () => {
    const dir = await makeTempDir();
    let simulatedClientIp: string | undefined = '192.168.1.99';
    const { server } = createHarness(dir, {
      resolveClientIp: () => simulatedClientIp,
    });

    const status = await server.setEnabled(true);
    expect(status.running).toBe(true);

    // Non-Tailnet LAN IP -> 403
    const lanRes = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/health',
    });
    expect(lanRes.status).toBe(403);

    // Out-of-range 100.63.x -> 403
    simulatedClientIp = '100.63.255.255';
    const outRangeRes = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/pair',
      body: { code: '123456', deviceName: 'iPhone' },
    });
    expect(outRangeRes.status).toBe(403);

    // Undefined socket remoteAddress -> 403 (fail-closed)
    simulatedClientIp = undefined;
    const unknownIpRes = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/health',
    });
    expect(unknownIpRes.status).toBe(403);

    // Tailnet IPv4-mapped IPv6 -> passes IP guard (reaches auth -> 401)
    simulatedClientIp = '::ffff:100.64.9.10';
    const tailnetRes = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/health',
    });
    expect(tailnetRes.status).toBe(401);
  });

  it('enforces single-use pairing code (including concurrent race), 0o600 SHA-256-only persistence, 5-failure self-destruct, and expiration', async () => {
    const dir = await makeTempDir();
    let currentTime = 1_700_000_000_000;
    const { server } = createHarness(dir, {
      now: () => currentTime,
      pairRateLimitMax: 30,
    });

    const started = await server.setEnabled(true);
    expect(started.running).toBe(true);

    // 1. Create pairing session and verify URI format
    const pairingRes = await server.createPairingSession();
    expect(pairingRes.ok).toBe(true);
    if (!pairingRes.ok) throw new Error('expected pairing ok');
    expect(pairingRes.pairing.code).toMatch(/^\d{6}$/);
    expect(pairingRes.pairing.uri).toBe(
      `spacefold-pair://v1?host=127.0.0.1&port=${started.port}&code=${pairingRes.pairing.code}&name=Studio-Mac`,
    );

    // 2. Concurrent pair race: strictly one succeeds, the other fails immediately
    const [raceA, raceB] = await Promise.all([
      sendHttpRequest({
        port: started.port,
        method: 'POST',
        path: '/api/v1/pair',
        body: { code: pairingRes.pairing.code, deviceName: 'iPhone 16 Pro' },
      }),
      sendHttpRequest({
        port: started.port,
        method: 'POST',
        path: '/api/v1/pair',
        body: { code: pairingRes.pairing.code, deviceName: 'Concurrent Phone' },
      }),
    ]);
    const winner = raceA.status === 200 ? raceA : raceB;
    const loser = raceA.status === 200 ? raceB : raceA;
    expect(winner.status).toBe(200);
    expect(loser.status).toBe(400);
    expect(ErrorBodySchema.parse(loser.body).error).toBe('pairing_expired');

    const pairPayload = PairSuccessBodySchema.parse(winner.body);
    expect(pairPayload.macName).toBe('Studio-Mac');

    // Verify 0o600 permissions & SHA-256 hash only (no plaintext token on disk!)
    const fileStat = await stat(server.devicesPath);
    expect(fileStat.mode & 0o777).toBe(0o600);
    const diskText = await readFile(server.devicesPath, 'utf8');
    expect(diskText).not.toContain(pairPayload.deviceToken);
    const expectedHash = createHash('sha256').update(pairPayload.deviceToken).digest('hex');
    expect(diskText).toContain(expectedHash);

    // 3. Reusing the same code after completion fails immediately
    const reuseRes = await sendHttpRequest({
      port: started.port,
      method: 'POST',
      path: '/api/v1/pair',
      body: { code: pairingRes.pairing.code, deviceName: 'Evil Phone' },
    });
    expect(reuseRes.status).toBe(400);
    expect(ErrorBodySchema.parse(reuseRes.body).error).toBe('pairing_expired');

    // 4. Five wrong codes burn the active pairing session immediately
    const pairing2 = await server.createPairingSession();
    if (!pairing2.ok) throw new Error('expected pairing2 ok');
    const wrongCode = pairing2.pairing.code === '000000' ? '999999' : '000000';
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const wrongRes = await sendHttpRequest({
        port: started.port,
        method: 'POST',
        path: '/api/v1/pair',
        body: { code: wrongCode, deviceName: 'Attacker' },
      });
      expect(wrongRes.status).toBe(400);
      expect(ErrorBodySchema.parse(wrongRes.body).error).toBe('invalid_code');
    }
    const fifthWrong = await sendHttpRequest({
      port: started.port,
      method: 'POST',
      path: '/api/v1/pair',
      body: { code: wrongCode, deviceName: 'Attacker' },
    });
    expect(fifthWrong.status).toBe(400);
    expect(ErrorBodySchema.parse(fifthWrong.body).error).toBe('pairing_burned');
    expect(server.getStatus().activePairing).toBeNull();

    // Even the previously valid code fails after burn
    const afterBurn = await sendHttpRequest({
      port: started.port,
      method: 'POST',
      path: '/api/v1/pair',
      body: { code: pairing2.pairing.code, deviceName: 'Real Phone' },
    });
    expect(afterBurn.status).toBe(400);
    expect(ErrorBodySchema.parse(afterBurn.body).error).toBe('pairing_expired');

    // 5. Expired pairing code fails after 5 minutes
    const pairing3 = await server.createPairingSession();
    if (!pairing3.ok) throw new Error('expected pairing3 ok');
    currentTime += 5 * 60 * 1000 + 1;
    const expiredRes = await sendHttpRequest({
      port: started.port,
      method: 'POST',
      path: '/api/v1/pair',
      body: { code: pairing3.pairing.code, deviceName: 'Late Phone' },
    });
    expect(expiredRes.status).toBe(400);
    expect(ErrorBodySchema.parse(expiredRes.body).error).toBe('pairing_expired');
  });

  it('enforces per-IP rate limiting on POST /api/v1/pair', async () => {
    const dir = await makeTempDir();
    const { server } = createHarness(dir, {
      pairRateLimitMax: 2,
      pairRateLimitWindowMs: 60_000,
    });
    const status = await server.setEnabled(true);
    await server.createPairingSession();

    const r1 = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/pair',
      body: { code: '111111', deviceName: 'A' },
    });
    const r2 = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/pair',
      body: { code: '111111', deviceName: 'A' },
    });
    const r3 = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/pair',
      body: { code: '111111', deviceName: 'A' },
    });

    expect(r1.status).toBe(400);
    expect(r2.status).toBe(400);
    expect(r3.status).toBe(429);
    expect(ErrorBodySchema.parse(r3.body).error).toBe('rate_limited');
  });

  it('serves authenticated Slack REST endpoints, enforces confirmed: true on reply/react, updates AGY config, and rejects oversized bodies', async () => {
    const dir = await makeTempDir();
    const { server, todoId, api, listener, assistMock, cancelAssistMock } = createHarness(dir);
    const status = await server.setEnabled(true);

    // Unauthenticated health check -> 401
    const unauth = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/health',
    });
    expect(unauth.status).toBe(401);
    expect(ErrorBodySchema.parse(unauth.body).error).toBe('unauthorized');

    // Pair device
    const pairing = await server.createPairingSession();
    if (!pairing.ok) throw new Error('expected pairing');
    const pairRes = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/pair',
      body: { code: pairing.pairing.code, deviceName: 'Pixel 9' },
    });
    const { deviceToken: token } = PairSuccessBodySchema.parse(pairRes.body);

    // 1. GET /api/v1/health
    const health = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/health',
      token,
    });
    expect(health.status).toBe(200);
    expect(HealthBodySchema.parse(health.body)).toEqual({
      ok: true,
      macName: 'Studio-Mac',
      listenerState: expect.objectContaining({ status: 'connected', userLabel: 'Lu' }),
      agyConfig: { model: 'gemini-4-hydrogen', effort: 'low' },
      syncHours: 24,
      counts: { pending: 1, snoozed: 0, replied: 0, done: 0, ignored: 0, total: 1 },
    });

    // 2. GET /api/v1/slack/todos?status=pending
    const todosRes = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/slack/todos?status=pending',
      token,
    });
    expect(todosRes.status).toBe(200);
    const parsedTodos = SlackListResultSchema.parse(todosRes.body);
    expect(parsedTodos.ok).toBe(true);
    if (parsedTodos.ok) {
      expect(parsedTodos.items).toHaveLength(1);
    }

    // 3. GET /api/v1/slack/todos/:id/context
    const ctxRes = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: `/api/v1/slack/todos/${todoId}/context`,
      token,
    });
    expect(ctxRes.status).toBe(200);
    const parsedCtx = SlackContextResultSchema.parse(ctxRes.body);
    expect(parsedCtx.ok).toBe(true);
    if (parsedCtx.ok) {
      expect(parsedCtx.mode).toBe('thread');
    }

    // 4. POST /api/v1/slack/todos/:id/status
    const statusUpdate = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: `/api/v1/slack/todos/${todoId}/status`,
      token,
      body: { status: 'snoozed', until: '1h' },
    });
    expect(statusUpdate.status).toBe(200);
    const parsedUpdate = SlackActionResultSchema.parse(statusUpdate.body);
    expect(parsedUpdate.ok).toBe(true);
    if (parsedUpdate.ok) {
      expect(parsedUpdate.todo?.status).toBe('snoozed');
    }

    // Restore back to pending for reply/react tests
    await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: `/api/v1/slack/todos/${todoId}/status`,
      token,
      body: { status: 'pending' },
    });

    // 5. POST /api/v1/slack/sync
    const syncRes = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/slack/sync',
      token,
      body: { hours: 72 },
    });
    expect(syncRes.status).toBe(200);
    expect(listener.syncNow).toHaveBeenCalledWith(72);

    // 6. POST /api/v1/slack/todos/:id/reply — MUST reject without confirmed: true
    const unconfirmedReply = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: `/api/v1/slack/todos/${todoId}/reply`,
      token,
      body: { text: 'oops no confirm', sendToMainChannel: false },
    });
    expect(unconfirmedReply.status).toBe(400);
    expect(api.postMessage).not.toHaveBeenCalled();

    const falseConfirmReply = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: `/api/v1/slack/todos/${todoId}/reply`,
      token,
      body: { text: 'false confirm', sendToMainChannel: false, confirmed: false },
    });
    expect(falseConfirmReply.status).toBe(400);
    expect(api.postMessage).not.toHaveBeenCalled();

    // Confirmed reply succeeds via SlackInboxService
    const confirmedReply = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: `/api/v1/slack/todos/${todoId}/reply`,
      token,
      body: { text: 'On it right now', sendToMainChannel: false, confirmed: true },
    });
    expect(confirmedReply.status).toBe(200);
    expect(SlackActionResultSchema.parse(confirmedReply.body).ok).toBe(true);
    expect(api.postMessage).toHaveBeenCalledTimes(1);

    // 7. POST /api/v1/slack/todos/:id/react — MUST reject without confirmed: true
    const unconfirmedReact = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: `/api/v1/slack/todos/${todoId}/react`,
      token,
      body: { emoji: 'eyes', markDone: true },
    });
    expect(unconfirmedReact.status).toBe(400);
    expect(api.addReaction).not.toHaveBeenCalled();

    const confirmedReact = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: `/api/v1/slack/todos/${todoId}/react`,
      token,
      body: { emoji: 'eyes', markDone: true, confirmed: true },
    });
    expect(confirmedReact.status).toBe(200);
    const parsedReact = SlackActionResultSchema.parse(confirmedReact.body);
    expect(parsedReact.ok).toBe(true);
    if (parsedReact.ok) {
      expect(parsedReact.todo?.status).toBe('done');
    }
    expect(api.addReaction).toHaveBeenCalledTimes(1);

    // 8. Frequent reactions & mentions
    const reactionsRes = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/slack/reactions/frequent?forceRefresh=1',
      token,
    });
    expect(reactionsRes.status).toBe(200);
    expect(api.getFrequentReactions).toHaveBeenCalledWith({ forceRefresh: true });

    const mentionsRes = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/slack/mentions?forceRefresh=1',
      token,
    });
    expect(mentionsRes.status).toBe(200);
    expect(api.syncUserDirectory).toHaveBeenCalledTimes(1);

    // 9. AGY assist + cancel + config update
    const assistRes = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/slack/assist',
      token,
      body: {
        todoId,
        action: 'translate_en',
        draftText: '收到，马上看',
        model: 'claude-sonnet-5-5',
        effort: 'xhigh',
      },
    });
    expect(assistRes.status).toBe(200);
    const parsedAssist = SlackReplyAssistResultSchema.parse(assistRes.body);
    expect(parsedAssist.ok).toBe(true);
    if (parsedAssist.ok) {
      expect(parsedAssist.text).toBe('suggested(claude-sonnet-5-5/high)');
    }
    expect(assistMock).toHaveBeenCalledTimes(1);

    const cancelRes = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/slack/assist/cancel',
      token,
    });
    expect(cancelRes.status).toBe(200);
    expect(cancelAssistMock).toHaveBeenCalledTimes(1);

    const agyConfigRes = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/slack/agy-config',
      token,
      body: { model: 'gemini-4-neon', effort: 'high' },
    });
    expect(agyConfigRes.status).toBe(200);
    expect(agyConfigRes.body).toEqual({ ok: true, model: 'gemini-4-neon', effort: 'high' });

    const healthAfterConfig = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/health',
      token,
    });
    expect(HealthBodySchema.parse(healthAfterConfig.body).agyConfig).toEqual({
      model: 'gemini-4-neon',
      effort: 'high',
    });

    // 10. Oversized body (> 256 KB) -> 413
    const hugeBody = JSON.stringify({ text: 'a'.repeat(270 * 1024), confirmed: true });
    const tooLarge = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: `/api/v1/slack/todos/${todoId}/reply`,
      token,
      rawBody: hugeBody,
    });
    expect(tooLarge.status).toBe(413);
  });

  it('streams SSE slack events + heartbeats, enforces max 16 SSE clients, disconnects immediately on revoke, and persists devices across restart', async () => {
    const dir = await makeTempDir();
    const { server } = createHarness(dir, {
      sseHeartbeatMs: 60,
    });
    const status = await server.setEnabled(true);

    // Pair two devices
    const p1 = await server.createPairingSession();
    if (!p1.ok) throw new Error('p1 failed');
    const dev1 = PairSuccessBodySchema.parse(
      (
        await sendHttpRequest({
          port: status.port,
          method: 'POST',
          path: '/api/v1/pair',
          body: { code: p1.pairing.code, deviceName: 'Phone A' },
        })
      ).body,
    );

    const p2 = await server.createPairingSession();
    if (!p2.ok) throw new Error('p2 failed');
    const dev2 = PairSuccessBodySchema.parse(
      (
        await sendHttpRequest({
          port: status.port,
          method: 'POST',
          path: '/api/v1/pair',
          body: { code: p2.pairing.code, deviceName: 'Phone B' },
        })
      ).body,
    );

    // Connect both devices to SSE
    const sse1 = await openSseConnection(status.port, dev1.deviceToken);
    sseConns.push(sse1);
    const sse2 = await openSseConnection(status.port, dev2.deviceToken);
    sseConns.push(sse2);

    expect(sse1.statusCode).toBe(200);
    expect(sse2.statusCode).toBe(200);
    await sse1.waitForText(': connected');
    await sse1.waitForText(': ping');
    expect(server.getStatus().connectedClients).toBe(2);

    // Broadcast a SlackPushEvent -> both clients receive formatted SSE frame
    const pushEvent: SlackPushEvent = {
      type: 'todos_updated',
      counts: { pending: 3, snoozed: 1, replied: 2, done: 4, ignored: 0, total: 10 },
    };
    server.broadcastSlackEvent(pushEvent);
    const expectedFrame = `event: slack\ndata: ${JSON.stringify(pushEvent)}\n\n`;
    await sse1.waitForText(expectedFrame);
    await sse2.waitForText(expectedFrame);

    // Revoking dev1 immediately closes sse1 & rejects future requests with 401, while dev2 stays alive
    const afterRevoke1 = await server.revokeDevice(dev1.deviceId);
    expect(afterRevoke1.pairedDevices.map((d) => d.id)).toEqual([dev2.deviceId]);
    await sse1.waitForClose();
    expect(server.getStatus().connectedClients).toBe(1);

    const revokedHealth = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/health',
      token: dev1.deviceToken,
    });
    expect(revokedHealth.status).toBe(401);

    const dev2Health = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/health',
      token: dev2.deviceToken,
    });
    expect(dev2Health.status).toBe(200);

    // Verify per-(deviceId, channel) stale eviction: opening 3rd SSE on same (dev2, slack) evicts oldest sse2 cleanly (keeps 2 slots, no 503!)
    const extraSse: SseConnection[] = [];
    const dev2Conn2 = await openSseConnection(status.port, dev2.deviceToken);
    extraSse.push(dev2Conn2);
    sseConns.push(dev2Conn2);
    await dev2Conn2.waitForText(': connected');
    expect(server.getStatus().connectedClients).toBe(2);

    const dev2Conn3 = await openSseConnection(status.port, dev2.deviceToken);
    extraSse.push(dev2Conn3);
    sseConns.push(dev2Conn3);
    await dev2Conn3.waitForText(': connected');
    await sse2.waitForClose();
    expect(server.getStatus().connectedClients).toBe(2);

    // Also open 2 bridge SSE connections for dev2 (different channel -> does NOT evict slack connections)
    for (let i = 0; i < 2; i += 1) {
      const bridgeConn = await openSseConnection(status.port, dev2.deviceToken, '/api/v1/bridge/events');
      extraSse.push(bridgeConn);
      sseConns.push(bridgeConn);
      await bridgeConn.waitForText(': connected');
    }
    expect(server.getStatus().connectedClients).toBe(4);

    // Pair 3 additional devices, each opening 2 slack + 2 bridge SSE (3 * 4 = 12 -> total 16), then a 5th device's 17th gets 503
    const tempDeviceIds: string[] = [];
    for (let d = 0; d < 3; d += 1) {
      const p = await server.createPairingSession();
      if (!p.ok) throw new Error(`pair ${d} failed`);
      const dev = PairSuccessBodySchema.parse(
        (
          await sendHttpRequest({
            port: status.port,
            method: 'POST',
            path: '/api/v1/pair',
            body: { code: p.pairing.code, deviceName: `Phone Temp ${d}` },
          })
        ).body,
      );
      tempDeviceIds.push(dev.deviceId);
      for (const path of ['/api/v1/slack/events', '/api/v1/slack/events', '/api/v1/bridge/events', '/api/v1/bridge/events']) {
        const conn = await openSseConnection(status.port, dev.deviceToken, path);
        extraSse.push(conn);
        sseConns.push(conn);
        await conn.waitForText(': connected');
      }
    }
    expect(server.getStatus().connectedClients).toBe(16);

    const pOverflow = await server.createPairingSession();
    if (!pOverflow.ok) throw new Error('pair overflow failed');
    const devOverflow = PairSuccessBodySchema.parse(
      (
        await sendHttpRequest({
          port: status.port,
          method: 'POST',
          path: '/api/v1/pair',
          body: { code: pOverflow.pairing.code, deviceName: 'Phone Overflow' },
        })
      ).body,
    );
    tempDeviceIds.push(devOverflow.deviceId);

    const seventeenth = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/slack/events',
      token: devOverflow.deviceToken,
    });
    expect(seventeenth.status).toBe(503);
    expect(ErrorBodySchema.parse(seventeenth.body).error).toBe('too_many_clients');

    for (const id of tempDeviceIds) {
      await server.revokeDevice(id);
    }

    // Stop server & create a brand new instance on same userDataPath -> dev2 persists, dev1 stays gone
    await server.dispose();
    await Promise.all(extraSse.map((c) => c.waitForClose()));

    const { server: restarted } = createHarness(dir);
    const restartedStatus = await restarted.setEnabled(true);
    expect(restartedStatus.pairedDevices.map((d) => d.id)).toEqual([dev2.deviceId]);

    const persistedCheck = await sendHttpRequest({
      port: restartedStatus.port,
      method: 'GET',
      path: '/api/v1/health',
      token: dev2.deviceToken,
    });
    expect(persistedCheck.status).toBe(200);

    // Revoke all clears remaining devices and disconnects any open SSE
    const sse2Again = await openSseConnection(restartedStatus.port, dev2.deviceToken);
    sseConns.push(sse2Again);
    await sse2Again.waitForText(': connected');

    const afterRevokeAll = await restarted.revokeAllDevices();
    expect(afterRevokeAll.pairedDevices).toHaveLength(0);
    await sse2Again.waitForClose();
    expect(restarted.getStatus().connectedClients).toBe(0);

    const afterAllCheck = await sendHttpRequest({
      port: restartedStatus.port,
      method: 'GET',
      path: '/api/v1/health',
      token: dev2.deviceToken,
    });
    expect(afterAllCheck.status).toBe(401);
  });

  it('self-heals via reconcile() and background retry timer when bind host becomes ready later, and clears timer on disable/dispose', async () => {
    const dir = await makeTempDir();
    let currentHost: string | null = null;
    const resolveBindHost = vi.fn(async () => currentHost);

    // 1. Explicit reconcile() self-healing (disable periodic timer for deterministic reconcile check)
    const { server } = createHarness(dir, {
      enabled: true,
      resolveBindHost,
      retryIntervalMs: 0,
    });

    const initial = await server.start();
    expect(initial.enabled).toBe(true);
    expect(initial.running).toBe(false);
    expect(initial.error).toContain('未检测到 Tailnet 100.x 网卡地址');

    // Host becomes available later (e.g., Tailscale finishes connecting)
    currentHost = '127.0.0.1';
    const healed = await server.reconcile();
    expect(healed.enabled).toBe(true);
    expect(healed.running).toBe(true);
    expect(healed.bindHost).toBe('127.0.0.1');
    expect(healed.error).toBeNull();

    // Verify HTTP endpoint is actually serving after reconcile()
    const unauthProbe = await sendHttpRequest({
      port: healed.port,
      method: 'GET',
      path: '/api/v1/health',
    });
    expect(unauthProbe.status).toBe(401);

    // Disabled server does NOT start on reconcile()
    await server.setEnabled(false);
    const callsBeforeDisabledReconcile = resolveBindHost.mock.calls.length;
    const disabledStatus = await server.reconcile();
    expect(disabledStatus.enabled).toBe(false);
    expect(disabledStatus.running).toBe(false);
    expect(resolveBindHost.mock.calls.length).toBe(callsBeforeDisabledReconcile);

    // 2. Background periodic retry timer self-heals automatically without manual reconcile()
    let delayedHost: string | null = null;
    const delayedResolver = vi.fn(async () => delayedHost);
    const { server: autoServer } = createHarness(dir, {
      enabled: false,
      resolveBindHost: delayedResolver,
      retryIntervalMs: 25,
    });

    const failedStart = await autoServer.setEnabled(true);
    expect(failedStart.running).toBe(false);
    expect(failedStart.error).toContain('未检测到 Tailnet 100.x 网卡地址');

    // Make host available and wait for background retry timer to heal
    delayedHost = '127.0.0.1';
    const deadline = Date.now() + 2000;
    while (!autoServer.getStatus().running && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const autoHealed = autoServer.getStatus();
    expect(autoHealed.running).toBe(true);
    expect(autoHealed.bindHost).toBe('127.0.0.1');
    expect(autoHealed.error).toBeNull();

    // Once running, retry timer is cleared and stops polling
    const callsAfterHeal = delayedResolver.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(delayedResolver.mock.calls.length).toBe(callsAfterHeal);

    // Turning off while failing also clears retry timer cleanly
    delayedHost = null;
    await autoServer.reconcile();
    expect(autoServer.getStatus().running).toBe(false);
    await autoServer.setEnabled(false);
    const callsAfterDisable = delayedResolver.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 90));
    expect(delayedResolver.mock.calls.length).toBe(callsAfterDisable);
  });

  it('resolves macOS localized ComputerName asynchronously and falls back cleanly on error or non-darwin', async () => {
    const runScutilOk = vi.fn(async () => '  Spacefold 工作站 Mac  \n');
    expect(
      await resolveMacComputerName({
        platform: 'darwin',
        runScutil: runScutilOk,
        fallback: () => 'fallback-host',
      }),
    ).toBe('Spacefold 工作站 Mac');
    expect(runScutilOk).toHaveBeenCalledTimes(1);

    const runScutilFail = vi.fn(async () => {
      throw new Error('scutil failed');
    });
    expect(
      await resolveMacComputerName({
        platform: 'darwin',
        runScutil: runScutilFail,
        fallback: () => 'fallback-host',
      }),
    ).toBe('fallback-host');

    const runScutilEmpty = vi.fn(async () => '   \n');
    expect(
      await resolveMacComputerName({
        platform: 'darwin',
        runScutil: runScutilEmpty,
        fallback: () => 'fallback-host',
      }),
    ).toBe('fallback-host');

    const runScutilSkipped = vi.fn(async () => 'Should Not Run');
    expect(
      await resolveMacComputerName({
        platform: 'linux',
        runScutil: runScutilSkipped,
        fallback: () => 'linux-host',
      }),
    ).toBe('linux-host');
    expect(runScutilSkipped).not.toHaveBeenCalled();

    // Server resolves macName asynchronously without blocking startup and uses it in pairing URI
    const dir = await makeTempDir();
    const { server } = createHarness(dir, {
      macName: undefined,
      resolveMacName: async () => '我的 MacBook Pro',
    });
    const started = await server.setEnabled(true);
    expect(started.running).toBe(true);

    const pairing = await server.createPairingSession();
    expect(pairing.ok).toBe(true);
    if (pairing.ok) {
      expect(pairing.pairing.macName).toBe('我的 MacBook Pro');
      expect(pairing.pairing.uri).toContain(encodeURIComponent('我的 MacBook Pro'));
    }
    expect(server.getStatus().macName).toBe('我的 MacBook Pro');
  });

  it('serves file previews, batch status, drafts CRUD, react remove, summarize assist, preferences, and new SSE events', async () => {
    const dir = await makeTempDir();
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]);
    const draftsMap = new Map<
      number,
      {
        todoId: number;
        draftText: string;
        pickedMentions: Array<{ displayName: string; token: string }>;
        updatedAt: number;
      }
    >();

    let slackPrefs: MobileCompanionSlackPreferences = {
      slackAgyStylePrompt: '默认简洁',
      slackMutedChannelIds: ['C_NOISE'],
      slackMutedChannelNames: { C_NOISE: '#noise' },
      slackMutedBotIds: [],
      slackAllowedBotIds: [],
      slackNotifyDmOnly: false,
      slackDndStart: '',
      slackDndEnd: '',
    };

    const mockSlackService: MobileCompanionSlackServiceLike = {
      getListenerState: vi.fn(() => ({
        status: 'connected' as const,
        connectedSince: 1700000000000,
        userLabel: 'Lu',
        team: 'Spacefold',
        lastEventAt: 1700000100000,
      })),
      listTodos: vi.fn(() => ({
        ok: true as const,
        counts: { pending: 1, snoozed: 0, replied: 0, done: 0, ignored: 0, total: 1 },
        status: 'pending' as const,
        items: [],
      })),
      getTodoContext: vi.fn(async () => ({
        ok: true as const,
        mode: 'thread' as const,
        messages: [],
      })),
      fetchFilePreviewBytes: vi.fn(async (rawInput: unknown) => {
        const input = rawInput as { todoId: number; fileId: string };
        if (input.fileId === 'F_PNG') {
          return {
            ok: true as const,
            bytes: pngBytes,
            mimetype: 'image/png',
            name: 'shot.png',
            size: pngBytes.length,
          };
        }
        if (input.fileId === 'F_MISSING') {
          return { ok: false as const, message: '附件不存在' };
        }
        return { ok: false as const, message: '文件体积超过 4 MB 上限' };
      }),
      updateTodoStatus: vi.fn(() => ({ ok: true as const })),
      batchUpdateStatus: vi.fn((rawInput: unknown) => {
        const input = rawInput as { todoIds: number[] };
        return {
          ok: true as const,
          updatedCount: input.todoIds.length,
          counts: { pending: 0, snoozed: 0, replied: 0, done: input.todoIds.length, ignored: 0, total: input.todoIds.length },
        };
      }),
      listDrafts: vi.fn(() => ({
        ok: true as const,
        drafts: Array.from(draftsMap.values()),
      })),
      saveDraft: vi.fn((rawInput: unknown) => {
        const input = rawInput as {
          todoId: number;
          draftText: string;
          pickedMentions: Array<{ displayName: string; token: string }>;
        };
        draftsMap.set(input.todoId, {
          todoId: input.todoId,
          draftText: input.draftText,
          pickedMentions: input.pickedMentions,
          updatedAt: 1700000200000,
        });
        return { ok: true as const };
      }),
      deleteDraft: vi.fn((rawTodoId: unknown) => {
        draftsMap.delete(Number(rawTodoId));
        return { ok: true as const };
      }),
      syncTodos: vi.fn(async () => ({ ok: true as const })),
      replyTodo: vi.fn(async () => ({ ok: true as const })),
      reactTodo: vi.fn(async () => ({ ok: true as const })),
      getFrequentReactions: vi.fn(async () => ({
        ok: true as const,
        reactions: [],
        customEmojis: {},
        fromCache: true,
        hasCustomEmojiImages: false,
        scannedItems: 0,
      })),
      listMentionTargets: vi.fn(async () => ({
        ok: true as const,
        candidates: [],
        userCount: 0,
        groupCount: 0,
        refreshed: false,
      })),
      assistReply: vi.fn(async () => ({
        ok: true as const,
        text: '• 争论点：方案 A vs B\n• 现状：待拍板\n• 需拍板项：确认上线窗口',
        model: 'gemini-4-hydrogen',
        durationMs: 210,
      })),
      cancelAssist: vi.fn(() => ({ ok: true as const })),
    };

    const server = new MobileCompanionServer({
      userDataPath: dir,
      port: 0,
      enabled: false,
      macName: 'Studio-Mac',
      resolveBindHost: async () => '127.0.0.1',
      slackInboxService: mockSlackService,
      getAgyConfig: () => ({ model: 'gemini-4-hydrogen', effort: 'low' }),
      updateAgyConfig: async (input) => ({ model: input.model, effort: input.effort }),
      getSlackPrefs: () => slackPrefs,
      updateSlackPrefs: async (patch) => {
        slackPrefs = {
          ...slackPrefs,
          ...patch,
        };
        return slackPrefs;
      },
      getSyncHours: () => 24,
      getCounts: () => ({ pending: 1, snoozed: 0, replied: 0, done: 0, ignored: 0, total: 1 }),
      allowLoopbackForTest: true,
      sseHeartbeatMs: 5000,
    });
    servers.push(server);

    const status = await server.setEnabled(true);
    expect(status.running).toBe(true);

    // Unauthenticated requests to new routes must fail with 401
    expect(
      (
        await sendHttpRequest({
          port: status.port,
          method: 'GET',
          path: '/api/v1/slack/files/preview?todoId=1&fileId=F_PNG',
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await sendHttpRequest({
          port: status.port,
          method: 'POST',
          path: '/api/v1/slack/todos/batch-status',
          body: { todoIds: [1], status: 'done' },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await sendHttpRequest({
          port: status.port,
          method: 'GET',
          path: '/api/v1/slack/drafts',
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await sendHttpRequest({
          port: status.port,
          method: 'GET',
          path: '/api/v1/slack/preferences',
        })
      ).status,
    ).toBe(401);

    // Pair device
    const pairing = await server.createPairingSession();
    if (!pairing.ok) throw new Error('expected pairing');
    const pairRes = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/pair',
      body: { code: pairing.pairing.code, deviceName: 'Android Pixel' },
    });
    const { deviceToken: token } = PairSuccessBodySchema.parse(pairRes.body);

    // 1. GET /api/v1/slack/files/preview
    const badPreview = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/slack/files/preview?todoId=0&fileId=F_PNG',
      token,
    });
    expect(badPreview.status).toBe(400);

    const okPreview = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/slack/files/preview?todoId=9&fileId=F_PNG',
      token,
    });
    expect(okPreview.status).toBe(200);
    expect(okPreview.headers['content-type']).toBe('image/png');
    expect(okPreview.headers['x-content-type-options']).toBe('nosniff');
    expect(okPreview.headers['cache-control']).toBe('private, max-age=300');
    expect(okPreview.rawBuffer.equals(pngBytes)).toBe(true);
    expect(mockSlackService.fetchFilePreviewBytes).toHaveBeenCalledWith({
      todoId: 9,
      fileId: 'F_PNG',
    });

    const missingPreview = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/slack/files/preview?todoId=9&fileId=F_MISSING',
      token,
    });
    expect(missingPreview.status).toBe(404);
    expect(ErrorBodySchema.parse(missingPreview.body).error).toBe('file_preview_failed');

    const hugePreview = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/slack/files/preview?todoId=9&fileId=F_HUGE',
      token,
    });
    expect(hugePreview.status).toBe(413);

    // 2. POST /api/v1/slack/todos/batch-status
    const badBatch = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/slack/todos/batch-status',
      token,
      body: { todoIds: [], status: 'done' },
    });
    expect(badBatch.status).toBe(400);

    const okBatch = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/slack/todos/batch-status',
      token,
      body: { todoIds: [1, 2, 3], status: 'ignored', note: 'batch clear' },
    });
    expect(okBatch.status).toBe(200);
    expect(mockSlackService.batchUpdateStatus).toHaveBeenCalledWith({
      todoIds: [1, 2, 3],
      status: 'ignored',
      until: undefined,
      note: 'batch clear',
    });

    // 3. POST /api/v1/slack/todos/:id/react with remove: true & targetTs + confirmed: true guard
    const unconfirmedRemove = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/slack/todos/9/react',
      token,
      body: { emoji: 'eyes', remove: true, markDone: false },
    });
    expect(unconfirmedRemove.status).toBe(400);
    expect(mockSlackService.reactTodo).not.toHaveBeenCalled();

    const confirmedRemove = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/slack/todos/9/react',
      token,
      body: {
        emoji: 'eyes',
        markDone: false,
        remove: true,
        targetTs: '1700000100.000200',
        confirmed: true,
      },
    });
    expect(confirmedRemove.status).toBe(200);
    expect(mockSlackService.reactTodo).toHaveBeenCalledWith({
      todoId: 9,
      emoji: 'eyes',
      markDone: false,
      remove: true,
      targetTs: '1700000100.000200',
      confirmed: true,
    });

    // 4. Drafts CRUD (PUT / GET / DELETE)
    const badDraftId = await sendHttpRequest({
      port: status.port,
      method: 'PUT',
      path: '/api/v1/slack/drafts/not-a-num',
      token,
      body: { draftText: 'hi', pickedMentions: [] },
    });
    expect(badDraftId.status).toBe(400);

    const putDraft = await sendHttpRequest({
      port: status.port,
      method: 'PUT',
      path: '/api/v1/slack/drafts/9',
      token,
      body: {
        draftText: '收到 @Alice',
        pickedMentions: [{ displayName: 'Alice', token: '<@U_ALICE>' }],
      },
    });
    expect(putDraft.status).toBe(200);

    const listDrafts = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/slack/drafts',
      token,
    });
    expect(listDrafts.status).toBe(200);
    expect(listDrafts.body).toEqual({
      ok: true,
      drafts: [
        {
          todoId: 9,
          draftText: '收到 @Alice',
          pickedMentions: [{ displayName: 'Alice', token: '<@U_ALICE>' }],
          updatedAt: 1700000200000,
        },
      ],
    });

    const delDraft = await sendHttpRequest({
      port: status.port,
      method: 'DELETE',
      path: '/api/v1/slack/drafts/9',
      token,
    });
    expect(delDraft.status).toBe(200);
    expect(mockSlackService.deleteDraft).toHaveBeenCalledWith(9);

    const afterDeleteDrafts = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/slack/drafts',
      token,
    });
    expect(afterDeleteDrafts.body).toEqual({ ok: true, drafts: [] });

    // 5. POST /api/v1/slack/assist with summarize + tone + requestId (including >4000-char, >30-item context, >8000 draftText)
    const longContext = Array.from({ length: 35 }, (_, idx) => ({
      senderName: 'Alice',
      text: idx === 34 ? `Should we ship today? ${'z'.repeat(4500)}` : `ctx-${idx}`,
      isTarget: idx === 34,
    }));
    const summarizeRes = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/slack/assist',
      token,
      body: {
        todoId: 9,
        action: 'summarize',
        tone: 'concise',
        requestId: 'req-summary-1',
        contextMessages: longContext,
      },
    });
    expect(summarizeRes.status).toBe(200);
    expect(mockSlackService.assistReply).toHaveBeenCalledWith(
      expect.objectContaining({
        todoId: 9,
        action: 'summarize',
        draftText: '',
        tone: 'concise',
        requestId: 'req-summary-1',
      }),
      expect.objectContaining({
        signal: expect.any(AbortSignal),
      }),
    );
    const forwardedCtx = (
      vi.mocked(mockSlackService.assistReply).mock.calls.at(-1)?.[0] as
        | { contextMessages?: Array<{ text: string; isTarget: boolean }> }
        | undefined
    )?.contextMessages;
    expect(forwardedCtx).toHaveLength(30);
    expect(forwardedCtx?.[29]?.text.length).toBe(4000);
    expect(forwardedCtx?.[29]?.isTarget).toBe(true);

    // 6. GET & PATCH /api/v1/slack/preferences
    const getPrefs = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/slack/preferences',
      token,
    });
    expect(getPrefs.status).toBe(200);
    expect(getPrefs.body).toMatchObject({
      ok: true,
      slackAgyStylePrompt: '默认简洁',
      slackMutedChannelIds: ['C_NOISE'],
      preferences: {
        slackAgyStylePrompt: '默认简洁',
        slackMutedChannelIds: ['C_NOISE'],
      },
    });

    const badPrefsPatch = await sendHttpRequest({
      port: status.port,
      method: 'PATCH',
      path: '/api/v1/slack/preferences',
      token,
      body: { slackDndStart: '25:99' },
    });
    expect(badPrefsPatch.status).toBe(400);

    const okPrefsPatch = await sendHttpRequest({
      port: status.port,
      method: 'PATCH',
      path: '/api/v1/slack/preferences',
      token,
      body: {
        slackNotifyDmOnly: true,
        slackDndStart: '22:00',
        slackDndEnd: '08:30',
      },
    });
    expect(okPrefsPatch.status).toBe(200);
    expect(okPrefsPatch.body).toMatchObject({
      ok: true,
      slackNotifyDmOnly: true,
      slackDndStart: '22:00',
      slackDndEnd: '08:30',
    });

    // 7. SSE relays new SlackPushEvent variants (assist_stream, draft_updated, todos_updated.newTodos)
    const sse = await openSseConnection(status.port, token);
    sseConns.push(sse);
    await sse.waitForText(': connected');

    const streamEvent: SlackPushEvent = {
      type: 'assist_stream',
      todoId: 9,
      action: 'summarize',
      requestId: 'req-summary-1',
      delta: '• 争论点',
      fullText: '• 争论点',
      done: false,
    };
    const draftEvent: SlackPushEvent = {
      type: 'draft_updated',
      todoId: 9,
      draft: null,
    };
    const realtimeTodosEvent: SlackPushEvent = {
      type: 'todos_updated',
      counts: { pending: 2, snoozed: 0, replied: 0, done: 0, ignored: 0, total: 2 },
      newTodos: [
        {
          id: 9,
          source: 'dm',
          channelName: 'DM · Alice',
          senderName: 'Alice',
          displayText: 'Need quick sign-off',
        },
      ],
    };

    server.broadcastSlackEvent(streamEvent);
    server.broadcastSlackEvent(draftEvent);
    server.broadcastSlackEvent(realtimeTodosEvent);

    await sse.waitForText(JSON.stringify(streamEvent));
    await sse.waitForText(JSON.stringify(draftEvent));
    await sse.waitForText(JSON.stringify(realtimeTodosEvent));
  });

  it('serves authenticated mobile OTA update manifest + streamed APK with SHA-256 and symlink guards', async () => {
    const dir = await makeTempDir();
    const updatesDir = await makeTempDir();
    const outsideDir = await makeTempDir();
    const { server } = createHarness(dir, {
      mobileUpdatesDir: updatesDir,
    });
    const status = await server.setEnabled(true);
    expect(status.running).toBe(true);

    const pairing = await server.createPairingSession();
    if (!pairing.ok) throw new Error('expected pairing');
    const pairRes = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/pair',
      body: { code: pairing.pairing.code, deviceName: 'Android OTA Test' },
    });
    const { deviceToken: token } = PairSuccessBodySchema.parse(pairRes.body);

    // 1. Unauthenticated requests are rejected with 401
    const unauthLatest = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/mobile-update/latest',
    });
    expect(unauthLatest.status).toBe(401);

    const unauthApk = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/mobile-update/apk',
    });
    expect(unauthApk.status).toBe(401);

    // 2. Missing latest.json -> available: false, /apk -> 404
    const emptyLatest = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/mobile-update/latest',
      token,
    });
    expect(emptyLatest.status).toBe(200);
    expect(emptyLatest.body).toMatchObject({ ok: true, available: false });

    const missingApk = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/mobile-update/apk',
      token,
    });
    expect(missingApk.status).toBe(404);

    // 3. Valid manifest + APK -> metadata matches and bytes stream intact
    const apkPayload = Buffer.from('PK\x03\x04spacefold-mock-apk-payload-2026', 'utf8');
    const apkSha = createHash('sha256').update(apkPayload).digest('hex');
    await writeFile(join(updatesDir, 'Spacefold-Desk-arm64.apk'), apkPayload);
    await writeFile(
      join(updatesDir, 'latest.json'),
      JSON.stringify({
        versionName: '1.5.3',
        versionCode: 71,
        buildSha: '5fa3c0c',
        builtAt: 1764935000000,
        fileName: 'Spacefold-Desk-arm64.apk',
        size: apkPayload.length,
        sha256: apkSha,
        notes: '修复下载路径与键盘体验',
      }),
    );

    const okLatest = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/mobile-update/latest',
      token,
    });
    expect(okLatest.status).toBe(200);
    expect(okLatest.body).toMatchObject({
      ok: true,
      available: true,
      update: {
        versionName: '1.5.3',
        versionCode: 71,
        buildSha: '5fa3c0c',
        fileName: 'Spacefold-Desk-arm64.apk',
        size: apkPayload.length,
        sha256: apkSha,
      },
    });

    const okApk = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: `/api/v1/mobile-update/apk?sha256=${apkSha}`,
      token,
    });
    expect(okApk.status).toBe(200);
    expect(okApk.headers['content-type']).toBe('application/vnd.android.package-archive');
    expect(okApk.headers['x-spacefold-sha256']).toBe(apkSha);
    expect(okApk.rawBuffer.equals(apkPayload)).toBe(true);

    // 4. Stale ?sha256= query -> 409 version_changed
    const staleApk = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: `/api/v1/mobile-update/apk?sha256=${'0'.repeat(64)}`,
      token,
    });
    expect(staleApk.status).toBe(409);

    // 5. Size mismatch (in-progress write) -> 409 fail-closed
    await writeFile(join(updatesDir, 'Spacefold-Desk-arm64.apk'), Buffer.from('truncated'));
    const mismatchLatest = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/mobile-update/latest',
      token,
    });
    expect(mismatchLatest.status).toBe(409);

    // 6. Symlink escaping updatesDir -> 403 fail-closed
    const outsideSecret = join(outsideDir, 'secret.apk');
    await writeFile(outsideSecret, apkPayload);
    await rm(join(updatesDir, 'Spacefold-Desk-arm64.apk'));
    await symlink(outsideSecret, join(updatesDir, 'Spacefold-Desk-arm64.apk'));
    const escapedLatest = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/mobile-update/latest',
      token,
    });
    expect(escapedLatest.status).toBe(403);
  });

  it('enforces Bearer auth on all /api/v1/bridge/* endpoints and supports clipboard sync with anti-loop polling', async () => {
    const dir = await makeTempDir();
    let clipText = 'initial-mac-text';
    let clipImage: BridgeClipboardImageData | null = null;
    let readTextCalls = 0;

    const clipboardAdapter: BridgeClipboardAdapter = {
      readText: () => {
        readTextCalls += 1;
        return clipText;
      },
      writeText: (text: string) => {
        clipText = text;
        clipImage = null;
      },
      readImage: () => clipImage,
      writeImage: (rawBytes: Buffer) => {
        if (rawBytes.length < 4 || rawBytes.toString('utf8') === 'not-an-image') {
          return { ok: false, message: '无法解析图片' };
        }
        // Simulate JPEG->PNG transcoding on macOS pasteboard to verify read-back fingerprint anti-loop
        const transcodedPng = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'binary'), rawBytes]);
        clipText = '';
        clipImage = { pngBytes: transcodedPng, width: 640, height: 480 };
        return { ok: true, width: 640, height: 480 };
      },
    };

    const { server } = createHarness(dir, {
      clipboardAdapter,
      clipboardPollIntervalMs: 30,
    });
    const status = await server.setEnabled(true);
    const pair = await server.createPairingSession();
    if (!pair.ok) throw new Error('expected pairing ok');
    const pairRes = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/pair',
      body: { code: pair.pairing.code, deviceName: 'Bridge Phone' },
    });
    const { deviceToken: token } = PairSuccessBodySchema.parse(pairRes.body);

    // 1. All bridge endpoints reject missing Bearer token with 401
    for (const [method, path] of [
      ['GET', '/api/v1/bridge/events'],
      ['GET', '/api/v1/bridge/clipboard'],
      ['GET', '/api/v1/bridge/clipboard/image'],
      ['POST', '/api/v1/bridge/clipboard/text'],
      ['POST', '/api/v1/bridge/clipboard/image'],
      ['GET', '/api/v1/bridge/windows'],
      ['POST', '/api/v1/bridge/windows/focus'],
      ['GET', '/api/v1/bridge/drops'],
      ['POST', '/api/v1/bridge/drops'],
      ['POST', '/api/v1/bridge/drops/file'],
    ] as const) {
      const unauth = await sendHttpRequest({ port: status.port, method, path });
      expect(unauth.status).toBe(401);
    }

    // 2. Zero background clipboard polling when no SSE client is connected
    const readsBeforeIdle = readTextCalls;
    await new Promise((r) => setTimeout(r, 90));
    expect(readTextCalls).toBe(readsBeforeIdle);

    // 3. GET /api/v1/bridge/clipboard returns initial text
    const initialClip = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/bridge/clipboard',
      token,
    });
    expect(initialClip.status).toBe(200);
    expect(initialClip.body).toMatchObject({
      kind: 'text',
      text: 'initial-mac-text',
      textLength: 'initial-mac-text'.length,
    });

    // 4. Connect SSE on /api/v1/bridge/events -> clipboard poll activates
    const sse = await openSseConnection(status.port, token, '/api/v1/bridge/events');
    sseConns.push(sse);
    expect(sse.statusCode).toBe(200);

    // 5. Mobile writes text -> broadcasts source:'mobile' and poll does NOT echo source:'mac'
    const postText = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/bridge/clipboard/text',
      token,
      body: { text: 'from-phone-hello' },
    });
    expect(postText.status).toBe(200);
    expect(clipText).toBe('from-phone-hello');
    await sse.waitForText('"source":"mobile"');
    await new Promise((r) => setTimeout(r, 90));
    expect(sse.chunks.join('')).not.toContain('"source":"mac"');

    // 6. Mac clipboard changes locally -> poll broadcasts source:'mac'
    clipText = 'copied-on-mac-123';
    await sse.waitForText('"copied-on-mac-123"');
    expect(sse.chunks.join('')).toContain('"source":"mac"');

    // 7. Mobile uploads JPEG image -> validates MIME/size/decode, broadcasts image, NO echo loop on poll
    const badMime = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/bridge/clipboard/image',
      token,
      headers: { 'Content-Type': 'application/pdf' },
      rawBody: Buffer.from('%PDF-1.4'),
    });
    expect(badMime.status).toBe(415);

    const corruptImg = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/bridge/clipboard/image',
      token,
      headers: { 'Content-Type': 'image/png' },
      rawBody: Buffer.from('not-an-image'),
    });
    expect(corruptImg.status).toBe(400);

    const chunksBeforeImg = sse.chunks.join('').length;
    const jpegPayload = Buffer.from('\xff\xd8\xff\xe0mock-jpeg-bytes', 'binary');
    const postImg = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/bridge/clipboard/image',
      token,
      headers: { 'Content-Type': 'image/jpeg' },
      rawBody: jpegPayload,
    });
    expect(postImg.status).toBe(200);
    expect(postImg.body).toMatchObject({
      ok: true,
      bytes: jpegPayload.length,
      width: 640,
      height: 480,
    });
    await sse.waitForText('"kind":"image"');
    await new Promise((r) => setTimeout(r, 90));
    const afterImgText = sse.chunks.join('').slice(chunksBeforeImg);
    expect(afterImgText).not.toContain('"source":"mac"');

    // 8. GET /api/v1/bridge/clipboard/image serves PNG bytes with X-Clipboard-Rev header
    const getImg = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/bridge/clipboard/image',
      token,
    });
    expect(getImg.status).toBe(200);
    expect(getImg.headers['content-type']).toBe('image/png');
    expect(Number(getImg.headers['x-clipboard-rev'])).toBeGreaterThan(0);
    expect(getImg.rawBuffer.subarray(0, 4).toString('binary')).toBe('\x89PNG');

    // 9. Disconnecting last SSE client stops clipboard polling completely
    sse.close();
    await new Promise((r) => setTimeout(r, 60));
    const readsAfterClose = readTextCalls;
    await new Promise((r) => setTimeout(r, 100));
    expect(readTextCalls).toBe(readsAfterClose);
  });

  it('serves Mac window list/focus and bidirectional Drop streaming + SSE fan-out across both channels', async () => {
    const dir = await makeTempDir();
    const downloadsDir = join(dir, 'downloads');
    const dropStore = new MobileDropStore({
      storageDir: join(dir, 'drops'),
      downloadsDir,
    });
    const openedUrls: string[] = [];
    const receivedDrops: Array<{ id: string; action: string }> = [];
    let clipText = '';

    const macWindowControl: MacWindowControlLike = {
      listWindows: vi.fn(async () => ({
        apps: [
          {
            pid: 42,
            bundleId: 'com.microsoft.VSCode',
            appName: 'Code',
            windowTitle: '',
            isActive: true,
            isHidden: false,
          },
        ],
        accessibilityGranted: false,
      })),
      focusWindow: vi.fn(async (input) => ({
        ok: true,
        focused: true,
        layoutApplied: false,
        accessibilityRequired: input.layout !== 'none',
      })),
    };

    const { server } = createHarness(dir, {
      dropStore,
      macWindowControl,
      clipboardAdapter: {
        readText: () => clipText,
        writeText: (t) => {
          clipText = t;
        },
        readImage: () => null,
        writeImage: () => ({ ok: true, width: 10, height: 10 }),
      },
      openExternalUrl: async (url) => {
        openedUrls.push(url);
      },
      onMobileDropReceived: (item, action) => {
        receivedDrops.push({ id: item.id, action });
      },
      clipboardPollIntervalMs: 0,
    });

    const status = await server.setEnabled(true);
    const pair = await server.createPairingSession();
    if (!pair.ok) throw new Error('expected pairing ok');
    const pairRes = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/pair',
      body: { code: pair.pairing.code, deviceName: 'Drop Phone' },
    });
    const { deviceToken: token } = PairSuccessBodySchema.parse(pairRes.body);

    // Subscribe on BOTH /api/v1/slack/events and /api/v1/bridge/events to verify unified fan-out
    const slackSse = await openSseConnection(status.port, token, '/api/v1/slack/events');
    const bridgeSse = await openSseConnection(status.port, token, '/api/v1/bridge/events');
    sseConns.push(slackSse, bridgeSse);

    // 1. Windows list & focus (with Dart-style explicit null fields)
    const winList = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/bridge/windows',
      token,
    });
    expect(winList.status).toBe(200);
    expect(winList.body).toMatchObject({
      accessibilityGranted: false,
      apps: [{ pid: 42, bundleId: 'com.microsoft.VSCode', appName: 'Code' }],
    });

    const winFocus = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/bridge/windows/focus',
      token,
      body: {
        bundleId: 'com.microsoft.VSCode',
        pid: null,
        appName: null,
        windowTitle: null,
        layout: 'mobile-compact',
      },
    });
    expect(winFocus.status).toBe(200);
    expect(winFocus.body).toEqual({
      ok: true,
      focused: true,
      layoutApplied: false,
      accessibilityRequired: true,
    });

    // 2. Mobile sends URL drop with action:'open_url' -> validates & opens; javascript: rejected
    const badUrlDrop = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/bridge/drops',
      token,
      body: { kind: 'url', text: 'javascript:alert(1)', action: 'open_url' },
    });
    expect(badUrlDrop.status).toBe(400);
    expect(openedUrls).toHaveLength(0);

    const urlDrop = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/bridge/drops',
      token,
      body: { kind: 'url', text: 'https://spacefold.dev/docs', action: 'open_url' },
    });
    expect(urlDrop.status).toBe(200);
    expect(openedUrls).toEqual(['https://spacefold.dev/docs']);
    await slackSse.waitForText('"type":"drop_created"');
    await bridgeSse.waitForText('"https://spacefold.dev/docs"');

    // 3. Mobile sends text drop with action:'clipboard' -> writes Mac clipboard
    const textDrop = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/bridge/drops',
      token,
      body: { kind: 'text', text: 'quick-note-from-phone', action: 'clipboard' },
    });
    expect(textDrop.status).toBe(200);
    expect(clipText).toBe('quick-note-from-phone');

    // 4. Mobile uploads file stream -> lands in downloadsDir with SHA-256 and triggers notification callback
    const filePayload = Buffer.from('binary-document-contents-2026', 'utf8');
    const fileSha = createHash('sha256').update(filePayload).digest('hex');
    const uploadRes = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/bridge/drops/file',
      token,
      headers: {
        'Content-Type': 'application/pdf',
        'X-File-Name': encodeURIComponent('合同草案.pdf'),
        'X-Drop-Action': 'save',
      },
      rawBody: filePayload,
    });
    expect(uploadRes.status).toBe(200);
    const uploadedParsed = z
      .object({
        ok: z.literal(true),
        item: z.object({
          id: z.string(),
          fileName: z.string(),
          sha256: z.string(),
          savedPath: z.string(),
        }),
      })
      .parse(uploadRes.body);
    expect(uploadedParsed.item.fileName).toBe('合同草案.pdf');
    expect(uploadedParsed.item.sha256).toBe(fileSha);
    expect(await readFile(uploadedParsed.item.savedPath)).toEqual(filePayload);
    expect(receivedDrops.some((d) => d.id === uploadedParsed.item.id && d.action === 'save')).toBe(
      true,
    );

    // 5. Desktop stages local file -> mobile fetches HEAD & GET /api/v1/bridge/drops/:id/file
    const macLocalFile = join(dir, 'release-notes.txt');
    const macPayload = Buffer.from('Spacefold Mac -> Mobile payload', 'utf8');
    const macSha = createHash('sha256').update(macPayload).digest('hex');
    await writeFile(macLocalFile, macPayload);
    const batchRes = await server.sendDesktopFilesDrop([macLocalFile]);
    expect(batchRes.ok).toBe(true);
    if (!batchRes.ok) throw new Error('expected batch ok');
    const macDropId = batchRes.items[0]!.id;

    const headRes = await sendHttpRequest({
      port: status.port,
      method: 'HEAD',
      path: `/api/v1/bridge/drops/${macDropId}/file`,
      token,
    });
    expect(headRes.status).toBe(200);
    expect(Number(headRes.headers['content-length'])).toBe(macPayload.length);
    expect(headRes.headers['x-file-sha256']).toBe(macSha);

    const getRes = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: `/api/v1/bridge/drops/${macDropId}/file`,
      token,
    });
    expect(getRes.status).toBe(200);
    expect(getRes.headers['x-file-sha256']).toBe(macSha);
    expect(getRes.headers['content-security-policy']).toBe("sandbox; default-src 'none'");
    expect(getRes.rawBuffer.equals(macPayload)).toBe(true);

    // 5b. Unsafe inline MIME (e.g. SVG / HTML) is downgraded to application/octet-stream with sandbox CSP
    const unsafeSvgFile = join(dir, 'diagram.svg');
    await writeFile(unsafeSvgFile, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'utf8');
    const svgBatch = await server.sendDesktopFilesDrop([unsafeSvgFile]);
    expect(svgBatch.ok).toBe(true);
    if (!svgBatch.ok) throw new Error('expected svg batch ok');
    const svgDropId = svgBatch.items[0]!.id;
    const svgRes = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: `/api/v1/bridge/drops/${svgDropId}/file`,
      token,
    });
    expect(svgRes.status).toBe(200);
    expect(svgRes.headers['content-type']).toBe('application/octet-stream');
    expect(svgRes.headers['content-security-policy']).toBe("sandbox; default-src 'none'");

    // 5c. Oversized JSON payload returns HTTP 413 with Connection: close
    const tooLargeRes = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/bridge/drops',
      token,
      body: JSON.stringify({ kind: 'text', text: 'x'.repeat(600 * 1024) }),
      headers: { 'Content-Type': 'application/json' },
    });
    expect(tooLargeRes.status).toBe(413);
    expect(tooLargeRes.headers.connection).toBe('close');

    // 6. GET /api/v1/bridge/drops lists all created items, DELETE removes and broadcasts drop_deleted
    const listRes = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/bridge/drops',
      token,
    });
    expect(listRes.status).toBe(200);
    const listParsed = z.object({ items: z.array(z.object({ id: z.string() })) }).parse(listRes.body);
    expect(listParsed.items.some((i) => i.id === macDropId)).toBe(true);

    const delRes = await sendHttpRequest({
      port: status.port,
      method: 'DELETE',
      path: `/api/v1/bridge/drops/${macDropId}`,
      token,
    });
    expect(delRes.status).toBe(200);
    await bridgeSse.waitForText(`"type":"drop_deleted","id":"${macDropId}"`);
  });

  it('honestly reports clipboardWritten and effectiveAction on X-Drop-Action: clipboard and guards reveal paths via realpath', async () => {
    const dir = await makeTempDir();
    const outsideDir = await makeTempDir();
    const downloadsDir = join(dir, 'downloads');
    const dropStore = new MobileDropStore({
      storageDir: join(dir, 'drops'),
      downloadsDir,
    });
    const receivedDrops: Array<{ id: string; action: string }> = [];

    const { server } = createHarness(dir, {
      dropStore,
      clipboardAdapter: {
        readText: () => '',
        writeText: () => undefined,
        readImage: () => null,
        writeImage: (rawBytes: Buffer) => {
          // Simulate HEIC / unsupported format failing nativeImage decoding
          if (rawBytes.toString('utf8').startsWith('HEIC-RAW')) {
            return { ok: false, message: '无法解析 HEIC 图片' };
          }
          return { ok: true, width: 320, height: 240 };
        },
      },
      onMobileDropReceived: (item, action) => {
        receivedDrops.push({ id: item.id, action });
      },
      clipboardPollIntervalMs: 0,
    });

    const status = await server.setEnabled(true);
    const pair = await server.createPairingSession();
    if (!pair.ok) throw new Error('expected pairing ok');
    const pairRes = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/pair',
      body: { code: pair.pairing.code, deviceName: 'Clip Test Phone' },
    });
    const { deviceToken: token } = PairSuccessBodySchema.parse(pairRes.body);

    // 1. Undecodable image with X-Drop-Action: clipboard -> saved to disk, clipboardWritten:false, effectiveAction:'save'
    const heicRes = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/bridge/drops/file',
      token,
      headers: {
        'Content-Type': 'image/heic',
        'X-File-Name': 'photo.heic',
        'X-Drop-Action': 'clipboard',
      },
      rawBody: Buffer.from('HEIC-RAW-UNSUPPORTED', 'utf8'),
    });
    expect(heicRes.status).toBe(200);
    const heicBody = z
      .object({
        ok: z.literal(true),
        clipboardWritten: z.boolean(),
        item: z.object({ id: z.string(), savedPath: z.string() }),
      })
      .parse(heicRes.body);
    expect(heicBody.clipboardWritten).toBe(false);
    expect(receivedDrops[0]).toEqual({ id: heicBody.item.id, action: 'save' });

    // 2. Valid PNG image with X-Drop-Action: clipboard -> clipboardWritten:true, effectiveAction:'clipboard'
    const pngRes = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/bridge/drops/file',
      token,
      headers: {
        'Content-Type': 'image/png',
        'X-File-Name': 'ok.png',
        'X-Drop-Action': 'clipboard',
      },
      rawBody: Buffer.from('\x89PNG\r\n\x1a\nvalid-png-bytes', 'binary'),
    });
    expect(pngRes.status).toBe(200);
    const pngBody = z
      .object({
        ok: z.literal(true),
        clipboardWritten: z.boolean(),
        item: z.object({ id: z.string(), savedPath: z.string() }),
      })
      .parse(pngRes.body);
    expect(pngBody.clipboardWritten).toBe(true);
    expect(receivedDrops[1]).toEqual({ id: pngBody.item.id, action: 'clipboard' });

    // 3. resolveDropFileForReveal succeeds for valid managed file, fails closed on escaping symlink
    const revealOk = await server.resolveDropFileForReveal(pngBody.item.id);
    expect(revealOk.ok).toBe(true);

    const outsideSecret = join(outsideDir, 'outside.png');
    await writeFile(outsideSecret, 'secret');
    await rm(pngBody.item.savedPath);
    await symlink(outsideSecret, pngBody.item.savedPath);

    const revealBlocked = await server.resolveDropFileForReveal(pngBody.item.id);
    expect(revealBlocked.ok).toBe(false);
  });

  it('restores previous text/image clipboard silently after restorePreviousAfterMs without SSE echo loop and aborts on concurrent edits or stop', async () => {
    const dir = await makeTempDir();
    let clipText = 'original-secret-text';
    let clipImage: BridgeClipboardImageData | null = null;

    const clipboardAdapter: BridgeClipboardAdapter = {
      readText: () => clipText,
      writeText: (text: string) => {
        clipText = text;
        clipImage = null;
      },
      readImage: () => clipImage,
      writeImage: (rawBytes: Buffer) => {
        clipText = '';
        clipImage = { pngBytes: Buffer.from(rawBytes), width: 320, height: 240 };
        return { ok: true, width: 320, height: 240 };
      },
    };

    const { server } = createHarness(dir, {
      clipboardAdapter,
      clipboardPollIntervalMs: 30,
    });
    const status = await server.setEnabled(true);
    const pair = await server.createPairingSession();
    if (!pair.ok) throw new Error('expected pairing ok');
    const pairRes = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/pair',
      body: { code: pair.pairing.code, deviceName: 'Restore Phone' },
    });
    const { deviceToken: token } = PairSuccessBodySchema.parse(pairRes.body);

    const sse = await openSseConnection(status.port, token, '/api/v1/bridge/events');
    sseConns.push(sse);
    await sse.waitForText(': connected');

    // Invalid restorePreviousAfterMs values rejected with 400
    for (const badVal of [-1, 3001, 12.5]) {
      const badRes = await sendHttpRequest({
        port: status.port,
        method: 'POST',
        path: '/api/v1/bridge/clipboard/text',
        token,
        body: { text: 'bad', restorePreviousAfterMs: badVal },
      });
      expect(badRes.status).toBe(400);
    }

    // 1. Text -> quick-input with restorePreviousAfterMs -> silently restores previous text, zero SSE echo
    const res1 = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/bridge/clipboard/text',
      token,
      body: { text: 'quick-input-1', restorePreviousAfterMs: 60 },
    });
    expect(res1.status).toBe(200);
    const parsed1 = z
      .object({ ok: z.literal(true), rev: z.number(), restoreScheduled: z.literal(true) })
      .parse(res1.body);
    expect(clipText).toBe('quick-input-1');
    await sse.waitForText('"quick-input-1"');
    const sseLenAfterQuick1 = sse.chunks.join('').length;

    await new Promise((r) => setTimeout(r, 150));
    expect(clipText).toBe('original-secret-text');
    // Must NOT emit restore event or poll echo back over SSE
    const sseDeltaAfterRestore1 = sse.chunks.join('').slice(sseLenAfterQuick1);
    expect(sseDeltaAfterRestore1).not.toContain('original-secret-text');
    expect(sseDeltaAfterRestore1).not.toContain('"type":"clipboard_changed"');

    // Internal rev bumped silently on restore
    const getAfterRestore1 = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/bridge/clipboard',
      token,
    });
    expect(getAfterRestore1.status).toBe(200);
    expect(getAfterRestore1.body).toMatchObject({
      kind: 'text',
      text: 'original-secret-text',
      rev: parsed1.rev + 1,
    });

    // 2. Image -> quick-input with restorePreviousAfterMs -> silently restores PNG image, zero SSE echo
    const originalPng = Buffer.from('\x89PNG\r\n\x1a\noriginal-image-snapshot', 'binary');
    clipText = '';
    clipImage = { pngBytes: originalPng, width: 320, height: 240 };
    await sse.waitForText('"kind":"image"');

    const res2 = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/bridge/clipboard/text',
      token,
      body: { text: 'quick-over-image', restorePreviousAfterMs: 60 },
    });
    expect(res2.status).toBe(200);
    expect(clipText).toBe('quick-over-image');
    await sse.waitForText('"quick-over-image"');
    const sseLenAfterQuick2 = sse.chunks.join('').length;

    await new Promise((r) => setTimeout(r, 150));
    expect(clipText).toBe('');
    expect(clipImage?.pngBytes.equals(originalPng)).toBe(true);
    expect(sse.chunks.join('').slice(sseLenAfterQuick2)).not.toContain('"type":"clipboard_changed"');

    // 3. Back-to-back quick-inputs preserve the original pre-#1 clipboard (not transient #1 text)
    clipText = 'preserve-me-across-burst';
    clipImage = null;
    await sse.waitForText('"preserve-me-across-burst"');

    await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/bridge/clipboard/text',
      token,
      body: { text: 'burst-1', restorePreviousAfterMs: 120 },
    });
    await new Promise((r) => setTimeout(r, 30));
    await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/bridge/clipboard/text',
      token,
      body: { text: 'burst-2', restorePreviousAfterMs: 80 },
    });
    await new Promise((r) => setTimeout(r, 150));
    expect(clipText).toBe('preserve-me-across-burst');

    // 4. Local Mac copy during restore window aborts restore and preserves user's new copy
    await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/bridge/clipboard/text',
      token,
      body: { text: 'quick-race', restorePreviousAfterMs: 120 },
    });
    clipText = 'user-copied-on-mac-during-window';
    await new Promise((r) => setTimeout(r, 180));
    expect(clipText).toBe('user-copied-on-mac-during-window');

    // 5. Subsequent normal mobile write cancels pending restore timer
    await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/bridge/clipboard/text',
      token,
      body: { text: 'quick-before-normal', restorePreviousAfterMs: 120 },
    });
    await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/bridge/clipboard/text',
      token,
      body: { text: 'normal-permanent-write', restorePreviousAfterMs: null },
    });
    await new Promise((r) => setTimeout(r, 180));
    expect(clipText).toBe('normal-permanent-write');

    // 6. stop() cancels pending restore timer immediately
    await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/bridge/clipboard/text',
      token,
      body: { text: 'quick-before-stop', restorePreviousAfterMs: 100 },
    });
    await server.stop();
    await new Promise((r) => setTimeout(r, 160));
    expect(clipText).toBe('quick-before-stop');
  });

  it('serves Bearer-authenticated /api/v1/bridge/system, keep-awake, and wake-display endpoints', async () => {
    const dir = await makeTempDir();
    let keepAwakeActive = false;
    let keepAwakeMinutes: number | null = null;

    const macPowerControl: MacPowerControlLike = {
      getSystemStatus: vi.fn(async (macName?: string) => ({
        ok: true as const,
        macName: macName ?? 'Test Mac',
        battery: {
          hasBattery: true,
          percent: 88,
          charging: false,
          pluggedIn: false,
          powerSource: 'battery' as const,
          remainingMinutes: 245,
        },
        keepAwake: {
          active: keepAwakeActive,
          expiresAt: keepAwakeActive ? 1_700_007_200_000 : null,
          remainingSec: keepAwakeActive ? (keepAwakeMinutes ?? 120) * 60 : 0,
          durationMinutes: keepAwakeMinutes,
        },
        updatedAt: 1_700_000_000_000,
      })),
      setKeepAwake: vi.fn(async (input, macName?: string) => {
        keepAwakeActive = input.enabled;
        keepAwakeMinutes = input.enabled ? (input.durationMinutes ?? 120) : null;
        return {
          ok: true as const,
          macName: macName ?? 'Test Mac',
          battery: {
            hasBattery: true,
            percent: 88,
            charging: false,
            pluggedIn: false,
            powerSource: 'battery' as const,
            remainingMinutes: 245,
          },
          keepAwake: {
            active: keepAwakeActive,
            expiresAt: keepAwakeActive ? 1_700_007_200_000 : null,
            remainingSec: keepAwakeActive ? (keepAwakeMinutes ?? 120) * 60 : 0,
            durationMinutes: keepAwakeMinutes,
          },
          updatedAt: 1_700_000_000_000,
        };
      }),
      wakeDisplay: vi.fn(async () => ({ ok: true as const })),
      dispose: vi.fn(),
    };

    const { server } = createHarness(dir, {
      macPowerControl,
      macName: 'Studio Mac',
      clipboardPollIntervalMs: 0,
    });
    const status = await server.setEnabled(true);
    const pair = await server.createPairingSession();
    if (!pair.ok) throw new Error('expected pairing ok');
    const pairRes = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/pair',
      body: { code: pair.pairing.code, deviceName: 'Power Phone' },
    });
    const { deviceToken: token } = PairSuccessBodySchema.parse(pairRes.body);

    // 1. All 3 system routes enforce Bearer auth
    for (const [method, path] of [
      ['GET', '/api/v1/bridge/system'],
      ['POST', '/api/v1/bridge/system/keep-awake'],
      ['POST', '/api/v1/bridge/system/wake-display'],
    ] as const) {
      const unauth = await sendHttpRequest({ port: status.port, method, path });
      expect(unauth.status).toBe(401);
    }

    // 2. GET /api/v1/bridge/system returns battery + keepAwake + macName
    const getSys = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/bridge/system',
      token,
    });
    expect(getSys.status).toBe(200);
    expect(getSys.body).toMatchObject({
      ok: true,
      macName: 'Studio Mac',
      battery: {
        hasBattery: true,
        percent: 88,
        charging: false,
        pluggedIn: false,
        powerSource: 'battery',
        remainingMinutes: 245,
      },
      keepAwake: {
        active: false,
        expiresAt: null,
        remainingSec: 0,
        durationMinutes: null,
      },
    });

    // 3. POST /api/v1/bridge/system/keep-awake validates input and supports Dart null durationMinutes
    const badKeepAwake = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/bridge/system/keep-awake',
      token,
      body: { enabled: true, durationMinutes: 999 },
    });
    expect(badKeepAwake.status).toBe(400);

    const enableKeepAwake = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/bridge/system/keep-awake',
      token,
      body: { enabled: true, durationMinutes: null },
    });
    expect(enableKeepAwake.status).toBe(200);
    expect(enableKeepAwake.body).toMatchObject({
      ok: true,
      keepAwake: {
        active: true,
        durationMinutes: 120,
        remainingSec: 7200,
      },
    });

    const disableKeepAwake = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/bridge/system/keep-awake',
      token,
      body: { enabled: false },
    });
    expect(disableKeepAwake.status).toBe(200);
    expect(disableKeepAwake.body).toMatchObject({
      ok: true,
      keepAwake: {
        active: false,
        remainingSec: 0,
      },
    });

    // 4. POST /api/v1/bridge/system/wake-display works with empty body
    const wakeRes = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/bridge/system/wake-display',
      token,
    });
    expect(wakeRes.status).toBe(200);
    expect(wakeRes.body).toEqual({ ok: true });
    expect(macPowerControl.wakeDisplay).toHaveBeenCalledTimes(1);

    // Injected macPowerControl is NOT disposed when server disposes (owned by MainServiceContainer)
    await server.dispose();
    expect(macPowerControl.dispose).not.toHaveBeenCalled();
  });

  it('serves canonical /api/v1/fs/* and legacy /api/v1/agy/fs/* endpoints via MacFsBrowserService while returning 404 for removed legacy routes', async () => {
    const dir = await makeTempDir();
    const fakeHome = join(dir, 'home');
    const outsideDir = join(dir, 'outside');
    const userDataDir = join(dir, 'user-data');
    const repoDir = join(fakeHome, 'Github', 'demo-repo');
    await Promise.all([
      mkdir(join(repoDir, '.git'), { recursive: true }),
      mkdir(outsideDir, { recursive: true }),
      mkdir(userDataDir, { recursive: true }),
    ]);
    const sourceFile = join(repoDir, 'app.ts');
    const secretEnv = join(repoDir, '.env');
    const binFile = join(repoDir, 'blob.bin');
    const outsideFile = join(outsideDir, 'outside.txt');
    const escapeLink = join(repoDir, 'escape-dir');
    await Promise.all([
      writeFile(sourceFile, 'const a = 1;\nconst b = 2;\nconst c = 3;\n', 'utf8'),
      writeFile(secretEnv, 'API_SECRET=topsecret', 'utf8'),
      writeFile(binFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01])),
      writeFile(outsideFile, 'blocked', 'utf8'),
      symlink(outsideDir, escapeLink),
    ]);

    const macFsBrowser = new MacFsBrowserService({ homeDir: fakeHome, userDataDir });
    const { server } = createHarness(userDataDir, {
      macFsBrowser,
      clipboardPollIntervalMs: 0,
    });

    const status = await server.setEnabled(true);
    const pair = await server.createPairingSession();
    if (!pair.ok) throw new Error('expected pairing ok');
    const pairRes = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/pair',
      body: { code: pair.pairing.code, deviceName: 'IM Phone' },
    });
    const { deviceToken: token } = PairSuccessBodySchema.parse(pairRes.body);

    // 1. Canonical and legacy FS routes enforce Bearer auth
    for (const path of [
      '/api/v1/fs/dirs',
      '/api/v1/fs/file?path=~/Github/demo-repo/app.ts',
      '/api/v1/agy/fs/dirs',
      '/api/v1/agy/fs/file?path=~/Github/demo-repo/app.ts',
    ]) {
      const unauth = await sendHttpRequest({ port: status.port, method: 'GET', path });
      expect(unauth.status).toBe(401);
    }

    // 2. Canonical GET /api/v1/fs/dirs and legacy alias GET /api/v1/agy/fs/dirs return identical JSON
    const [canonicalDirsRes, legacyDirsRes] = await Promise.all([
      sendHttpRequest({
        port: status.port,
        method: 'GET',
        path: `/api/v1/fs/dirs?path=${encodeURIComponent('~/Github')}`,
        token,
      }),
      sendHttpRequest({
        port: status.port,
        method: 'GET',
        path: `/api/v1/agy/fs/dirs?path=${encodeURIComponent('~/Github')}`,
        token,
      }),
    ]);
    expect(canonicalDirsRes.status).toBe(200);
    expect(legacyDirsRes.status).toBe(200);
    expect(legacyDirsRes.body).toEqual(canonicalDirsRes.body);
    const parsedDirs = MacFsDirectoryListingSchema.parse(canonicalDirsRes.body);
    expect(parsedDirs.entries.map((e) => e.name)).toEqual(['demo-repo']);
    expect(parsedDirs.entries[0]?.isGitRepo).toBe(true);

    // Traversal / outside-home / symlink escape fail closed with 403
    for (const blockedPath of ['/etc', escapeLink]) {
      const blockedRes = await sendHttpRequest({
        port: status.port,
        method: 'GET',
        path: `/api/v1/fs/dirs?path=${encodeURIComponent(blockedPath)}`,
        token,
      });
      expect(blockedRes.status).toBe(403);
      expect(ErrorBodySchema.parse(blockedRes.body).error).toBe('path_outside_home');
    }

    // 3. Canonical GET /api/v1/fs/file and legacy alias GET /api/v1/agy/fs/file return identical JSON
    const fileQuery = `path=${encodeURIComponent('~/Github/demo-repo/app.ts')}&startLine=2&endLine=3`;
    const [canonicalFileRes, legacyFileRes] = await Promise.all([
      sendHttpRequest({
        port: status.port,
        method: 'GET',
        path: `/api/v1/fs/file?${fileQuery}`,
        token,
      }),
      sendHttpRequest({
        port: status.port,
        method: 'GET',
        path: `/api/v1/agy/fs/file?${fileQuery}`,
        token,
      }),
    ]);
    expect(canonicalFileRes.status).toBe(200);
    expect(legacyFileRes.status).toBe(200);
    expect(legacyFileRes.body).toEqual(canonicalFileRes.body);
    const parsedFile = MacFsFilePreviewSchema.parse(canonicalFileRes.body);
    expect(parsedFile.fileName).toBe('app.ts');
    expect(parsedFile.language).toBe('typescript');
    expect(parsedFile.startLine).toBe(2);
    expect(parsedFile.endLine).toBe(3);

    // Invalid line query -> 400, secret -> 403, binary -> 415
    const badLineRes = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: `/api/v1/fs/file?path=${encodeURIComponent(sourceFile)}&startLine=abc`,
      token,
    });
    expect(badLineRes.status).toBe(400);

    const secretRes = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: `/api/v1/fs/file?path=${encodeURIComponent(secretEnv)}`,
      token,
    });
    expect(secretRes.status).toBe(403);
    expect(ErrorBodySchema.parse(secretRes.body).error).toBe('sensitive_file_blocked');

    const binRes = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: `/api/v1/agy/fs/file?path=${encodeURIComponent(binFile)}`,
      token,
    });
    expect(binRes.status).toBe(415);
    expect(ErrorBodySchema.parse(binRes.body).error).toBe('binary_file_not_supported');

    // 4. Removed AGY ACP / Desktop History routes return 404
    for (const [method, path] of [
      ['GET', '/api/v1/agy/status'],
      ['GET', '/api/v1/agy/sessions'],
      ['POST', '/api/v1/agy/sessions'],
      ['GET', '/api/v1/agy/desktop/99999999-9999-4999-8999-999999999999/messages'],
    ] as const) {
      const removedRes = await sendHttpRequest({ port: status.port, method, path, token });
      expect(removedRes.status).toBe(404);
    }

    await server.dispose();

    // 5. Omitting macFsBrowser fails closed with 503 fs_unavailable on both canonical and legacy routes
    const { server: unconfiguredServer } = createHarness(userDataDir, {
      clipboardPollIntervalMs: 0,
    });
    const unconfiguredStatus = await unconfiguredServer.setEnabled(true);
    const unconfiguredDirs = await sendHttpRequest({
      port: unconfiguredStatus.port,
      method: 'GET',
      path: '/api/v1/fs/dirs',
      token,
    });
    expect(unconfiguredDirs.status).toBe(503);
    expect(ErrorBodySchema.parse(unconfiguredDirs.body).error).toBe('fs_unavailable');

    const unconfiguredLegacyFile = await sendHttpRequest({
      port: unconfiguredStatus.port,
      method: 'GET',
      path: `/api/v1/agy/fs/file?path=${encodeURIComponent(sourceFile)}`,
      token,
    });
    expect(unconfiguredLegacyFile.status).toBe(503);
    expect(ErrorBodySchema.parse(unconfiguredLegacyFile.body).error).toBe('fs_unavailable');

    await unconfiguredServer.dispose();
  });

  it('enforces CSRF/Host/Content-Type guards, SSE channel filtering, GET /slack/todos/:id, Range 206, and clipboard token caching', async () => {
    const dir = await makeTempDir();
    const desktopBridgeEvents: MobileBridgePushEvent[] = [];
    let readImageCalls = 0;
    const pngFixture = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    let clipToken = 'img-v1';

    const stub = createInMemorySlackStub();
    const inserted = stub.insertTodo({
      source: 'mention',
      channelId: 'C77',
      channelName: '#ops',
      channelType: 'channel',
      messageTs: '1700000077.000100',
      threadTs: null,
      senderId: 'U77',
      senderName: 'Grace',
      displayText: 'Check single todo endpoint',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: 1700000077000,
    });
    const slackService = stub.service;

    const server = new MobileCompanionServer({
      userDataPath: dir,
      enabled: true,
      port: 0,
      allowLoopbackForTest: true,
      resolveClientIp: () => '100.64.2.5',
      resolveBindHost: async () => '127.0.0.1',
      slackInboxService: slackService,
      macPowerControl: {
        getSystemStatus: async (macName) => ({
          ok: true,
          macName: macName ?? 'Test Mac',
          battery: {
            hasBattery: true,
            percent: 88,
            charging: true,
            pluggedIn: true,
            powerSource: 'ac',
            remainingMinutes: null,
          },
          keepAwake: { active: false, expiresAt: null, remainingSec: 0, durationMinutes: null },
          updatedAt: Date.now(),
        }),
        setKeepAwake: async (input, macName) => ({
          ok: true,
          macName: macName ?? 'Test Mac',
          battery: {
            hasBattery: true,
            percent: 88,
            charging: true,
            pluggedIn: true,
            powerSource: 'ac',
            remainingMinutes: null,
          },
          keepAwake: {
            active: input.enabled,
            expiresAt: input.enabled ? Date.now() + 60_000 : null,
            remainingSec: input.enabled ? 60 : 0,
            durationMinutes: input.enabled ? (input.durationMinutes ?? 120) : null,
          },
          updatedAt: Date.now(),
        }),
        wakeDisplay: async () => ({ ok: true }),
        dispose: () => undefined,
      },
      getAgyConfig: () => ({ model: 'gemini-4-hydrogen', effort: 'low' }),
      updateAgyConfig: async (input) => input,
      getSyncHours: () => 24,
      getCounts: () => stub.getCounts(),
      clipboardPollIntervalMs: 30,
      clipboardAdapter: {
        getChangeToken: () => clipToken,
        readText: () => '',
        writeText: () => undefined,
        readImage: () => {
          readImageCalls += 1;
          return { pngBytes: pngFixture, width: 4, height: 4 };
        },
        writeImage: () => ({ ok: true, width: 4, height: 4 }),
      },
      onBridgeEvent: (ev) => desktopBridgeEvents.push(ev),
    });

    const status = await server.start();
    const pair = await server.createPairingSession();
    expect(pair.ok).toBe(true);
    if (!pair.ok) throw new Error('expected pair ok');

    // 1. Production Host header matrix (allowLoopbackForTest: false, Tailnet bindHost)
    const prodHostOpts = {
      bindHost: '100.64.1.2',
      boundPort: 19488,
      allowLoopbackForTest: false,
    };
    expect(isAllowedCompanionHostHeader('100.64.1.2:19488', prodHostOpts)).toBe(true);
    expect(isAllowedCompanionHostHeader('127.0.0.1:43210', prodHostOpts)).toBe(true);
    expect(isAllowedCompanionHostHeader('[::1]:43210', prodHostOpts)).toBe(true);
    expect(isAllowedCompanionHostHeader('evil.example:19488', prodHostOpts)).toBe(false);
    expect(isAllowedCompanionHostHeader('localhost:43210', prodHostOpts)).toBe(false);
    expect(isAllowedCompanionHostHeader('localhost:19488', prodHostOpts)).toBe(false);
    expect(isAllowedCompanionHostHeader('100.64.9.9:19488', prodHostOpts)).toBe(false);
    expect(isAllowedCompanionHostHeader('127.0.0.1:0', prodHostOpts)).toBe(false);
    expect(isAllowedCompanionHostHeader('127.0.0.1', prodHostOpts)).toBe(false);
    expect(isAllowedCompanionHostHeader('127.0.0.2:43210', prodHostOpts)).toBe(false);

    // Rejects Origin, Sec-Fetch-Site, mismatched Host, localhost forward Host, and non-JSON Content-Type
    const originBlocked = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/pair',
      headers: { Origin: 'https://evil.example' },
      body: { code: pair.pairing.code, deviceName: 'Evil' },
    });
    expect(originBlocked.status).toBe(403);

    const fetchSiteBlocked = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/pair',
      headers: { 'Sec-Fetch-Site': 'cross-site' },
      body: { code: pair.pairing.code, deviceName: 'Evil' },
    });
    expect(fetchSiteBlocked.status).toBe(403);

    const badHostBlocked = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/pair',
      headers: { Host: 'evil.example:19488' },
      body: { code: pair.pairing.code, deviceName: 'Evil' },
    });
    expect(badHostBlocked.status).toBe(403);
    expect(badHostBlocked.body).toMatchObject({ ok: false, error: 'forbidden_host' });

    const localhostForwardBlocked = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/pair',
      headers: { Host: 'localhost:43210' },
      body: { code: pair.pairing.code, deviceName: 'EvilLocalhost' },
    });
    expect(localhostForwardBlocked.status).toBe(403);
    expect(localhostForwardBlocked.body).toMatchObject({ ok: false, error: 'forbidden_host' });

    const badContentType = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/pair',
      headers: { 'Content-Type': 'text/plain' },
      rawBody: JSON.stringify({ code: pair.pairing.code, deviceName: 'TextPlain' }),
    });
    expect(badContentType.status).toBe(415);

    // Embedded tsnet transparent TCP forward sends Host: 127.0.0.1:<ephemeralPort> -> allowed!
    const pairRes = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/pair',
      headers: { Host: '127.0.0.1:43210' },
      body: { code: pair.pairing.code, deviceName: 'Valid Phone' },
    });
    expect(pairRes.status).toBe(200);
    const { deviceToken: token } = PairSuccessBodySchema.parse(pairRes.body);

    const ipv6ForwardHealth = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/health',
      headers: { Host: '[::1]:43210' },
      token,
    });
    expect(ipv6ForwardHealth.status).toBe(200);

    // 2. GET /api/v1/slack/todos/:id returns single item and 404 todo_not_found for missing
    const singleTodo = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: `/api/v1/slack/todos/${inserted.id}`,
      token,
    });
    expect(singleTodo.status).toBe(200);
    expect(singleTodo.body).toMatchObject({ ok: true, todo: { id: inserted.id } });

    const missingTodo = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/slack/todos/999',
      token,
    });
    expect(missingTodo.status).toBe(404);
    expect(missingTodo.body).toMatchObject({ ok: false, error: 'todo_not_found' });

    // 3. Updating AGY config and toggling keep-awake both emit preferences_updated to desktop
    const agyCfgRes = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/slack/agy-config',
      token,
      body: { model: 'gemini-4-hydrogen', effort: 'high' },
    });
    expect(agyCfgRes.status).toBe(200);
    const prefsEventsAfterAgy = desktopBridgeEvents.filter(
      (e) => e.type === 'preferences_updated',
    ).length;
    expect(prefsEventsAfterAgy).toBeGreaterThanOrEqual(1);

    const keepAwakeRes = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/bridge/system/keep-awake',
      token,
      body: { enabled: true, durationMinutes: 60 },
    });
    expect(keepAwakeRes.status).toBe(200);
    expect(
      desktopBridgeEvents.filter((e) => e.type === 'preferences_updated').length,
    ).toBeGreaterThan(prefsEventsAfterAgy);

    // 4. SSE channel filtering: /slack/events does NOT receive im_*, /bridge/events receives both
    const slackSse = await openSseConnection(status.port, token, '/api/v1/slack/events');
    const bridgeSse = await openSseConnection(status.port, token, '/api/v1/bridge/events');
    expect(
      desktopBridgeEvents.some((e) => e.type === 'companion_status_changed' && e.connectedClients === 2),
    ).toBe(true);

    server.broadcastImEvent({
      type: 'im_status',
      status: {
        connected: true,
        enabled: true,
        url: 'http://127.0.0.1:4199',
        hasToken: false,
        latestPts: 987654,
        unreadTotal: 0,
        activeRunsCount: 0,
      },
    });
    server.broadcastSlackEvent({
      type: 'todos_updated',
      counts: { pending: 1, snoozed: 0, replied: 0, done: 0, ignored: 0, total: 1 },
    });

    await bridgeSse.waitForText('987654');
    await slackSse.waitForText('"type":"todos_updated"');
    expect(slackSse.chunks.join('')).not.toContain('987654');

    // 5. Clipboard change token prevents repeated readImage() across multiple poll ticks & GET image
    await new Promise((r) => setTimeout(r, 120));
    const imgRes = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/bridge/clipboard/image',
      token,
    });
    expect(imgRes.status).toBe(200);
    expect(readImageCalls).toBe(1);
    clipToken = 'img-v2';
    await new Promise((r) => setTimeout(r, 70));
    expect(readImageCalls).toBe(2);

    // 6. Range 206 Partial Content & 416 on Drop file download
    const dropFilePath = join(dir, 'range-sample.bin');
    await writeFile(dropFilePath, Buffer.from('0123456789ABCDEF', 'utf8'));
    const staged = await server.sendDesktopFilesDrop([dropFilePath]);
    expect(staged.ok).toBe(true);
    if (!staged.ok) throw new Error('expected staged ok');
    const dropId = staged.items[0]!.id;

    const range206 = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: `/api/v1/bridge/drops/${dropId}/file`,
      token,
      headers: { Range: 'bytes=4-9' },
    });
    expect(range206.status).toBe(206);
    expect(range206.headers['content-range']).toBe('bytes 4-9/16');
    expect(range206.rawBuffer.toString('utf8')).toBe('456789');

    const range416 = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: `/api/v1/bridge/drops/${dropId}/file`,
      token,
      headers: { Range: 'bytes=100-200' },
    });
    expect(range416.status).toBe(416);
    expect(range416.headers['content-range']).toBe('bytes */16');

    slackSse.close();
    bridgeSse.close();
    await server.dispose();
  });

  it('exposes allowlisted /api/v1/im/* proxy routes, rejects unknown paths/traversal/oversized uploads, and muxes IM SSE onto /bridge/events only', async () => {
    const dir = await makeTempDir();
    const stub = createInMemorySlackStub();
    const slackService = stub.service;

    const imToken = 'agent-loopback-secret-42';
    let rejectUpstreamAuth = false;
    let lastUpstreamReadAllBody: Record<string, unknown> | null = null;
    let lastUpstreamActionBody: Record<string, unknown> | null = null;
    const upstreamServer = createServer((req, res) => {
      if (rejectUpstreamAuth || req.headers.authorization !== `Bearer ${imToken}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'unauthorized' }));
        return;
      }
      const reqUrl = req.url ?? '/';
      if (reqUrl === '/api/im/v1/status' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            version: '1.0.0',
            latestPts: 7,
            unreadTotal: 2,
            activeRunsCount: 0,
          }),
        );
        return;
      }
      if (reqUrl === '/api/im/v1/read-all' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          lastUpstreamReadAllBody = text ? (JSON.parse(text) as Record<string, unknown>) : {};
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, markedCount: 2, unreadTotal: 0, pts: 9 }));
        });
        return;
      }
      if (reqUrl === '/api/im/v1/chats?folder=all' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            latestPts: 7,
            chats: [
              {
                id: 'assistant:main',
                kind: 'dm',
                title: '主助手',
                folder: 'chats',
                pinnedRank: 100,
                mutedUntil: null,
                unreadCount: 1,
                readSeq: 1,
                lastSeq: 2,
                isRunning: false,
                hasPendingApproval: false,
                createdAt: '2026-12-08T00:00:00Z',
                updatedAt: '2026-12-08T00:00:00Z',
              },
            ],
          }),
        );
        return;
      }
      if (reqUrl === '/api/im/v1/chats/assistant%3Amain/actions' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          lastUpstreamActionBody = text ? (JSON.parse(text) as Record<string, unknown>) : {};
          if (lastUpstreamActionBody.approvalId === 'apr_locked') {
            res.writeHead(423, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ code: 'KILL_SWITCH', error: '全局 Kill Switch 已启用' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, pts: 8 }));
        });
        return;
      }
      if (reqUrl === '/api/im/v1/attachments' && req.method === 'POST') {
        req.resume();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            attachment: {
              id: 'att-77',
              kind: 'image',
              name: 'pic.png',
              mimeType: 'image/png',
              sizeBytes: 3,
              url: '/api/im/v1/attachments/att-77',
            },
          }),
        );
        return;
      }
      if (reqUrl === '/api/im/v1/attachments/att-77' && req.method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Content-Disposition': 'inline; filename="pic.png"',
        });
        res.end(Buffer.from([0x89, 0x50, 0x4e]));
        return;
      }
      if (reqUrl === '/api/im/v1/attachments/att-svg' && req.method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'image/svg+xml',
          'Content-Disposition': 'inline; filename="xss.svg"',
        });
        res.end(Buffer.from('<svg></svg>', 'utf8'));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'not found' }));
    });

    await new Promise<void>((resolve) => {
      upstreamServer.listen(0, '127.0.0.1', () => resolve());
    });
    const upstreamAddr = upstreamServer.address();
    if (!upstreamAddr || typeof upstreamAddr === 'string') {
      throw new Error('Expected upstream TCP address');
    }

    const imBridge = new LocalImBridgeService({
      enabled: true,
      url: `http://127.0.0.1:${upstreamAddr.port}`,
      loadToken: async () => imToken,
    });

    const server = new MobileCompanionServer({
      userDataPath: dir,
      enabled: true,
      port: 0,
      allowLoopbackForTest: true,
      resolveClientIp: () => '100.64.2.5',
      resolveBindHost: async () => '127.0.0.1',
      slackInboxService: slackService,
      localImBridge: imBridge,
      getAgyConfig: () => ({ model: 'gemini-4-hydrogen', effort: 'low' }),
      updateAgyConfig: async (input) => input,
      getSyncHours: () => 24,
      getCounts: () => stub.getCounts(),
    });

    try {
      const status = await server.start();
      expect(status.running).toBe(true);
      const pair = await server.createPairingSession();
      expect(pair.ok).toBe(true);
      if (!pair.ok) throw new Error('expected pair ok');
      const pairRes = await sendHttpRequest({
        port: status.port,
        method: 'POST',
        path: '/api/v1/pair',
        body: { code: pair.pairing.code, deviceName: 'IM Test Phone' },
      });
      expect(pairRes.status).toBe(200);
      const { deviceToken: token } = PairSuccessBodySchema.parse(pairRes.body);

      // 1. Allowlisted GET /api/v1/im/status & /api/v1/im/chats
      const imStatusRes = await sendHttpRequest({
        port: status.port,
        method: 'GET',
        path: '/api/v1/im/status',
        token,
      });
      expect(imStatusRes.status).toBe(200);
      expect((imStatusRes.body as Record<string, unknown>).latestPts).toBe(7);

      const chatsRes = await sendHttpRequest({
        port: status.port,
        method: 'GET',
        path: '/api/v1/im/chats?folder=all',
        token,
      });
      expect(chatsRes.status).toBe(200);
      expect(((chatsRes.body as Record<string, unknown>).chats as unknown[]).length).toBe(1);

      // 2. Validated action route with encoded chatId (`assistant:main`) including unified_approval & 423 propagation
      const actionRes = await sendHttpRequest({
        port: status.port,
        method: 'POST',
        path: '/api/v1/im/chats/assistant%3Amain/actions',
        token,
        body: { type: 'approval', approved: true },
      });
      expect(actionRes.status).toBe(200);

      const unifiedActionRes = await sendHttpRequest({
        port: status.port,
        method: 'POST',
        path: '/api/v1/im/chats/assistant%3Amain/actions',
        token,
        body: {
          type: 'unified_approval',
          approvalId: 'apr_mobile_1',
          decision: 'save_draft',
          messageId: 'msg-1',
        },
      });
      expect(unifiedActionRes.status).toBe(200);
      expect(lastUpstreamActionBody).toEqual({
        type: 'unified_approval',
        approvalId: 'apr_mobile_1',
        decision: 'save_draft',
        messageId: 'msg-1',
      });

      const killSwitchRes = await sendHttpRequest({
        port: status.port,
        method: 'POST',
        path: '/api/v1/im/chats/assistant%3Amain/actions',
        token,
        body: {
          type: 'unified_approval',
          approvalId: 'apr_locked',
          decision: 'approve',
        },
      });
      expect(killSwitchRes.status).toBe(423);
      expect(killSwitchRes.body).toMatchObject({
        ok: false,
        error: 'im_bridge_error',
        code: 'KILL_SWITCH',
      });

      // 2b. Allowlisted POST /api/v1/im/read-all forwards cleanly & rejects invalid folder
      const readAllRes = await sendHttpRequest({
        port: status.port,
        method: 'POST',
        path: '/api/v1/im/read-all',
        token,
        body: { folder: 'topics' },
      });
      expect(readAllRes.status).toBe(200);
      expect(readAllRes.body).toMatchObject({ ok: true, markedCount: 2, unreadTotal: 0, pts: 9 });
      expect(lastUpstreamReadAllBody).toEqual({ folder: 'topics' });

      const readAllEmptyRes = await sendHttpRequest({
        port: status.port,
        method: 'POST',
        path: '/api/v1/im/read-all',
        token,
      });
      expect(readAllEmptyRes.status).toBe(200);
      expect(lastUpstreamReadAllBody).toEqual({});

      const readAllBadRes = await sendHttpRequest({
        port: status.port,
        method: 'POST',
        path: '/api/v1/im/read-all',
        token,
        body: { folder: 'invalid_folder' },
      });
      expect(readAllBadRes.status).toBe(400);

      // 3. Binary attachment upload + download with X-Content-Type-Options: nosniff
      const uploadRes = await sendHttpRequest({
        port: status.port,
        method: 'POST',
        path: '/api/v1/im/attachments',
        token,
        rawBody: Buffer.from([0x89, 0x50, 0x4e]),
        headers: {
          'Content-Type': 'image/png',
          'X-Filename': 'pic.png',
        },
      });
      expect(uploadRes.status).toBe(200);

      const downloadRes = await sendHttpRequest({
        port: status.port,
        method: 'GET',
        path: '/api/v1/im/attachments/att-77',
        token,
      });
      expect(downloadRes.status).toBe(200);
      expect(downloadRes.headers['x-content-type-options']).toBe('nosniff');
      expect(downloadRes.headers['content-security-policy']).toBe('sandbox');
      expect(downloadRes.rawBuffer).toEqual(Buffer.from([0x89, 0x50, 0x4e]));

      // Unsafe SVG/HTML MIME downgraded to application/octet-stream + CSP sandbox
      const svgDownloadRes = await sendHttpRequest({
        port: status.port,
        method: 'GET',
        path: '/api/v1/im/attachments/att-svg',
        token,
      });
      expect(svgDownloadRes.status).toBe(200);
      expect(svgDownloadRes.headers['content-type']).toBe('application/octet-stream');
      expect(svgDownloadRes.headers['content-security-policy']).toBe('sandbox');
      expect(svgDownloadRes.headers['x-content-type-options']).toBe('nosniff');

      // Upstream IM 401/403 mapped to 502 im_upstream_auth_failed (never 401 device-revoked)
      rejectUpstreamAuth = true;
      const upstreamAuthChats = await sendHttpRequest({
        port: status.port,
        method: 'GET',
        path: '/api/v1/im/chats?folder=all',
        token,
      });
      expect(upstreamAuthChats.status).toBe(502);
      expect(upstreamAuthChats.body).toMatchObject({
        ok: false,
        error: 'im_upstream_auth_failed',
      });
      const upstreamAuthAtt = await sendHttpRequest({
        port: status.port,
        method: 'GET',
        path: '/api/v1/im/attachments/att-77',
        token,
      });
      expect(upstreamAuthAtt.status).toBe(502);
      expect(upstreamAuthAtt.body).toMatchObject({
        ok: false,
        error: 'im_upstream_auth_failed',
      });
      rejectUpstreamAuth = false;

      // 4. Fail-closed: reject unknown /api/v1/im/* path (no blind proxy!), traversal ID, and >16 MiB attachment
      const unknownRoute = await sendHttpRequest({
        port: status.port,
        method: 'GET',
        path: '/api/v1/im/admin/secrets',
        token,
      });
      expect(unknownRoute.status).toBe(404);

      const traversalRes = await sendHttpRequest({
        port: status.port,
        method: 'GET',
        path: '/api/v1/im/attachments/..%2F..%2Fetc%2Fpasswd',
        token,
      });
      expect(traversalRes.status).toBe(400);

      const tooLargeStatus = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          {
            host: '127.0.0.1',
            port: status.port,
            method: 'POST',
            path: '/api/v1/im/attachments',
            agent: false,
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/octet-stream',
              'X-Filename': 'huge.bin',
              'Content-Length': LOCAL_IM_MAX_ATTACHMENT_BYTES + 1,
            },
          },
          (res) => {
            res.resume();
            res.on('end', () => {
              if (!req.destroyed) req.destroy();
              resolve(res.statusCode ?? 0);
            });
          },
        );
        req.on('error', (err: NodeJS.ErrnoException) => {
          if (err.code !== 'EPIPE' && err.code !== 'ECONNRESET') {
            reject(err);
          }
        });
        req.on('socket', (socket) => {
          socket.on('error', () => undefined);
        });
        req.write(Buffer.alloc(64 * 1024));
      });
      expect(tooLargeStatus).toBe(413);

      // 5. SSE mux: im_pts / im_stream / im_status delivered on /api/v1/bridge/events, NEVER on /api/v1/slack/events, and im_navigate excluded
      const slackSse = await openSseConnection(status.port, token, '/api/v1/slack/events');
      const bridgeSse = await openSseConnection(status.port, token, '/api/v1/bridge/events');

      server.broadcastImEvent({
        type: 'im_navigate',
        chatId: 'assistant:main',
      });
      server.broadcastImEvent({
        type: 'im_stream',
        frame: {
          chatId: 'assistant:main',
          messageId: 'm-99',
          textMd: 'IM_STREAM_DELTA',
          status: 'streaming',
        },
      });
      server.broadcastImEvent({
        type: 'im_pts',
        event: {
          pts: 9,
          eventType: 'message_created',
          chatId: 'assistant:main',
          payload: { preview: 'IM_PTS_PAYLOAD' },
        },
      });
      server.broadcastSlackEvent({
        type: 'todos_updated',
        counts: { pending: 0, snoozed: 0, replied: 0, done: 0, ignored: 0, total: 0 },
      });

      await bridgeSse.waitForText('IM_PTS_PAYLOAD');
      await slackSse.waitForText('"type":"todos_updated"');
      const bridgeText = bridgeSse.chunks.join('');
      const slackText = slackSse.chunks.join('');
      expect(bridgeText).toContain('event: im_stream');
      expect(bridgeText).toContain('IM_STREAM_DELTA');
      expect(bridgeText).toContain('event: im_pts');
      expect(bridgeText).not.toContain('im_navigate');
      expect(slackText).not.toContain('IM_STREAM_DELTA');
      expect(slackText).not.toContain('IM_PTS_PAYLOAD');

      slackSse.close();
      bridgeSse.close();
    } finally {
      imBridge.dispose();
      await server.dispose();
      await new Promise<void>((resolve) => {
        upstreamServer.close(() => resolve());
        if (typeof upstreamServer.closeAllConnections === 'function') {
          upstreamServer.closeAllConnections();
        }
      });
    }
  });

  it('evicts backpressured SSE clients after 2 consecutive writableNeedDrain ticks, drains dropStore on dispose, and keeps IM proxy response error listener alive during slow mobile drain', async () => {
    const dir = await makeTempDir();
    const { server } = createHarness(dir, {
      sseHeartbeatMs: 35,
    });
    const status = await server.setEnabled(true);
    const pair = await server.createPairingSession();
    if (!pair.ok) throw new Error('pair failed');
    const dev = PairSuccessBodySchema.parse(
      (
        await sendHttpRequest({
          port: status.port,
          method: 'POST',
          path: '/api/v1/pair',
          body: { code: pair.pairing.code, deviceName: 'Slow Phone' },
        })
      ).body,
    );

    const sse = await openSseConnection(status.port, dev.deviceToken);
    sseConns.push(sse);
    await sse.waitForText(': connected');
    expect(server.getStatus().connectedClients).toBe(1);

    // Simulate a half-open / backpressured socket whose ServerResponse stays in writableNeedDrain=true
    const internalClients = (
      server as unknown as {
        sseClients: Map<string, { res: ServerResponse; consecutiveDrainTicks: number }>;
      }
    ).sseClients;
    const entry = Array.from(internalClients.values())[0];
    expect(entry).toBeDefined();
    Object.defineProperty(entry!.res, 'writableNeedDrain', {
      configurable: true,
      get: () => true,
    });

    // Heartbeat fires every 35ms -> after 2 consecutive ticks, client is evicted automatically
    await sse.waitForClose(2_000);
    expect(server.getStatus().connectedClients).toBe(0);

    // Verify MobileDropStore.drainWrites() settles cleanly and server.dispose() awaits it
    const { MobileDropStore } = await import('./mobile-drop-store');
    const dropStore = new MobileDropStore({ storageDir: join(dir, 'drops') });
    await dropStore.createTextDrop({ direction: 'mobile_to_mac', text: 'hello mobile' });
    await dropStore.drainWrites();
    expect(dropStore.listItems().length).toBeGreaterThanOrEqual(1);

    // Verify IM attachment proxy keeps res 'error' listener attached after upstream completes while res is still draining
    const { EventEmitter } = await import('node:events');
    const { PassThrough } = await import('node:stream');
    const { handleMobileCompanionImRequest } = await import('./mobile-companion-im-proxy');

    const upstreamStream = new PassThrough() as PassThrough & { complete: boolean };
    upstreamStream.complete = false;

    let resFinishedOrClosed = false;
    const fakeRes = new EventEmitter() as unknown as ServerResponse;
    Object.assign(fakeRes, {
      writableEnded: false,
      writableFinished: false,
      destroyed: false,
      headersSent: false,
      writeHead: vi.fn(() => fakeRes),
      write: vi.fn(() => false), // backpressure!
      end: vi.fn(() => {
        (fakeRes as unknown as { writableEnded: boolean }).writableEnded = true;
      }),
      destroy: vi.fn(() => {
        (fakeRes as unknown as { destroyed: boolean }).destroyed = true;
        fakeRes.emit('close');
      }),
    });
    const fakeReq = new EventEmitter() as unknown as IncomingMessage;
    Object.assign(fakeReq, { headers: {}, resume: vi.fn() });

    const proxyPromise = handleMobileCompanionImRequest(
      {
        getBridge: () =>
          ({
            getStatus: () => ({ connected: true, enabled: true, url: 'http://127.0.0.1:3890', hasToken: true, version: null, latestPts: 1, unreadTotal: 0, activeRunsCount: 0, error: null }),
            refreshStatus: vi.fn(),
            listChats: vi.fn(),
            createChat: vi.fn(),
            patchChat: vi.fn(),
            deleteChat: vi.fn(),
            listTopics: vi.fn(),
            createTopic: vi.fn(),
            patchTopic: vi.fn(),
            getSession: vi.fn(),
            getMessages: vi.fn(),
            sendMessage: vi.fn(),
            sendAction: vi.fn(),
            markRead: vi.fn(),
            saveDraft: vi.fn(),
            uploadAttachment: vi.fn(),
            uploadAttachmentBuffer: vi.fn(),
            downloadAttachment: vi.fn(),
            openAttachmentStream: vi.fn(async () => ({
              ok: true as const,
              stream: upstreamStream as unknown as IncomingMessage,
              mimeType: 'image/png',
              name: 'pic.png',
              contentLength: 10,
              abort: () => upstreamStream.destroy(),
            })),
            search: vi.fn(),
            sync: vi.fn(),
            getChannelFeed: vi.fn(),
            runChannelAction: vi.fn(),
          }),
        sendJson: vi.fn(),
        decodeRouteSegment: (raw: string) => decodeURIComponent(raw).trim() || null,
        parseNonNegativeIntQuery: () => null,
        readJsonBodyOrRespond: vi.fn(),
        readRawBodyWithLimit: vi.fn(),
        isPayloadTooLargeError: () => false,
      },
      fakeReq,
      fakeRes,
      'GET',
      '/api/v1/im/attachments/att-1',
      new URL('http://100.64.0.1:19488/api/v1/im/attachments/att-1'),
    );

    await new Promise((r) => setTimeout(r, 15));
    // Upstream finishes cleanly and emits 'close' BEFORE downstream res finishes draining
    upstreamStream.complete = true;
    upstreamStream.end(Buffer.from('0123456789'));
    upstreamStream.emit('close');
    await new Promise((r) => setTimeout(r, 15));

    // res MUST still have an 'error' listener attached until res finishes/closes!
    expect(fakeRes.listenerCount('error')).toBeGreaterThan(0);
    // Emitting downstream socket error during slow drain must NOT throw uncaught error
    expect(() => fakeRes.emit('error', new Error('EPIPE slow mobile drain'))).not.toThrow();
    resFinishedOrClosed = true;
    await proxyPromise;
    expect(resFinishedOrClosed).toBe(true);
  });

  it('backs off idle clipboard polling after 15 unchanged ticks and immediately resets on change', async () => {
    const dir = await makeTempDir();
    let clipText = 'steady-text';
    let tokenProbes = 0;

    const clipboardAdapter: BridgeClipboardAdapter = {
      getChangeToken: () => {
        tokenProbes += 1;
        return `tok:${clipText}`;
      },
      readText: () => clipText,
      writeText: (text: string) => {
        clipText = text;
      },
      readImage: () => null,
      writeImage: () => ({ ok: false, message: 'unsupported' }),
    };

    const { server } = createHarness(dir, {
      clipboardAdapter,
      clipboardPollIntervalMs: 12,
    });
    const status = await server.setEnabled(true);
    const pair = await server.createPairingSession();
    if (!pair.ok) throw new Error('expected pairing ok');
    const pairRes = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/pair',
      body: { code: pair.pairing.code, deviceName: 'Backoff Phone' },
    });
    const { deviceToken: token } = PairSuccessBodySchema.parse(pairRes.body);

    const sse = await openSseConnection(status.port, token, '/api/v1/bridge/events');
    sseConns.push(sse);
    await sse.waitForText(': connected');

    // Let 15+ unchanged ticks elapse (~240ms at 12ms/tick) so backoff (3x = 36ms) kicks in
    await new Promise((r) => setTimeout(r, 260));
    const probesBeforeIdleWindow = tokenProbes;
    await new Promise((r) => setTimeout(r, 140));
    const idleWindowProbes = tokenProbes - probesBeforeIdleWindow;
    // At backed-off 36ms interval, 140ms allows ~3-4 probes (well below ~11 probes at 12ms)
    expect(idleWindowProbes).toBeGreaterThanOrEqual(2);
    expect(idleWindowProbes).toBeLessThanOrEqual(6);

    // Changing clipboard immediately wakes fast polling and broadcasts change
    clipText = 'woke-up-clipboard';
    await sse.waitForText('woke-up-clipboard');
    const probesAfterWake = tokenProbes;
    await new Promise((r) => setTimeout(r, 120));
    const fastWindowProbes = tokenProbes - probesAfterWake;
    expect(fastWindowProbes).toBeGreaterThan(idleWindowProbes);
  });

  it('serves GET /api/v1/vault, POST /api/v1/vault/sync (adopt, LWW, 409 mismatch, replace, epoch stale), SSE vault_updated, and suppresses concealed vault clipboard sync', async () => {
    const dir = await makeTempDir();
    const mobileDir = await makeTempDir();
    const otherDir = await makeTempDir();
    let clock = 1_700_005_000_000;
    let clipText = 'initial-normal-text';

    const clipboardAdapter: BridgeClipboardAdapter = {
      getChangeToken: () => `tok:${clipText}`,
      readText: () => clipText,
      writeText: (text: string) => {
        clipText = text;
      },
      readImage: () => null,
      writeImage: () => ({ ok: false, message: 'unsupported' }),
    };

    let companionRef: MobileCompanionServer | null = null;
    const desktopVault = new PasswordVaultService({
      userDataPath: dir,
      minIterationsForTest: 1000,
      defaultIterations: 1000,
      now: () => clock,
      clipboard: {
        readText: () => clipText,
        writeText: (text: string) => {
          clipText = text;
        },
        clear: () => {
          clipText = '';
        },
      },
      onVaultUpdated: (meta) => {
        companionRef?.broadcastVaultUpdated(meta);
      },
    });
    const mobileVault = new PasswordVaultService({
      userDataPath: mobileDir,
      minIterationsForTest: 1000,
      defaultIterations: 1000,
      now: () => clock,
    });
    const otherVault = new PasswordVaultService({
      userDataPath: otherDir,
      minIterationsForTest: 1000,
      defaultIterations: 1000,
      now: () => clock,
    });

    try {
      const { server } = createHarness(dir, {
        passwordVault: desktopVault,
        clipboardAdapter,
        clipboardPollIntervalMs: 15,
      });
      companionRef = server;

      const status = await server.setEnabled(true);
      const pair = await server.createPairingSession();
      if (!pair.ok) throw new Error('expected pairing ok');
      const pairRes = await sendHttpRequest({
        port: status.port,
        method: 'POST',
        path: '/api/v1/pair',
        body: { code: pair.pairing.code, deviceName: 'Vault Phone' },
      });
      const { deviceToken: token } = PairSuccessBodySchema.parse(pairRes.body);

      const bridgeSse = await openSseConnection(status.port, token, '/api/v1/bridge/events');
      const slackSse = await openSseConnection(status.port, token, '/api/v1/slack/events');
      sseConns.push(bridgeSse, slackSse);
      await bridgeSse.waitForText(': connected');
      await slackSse.waitForText(': connected');

      // 1. Unauthenticated GET /api/v1/vault is rejected with 401
      const unauthRes = await sendHttpRequest({
        port: status.port,
        method: 'GET',
        path: '/api/v1/vault',
      });
      expect(unauthRes.status).toBe(401);

      // 2. Authenticated GET /api/v1/vault before init returns available: false
      const emptyGet = await sendHttpRequest({
        port: status.port,
        method: 'GET',
        path: '/api/v1/vault',
        token,
      });
      expect(emptyGet.status).toBe(200);
      expect(emptyGet.body).toEqual({ ok: true, available: false, envelope: null });

      // 3. Mobile creates vault + entry and pushes to empty desktop -> adopt + SSE vault_updated!
      await mobileVault.createVault({ masterPassword: 'Sync-Master-Password!' });
      clock += 100;
      await mobileVault.upsertEntry({
        id: 'entry-m1',
        title: 'Mobile Box',
        category: 'ssh',
        username: 'ubuntu',
        password: 'Mobile-Secret-Value-1!',
      });

      const offsetBeforeAdopt = bridgeSse.chunks.join('').length;
      const adoptSync = await sendHttpRequest({
        port: status.port,
        method: 'POST',
        path: '/api/v1/vault/sync',
        token,
        body: { envelope: mobileVault.getEnvelope() },
      });
      expect(adoptSync.status).toBe(200);
      const adoptBody = z
        .object({
          ok: z.literal(true),
          merged: z.boolean(),
          replaced: z.boolean(),
          envelope: z.object({
            vaultId: z.string(),
            keyEpoch: z.number(),
            revision: z.number(),
            entries: z.array(z.unknown()),
          }),
        })
        .parse(adoptSync.body);
      expect(adoptBody.merged).toBe(true);
      expect(adoptBody.replaced).toBe(false);
      expect(adoptBody.envelope.entries).toHaveLength(1);

      await bridgeSse.waitForText('event: vault_updated');
      const vaultSseChunk = bridgeSse.chunks.join('').slice(offsetBeforeAdopt);
      expect(vaultSseChunk).toContain('event: vault_updated');
      expect(vaultSseChunk).toContain(adoptBody.envelope.vaultId);
      // Zero plaintext secrets in SSE payload, and never duplicated to legacy /api/v1/slack/events
      expect(vaultSseChunk).not.toContain('Mobile-Secret-Value-1!');
      expect(slackSse.chunks.join('')).not.toContain('vault_updated');

      // 4. Desktop adds entry-d1 while mobile adds entry-m2 -> LWW merge via /api/v1/vault/sync
      await desktopVault.unlockWithPassword('Sync-Master-Password!');
      clock += 100;
      await desktopVault.upsertEntry({
        id: 'entry-d1',
        title: 'Desktop Lock',
        category: 'system_login',
        username: 'lu',
        password: 'Desktop-Lock-Secret-2!',
      });
      clock += 100;
      await mobileVault.upsertEntry({
        id: 'entry-m2',
        title: 'Mobile Sudo',
        category: 'sudo',
        username: 'root',
        password: 'Mobile-Sudo-Secret-3!',
      });

      const lwwSync = await sendHttpRequest({
        port: status.port,
        method: 'POST',
        path: '/api/v1/vault/sync',
        token,
        body: { envelope: mobileVault.getEnvelope() },
      });
      expect(lwwSync.status).toBe(200);
      const lwwBody = z
        .object({
          ok: z.literal(true),
          merged: z.literal(true),
          replaced: z.literal(false),
          envelope: z.object({ entries: z.array(z.unknown()), revision: z.number() }),
        })
        .parse(lwwSync.body);
      expect(lwwBody.envelope.entries).toHaveLength(3);

      // 5. Desktop rotates master password (keyEpoch = 2) -> stale mobile envelope (keyEpoch = 1) gets 409!
      const staleMobileEnv = mobileVault.getEnvelope();
      await desktopVault.changeMasterPassword('Sync-Master-Password!', 'Rotated-Master-2026!');
      const staleSync = await sendHttpRequest({
        port: status.port,
        method: 'POST',
        path: '/api/v1/vault/sync',
        token,
        body: { envelope: staleMobileEnv },
      });
      expect(staleSync.status).toBe(409);
      const staleBody = z
        .object({
          ok: z.literal(false),
          error: z.literal('vault_key_epoch_stale'),
          conflict: z.literal('vault_key_epoch_stale'),
          envelope: z.object({ keyEpoch: z.literal(2) }),
        })
        .parse(staleSync.body);
      expect(staleBody.envelope.keyEpoch).toBe(2);

      // 6. Different vaultId gets 409 vault_id_mismatch; replace: true succeeds with 200
      await otherVault.createVault({ masterPassword: 'Another-Vault-Password!' });
      const mismatchSync = await sendHttpRequest({
        port: status.port,
        method: 'POST',
        path: '/api/v1/vault/sync',
        token,
        body: { envelope: otherVault.getEnvelope() },
      });
      expect(mismatchSync.status).toBe(409);
      const mismatchBody = z
        .object({
          ok: z.literal(false),
          error: z.literal('vault_id_mismatch'),
          conflict: z.literal('vault_id_mismatch'),
          remoteVaultId: z.string(),
          remoteKeyEpoch: z.literal(2),
        })
        .parse(mismatchSync.body);
      expect(mismatchBody.remoteVaultId).toBe(desktopVault.getStatus().vaultId);

      const replaceSync = await sendHttpRequest({
        port: status.port,
        method: 'POST',
        path: '/api/v1/vault/sync',
        token,
        body: { envelope: otherVault.getEnvelope(), replace: true },
      });
      expect(replaceSync.status).toBe(200);
      const replaceBody = z
        .object({
          ok: z.literal(true),
          replaced: z.literal(true),
          envelope: z.object({ vaultId: z.string() }),
        })
        .parse(replaceSync.body);
      expect(replaceBody.envelope.vaultId).toBe(otherVault.getStatus().vaultId);

      // 7. Concealed password copied on desktop MUST NOT leak via GET /api/v1/bridge/clipboard or SSE
      desktopVault.copySecretWithAutoClear('Never-Sync-This-Secret-999!', 30_000);
      await new Promise((r) => setTimeout(r, 60));
      const clipRes = await sendHttpRequest({
        port: status.port,
        method: 'GET',
        path: '/api/v1/bridge/clipboard',
        token,
      });
      expect(clipRes.status).toBe(200);
      expect(clipRes.rawText).not.toContain('Never-Sync-This-Secret-999!');
      expect(bridgeSse.chunks.join('')).not.toContain('Never-Sync-This-Secret-999!');

      // 8. Ephemeral QR unlock handoff claim over Companion REST:
      //    requires paired auth (401 without token), serves wrapped key ONCE (200), then burns (410)
      await desktopVault.unlockWithPassword('Another-Vault-Password!');
      const handoff = desktopVault.createUnlockHandoff(60_000);

      const unauthClaim = await sendHttpRequest({
        port: status.port,
        method: 'POST',
        path: '/api/v1/vault/handoff/claim',
        body: { sessionId: handoff.sessionId },
      });
      expect(unauthClaim.status).toBe(401);

      const claimRes = await sendHttpRequest({
        port: status.port,
        method: 'POST',
        path: '/api/v1/vault/handoff/claim',
        token,
        body: { sessionId: handoff.sessionId },
      });
      expect(claimRes.status).toBe(200);
      const claimBody = z
        .object({
          ok: z.literal(true),
          vaultId: z.string(),
          keyEpoch: z.number().int(),
          iv: z.string().min(1),
          ciphertext: z.string().min(1),
          envelope: z.object({ vaultId: z.string() }),
        })
        .parse(claimRes.body);
      expect(claimBody.vaultId).toBe(handoff.vaultId);
      expect(claimBody.envelope.vaultId).toBe(handoff.vaultId);

      // Replaying the same sessionId fails closed with HTTP 410
      const replayRes = await sendHttpRequest({
        port: status.port,
        method: 'POST',
        path: '/api/v1/vault/handoff/claim',
        token,
        body: { sessionId: handoff.sessionId },
      });
      expect(replayRes.status).toBe(410);
    } finally {
      desktopVault.dispose();
      mobileVault.dispose();
      otherVault.dispose();
      await Promise.all([
        desktopVault.drainWrites(),
        mobileVault.drainWrites(),
        otherVault.drainWrites(),
      ]);
    }
  });

  it('proxies POST /api/v1/im/slack/handoff and GET /api/v1/im/slack/managed-channels with token auth and Zod validation', async () => {
    const dir = await makeTempDir();
    const seenRequests: Array<{ method: string; url: string; body?: unknown }> = [];

    const upstreamServer = createServer((req, res) => {
      const reqUrl = req.url ?? '/';
      if (reqUrl === '/api/im/v1/slack/managed-channels' && req.method === 'GET') {
        seenRequests.push({ method: 'GET', url: reqUrl });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            channels: [
              {
                channelId: 'C_MANAGED_1',
                reason: 'engineering_handoff',
                sourceId: 'repo-demo',
                sourceName: 'demo/repo',
                suppressInboxNotifications: true,
              },
            ],
            updatedAt: '2026-12-25T08:00:00.000Z',
          }),
        );
        return;
      }
      if (reqUrl === '/api/im/v1/slack/handoff' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const parsedBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          seenRequests.push({ method: 'POST', url: reqUrl, body: parsedBody });
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              chatId: 'forum:engineering',
              topicId: 'topic-pr-77',
              messageId: 'msg-77',
              createdTopic: true,
            }),
          );
        });
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'not found' }));
    });

    await new Promise<void>((resolve) => {
      upstreamServer.listen(0, '127.0.0.1', () => resolve());
    });
    const upstreamAddr = upstreamServer.address();
    if (!upstreamAddr || typeof upstreamAddr === 'string') {
      throw new Error('Expected TCP address');
    }

    const imBridge = new LocalImBridgeService({
      enabled: true,
      url: `http://127.0.0.1:${upstreamAddr.port}`,
      loadToken: async () => 'upstream-im-token',
    });

    const { server } = createHarness(dir, { localImBridge: imBridge });
    try {
      const status = await server.setEnabled(true);
      const pair = await server.createPairingSession();
      if (!pair.ok) throw new Error('pair failed');
      const dev = PairSuccessBodySchema.parse(
        (
          await sendHttpRequest({
            port: status.port,
            method: 'POST',
            path: '/api/v1/pair',
            body: { code: pair.pairing.code, deviceName: 'Test Phone' },
          })
        ).body,
      );
      const token = dev.deviceToken;

      // 1. Unauthenticated access rejected with 401
      const unauth = await sendHttpRequest({
        port: status.port,
        method: 'GET',
        path: '/api/v1/im/slack/managed-channels',
      });
      expect(unauth.status).toBe(401);

      // 2. GET /api/v1/im/slack/managed-channels returns upstream list
      const managedRes = await sendHttpRequest({
        port: status.port,
        method: 'GET',
        path: '/api/v1/im/slack/managed-channels',
        token,
      });
      expect(managedRes.status).toBe(200);
      expect(managedRes.body).toMatchObject({
        ok: true,
        channels: [
          {
            channelId: 'C_MANAGED_1',
            reason: 'engineering_handoff',
            suppressInboxNotifications: true,
          },
        ],
      });

      // 3. Invalid handoff target fails closed with 400
      const badHandoff = await sendHttpRequest({
        port: status.port,
        method: 'POST',
        path: '/api/v1/im/slack/handoff',
        token,
        body: {
          target: 'invalid_target',
          channelId: 'C_MANAGED_1',
          channelName: 'eng',
          messageTs: '1700000100.000100',
          senderName: 'Alice',
          text: 'Check PR',
        },
      });
      expect(badHandoff.status).toBe(400);

      // 4. Valid POST /api/v1/im/slack/handoff proxies cleanly
      const goodHandoff = await sendHttpRequest({
        port: status.port,
        method: 'POST',
        path: '/api/v1/im/slack/handoff',
        token,
        body: {
          target: 'engineering',
          channelId: 'C_MANAGED_1',
          channelName: 'eng',
          messageTs: '1700000100.000100',
          senderName: 'Alice',
          text: 'Please review PR #77',
          autoRun: true,
        },
      });
      expect(goodHandoff.status).toBe(200);
      expect(goodHandoff.body).toEqual({
        ok: true,
        chatId: 'forum:engineering',
        topicId: 'topic-pr-77',
        messageId: 'msg-77',
        createdTopic: true,
      });
      expect(seenRequests.some((r) => r.url === '/api/im/v1/slack/handoff')).toBe(true);
    } finally {
      imBridge.dispose();
      await server.dispose();
      await new Promise<void>((resolve) => {
        upstreamServer.close(() => resolve());
        if (typeof upstreamServer.closeAllConnections === 'function') {
          upstreamServer.closeAllConnections();
        }
      });
    }
  });

  it('streams active_app_changed over /api/v1/bridge/events, exposes GET /api/v1/bridge/active-app, and updates on focus', async () => {
    const dir = await makeTempDir();
    let currentApp = {
      pid: 1001,
      bundleId: 'com.google.Chrome',
      appName: 'Google Chrome',
      windowTitle: '',
      updatedAt: 1700000100000,
    };

    const macWindowControl: MacWindowControlLike = {
      listWindows: vi.fn(async () => ({ apps: [], accessibilityGranted: false })),
      focusWindow: vi.fn(async () => {
        currentApp = {
          pid: 2002,
          bundleId: 'com.apple.Terminal',
          appName: 'Terminal',
          windowTitle: '',
          updatedAt: 1700000105000,
        };
        return {
          ok: true,
          focused: true,
          layoutApplied: false,
          accessibilityRequired: false,
        };
      }),
      getActiveApp: vi.fn(async () => ({ ...currentApp })),
    };

    const { server } = createHarness(dir, {
      macWindowControl,
      clipboardPollIntervalMs: 0,
      activeAppPollIntervalMs: 30,
    });

    const status = await server.setEnabled(true);
    const pair = await server.createPairingSession();
    expect(pair.ok).toBe(true);
    if (!pair.ok) return;

    const dev = JSON.parse(
      JSON.stringify(
        (
          await sendHttpRequest({
            port: status.port,
            method: 'POST',
            path: '/api/v1/pair',
            body: { code: pair.pairing.code, deviceName: 'ActiveApp Phone' },
          })
        ).body,
      ),
    );
    const token = dev.deviceToken;

    // 1. REST snapshot returns initial active app
    const snap = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/bridge/active-app',
      token,
    });
    expect(snap.status).toBe(200);
    expect(snap.body).toEqual({
      ok: true,
      app: {
        pid: 1001,
        bundleId: 'com.google.Chrome',
        appName: 'Google Chrome',
        windowTitle: '',
        updatedAt: 1700000100000,
      },
    });

    // 2. Bridge SSE receives initial active_app_changed; Slack SSE never receives it
    const bridgeSse = await openSseConnection(status.port, token, '/api/v1/bridge/events');
    const slackSse = await openSseConnection(status.port, token, '/api/v1/slack/events');
    try {
      await bridgeSse.waitForText('"type":"active_app_changed"');
      await bridgeSse.waitForText('"bundleId":"com.google.Chrome"');

      // 3. Switching foreground app pushes a single active_app_changed event
      currentApp = {
        pid: 1500,
        bundleId: 'com.mitchellh.ghostty',
        appName: 'Ghostty',
        windowTitle: '',
        updatedAt: 1700000102000,
      };
      await bridgeSse.waitForText('"bundleId":"com.mitchellh.ghostty"');

      // 4. Focusing a window triggers immediate active_app_changed refresh
      const focusRes = await sendHttpRequest({
        port: status.port,
        method: 'POST',
        path: '/api/v1/bridge/windows/focus',
        token,
        body: { bundleId: 'com.apple.Terminal', layout: 'none' },
      });
      expect(focusRes.status).toBe(200);
      await bridgeSse.waitForText('"bundleId":"com.apple.Terminal"');

      // Slack SSE channel must stay completely isolated from bridge active_app_changed
      expect(slackSse.chunks.join('')).not.toContain('active_app_changed');
    } finally {
      bridgeSse.close();
      slackSse.close();
    }
  });

  it('queues a follow-up active-app refresh when window focus races with an in-flight poll or delayed WindowServer activation', async () => {
    const dir = await makeTempDir();
    let currentApp = {
      pid: 1001,
      bundleId: 'com.google.Chrome',
      appName: 'Google Chrome',
      windowTitle: '',
      updatedAt: 1700000200000,
    };

    let releaseFirstPoll: (() => void) | null = null;
    let pollCallCount = 0;

    const macWindowControl: MacWindowControlLike = {
      listWindows: vi.fn(async () => ({ apps: [], accessibilityGranted: false })),
      focusWindow: vi.fn(async (input) => {
        if (input.bundleId === 'com.mitchellh.ghostty') {
          currentApp = {
            pid: 2101,
            bundleId: 'com.mitchellh.ghostty',
            appName: 'Ghostty',
            windowTitle: '',
            updatedAt: 1700000202000,
          };
        } else if (input.bundleId === 'com.apple.Terminal') {
          // Simulate macOS WindowServer flipping frontmost app 60ms after focusWindow returns
          setTimeout(() => {
            currentApp = {
              pid: 2102,
              bundleId: 'com.apple.Terminal',
              appName: 'Terminal',
              windowTitle: '',
              updatedAt: 1700000205000,
            };
          }, 60);
        }
        return {
          ok: true,
          focused: true,
          layoutApplied: false,
          accessibilityRequired: false,
        };
      }),
      getActiveApp: vi.fn(async () => {
        pollCallCount += 1;
        // Hold the initial SSE connect lookup open to force a concurrent race with focusWindow
        if (pollCallCount === 1) {
          const snapshotBeforeFocus = { ...currentApp };
          await new Promise<void>((resolve) => {
            releaseFirstPoll = resolve;
          });
          return snapshotBeforeFocus;
        }
        return { ...currentApp };
      }),
    };

    // Very slow background poll (10s) proves SSE updates come strictly from queued/post-focus refreshes
    const { server } = createHarness(dir, {
      macWindowControl,
      clipboardPollIntervalMs: 0,
      activeAppPollIntervalMs: 10_000,
    });

    const status = await server.setEnabled(true);
    const pair = await server.createPairingSession();
    expect(pair.ok).toBe(true);
    if (!pair.ok) return;

    const dev = JSON.parse(
      JSON.stringify(
        (
          await sendHttpRequest({
            port: status.port,
            method: 'POST',
            path: '/api/v1/pair',
            body: { code: pair.pairing.code, deviceName: 'RaceTest Phone' },
          })
        ).body,
      ),
    );
    const token = dev.deviceToken;

    const bridgeSse = await openSseConnection(status.port, token, '/api/v1/bridge/events');
    try {
      // Wait until initial getActiveApp() is genuinely in-flight
      const waitDeadline = Date.now() + 2000;
      while (releaseFirstPoll === null && Date.now() < waitDeadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(releaseFirstPoll).not.toBeNull();

      // Trigger focusWindow while poll #1 is still in-flight holding stale Chrome
      const focusGhostty = await sendHttpRequest({
        port: status.port,
        method: 'POST',
        path: '/api/v1/bridge/windows/focus',
        token,
        body: { bundleId: 'com.mitchellh.ghostty', layout: 'none' },
      });
      expect(focusGhostty.status).toBe(200);

      // Release stale poll #1 -> queued follow-up must immediately fetch & push Ghostty!
      releaseFirstPoll!();
      await bridgeSse.waitForText('"bundleId":"com.mitchellh.ghostty"');

      // Now trigger delayed WindowServer activation -> 180ms follow-up timer must catch Terminal
      const focusTerminal = await sendHttpRequest({
        port: status.port,
        method: 'POST',
        path: '/api/v1/bridge/windows/focus',
        token,
        body: { bundleId: 'com.apple.Terminal', layout: 'none' },
      });
      expect(focusTerminal.status).toBe(200);
      await bridgeSse.waitForText('"bundleId":"com.apple.Terminal"');
    } finally {
      bridgeSse.close();
    }
  });
});
