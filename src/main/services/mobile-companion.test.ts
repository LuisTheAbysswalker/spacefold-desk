import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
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
import { DatabaseSync } from 'node:sqlite';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import {
  AgyDirectoryListingSchema,
  AgySessionDetailSchema,
  AgyStatusSchema,
  LOCAL_IM_MAX_ATTACHMENT_BYTES,
  SlackActionResultSchema,
  SlackContextResultSchema,
  SlackListResultSchema,
  SlackReplyAssistResultSchema,
  type AgyEffortLevel,
  type MobileBridgePushEvent,
  type SlackPushEvent,
  type SlackSyncHours,
} from '../../shared/types';
import { AgyAcpBridgeService, type AcpChildProcessLike } from './agy-acp-bridge';
import { AgyDesktopHistoryService } from './agy-desktop-history';
import { LocalImBridgeService } from './local-im-bridge';
import { PasswordVaultService } from './password-vault';
import {
  SlackInboxService,
  type SlackInboxApiLike,
  type SlackInboxListenerLike,
} from '../slack/inbox-service';
import { SlackInboxStore } from '../slack/store';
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

    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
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

    req.on('error', reject);
    if (payload !== undefined) {
      req.write(payload);
    }
    req.end();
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

function createStubApi(overrides: Partial<SlackInboxApiLike> = {}): SlackInboxApiLike {
  return {
    getTodoContext: vi.fn(async () => ({
      ok: true as const,
      mode: 'thread' as const,
      messages: [
        {
          ts: '1700000100.000100',
          time: '10:00',
          senderName: 'Alice',
          text: 'Need review',
          isTarget: true,
        },
      ],
    })),
    postMessage: vi.fn(async () => ({ ok: true as const, ts: '1700000500.000100' })),
    addReaction: vi.fn(async () => ({ ok: true as const, alreadyReacted: false })),
    getFrequentReactions: vi.fn(async () => ({
      ok: true as const,
      reactions: [{ emoji: 'eyes', count: 12, source: 'frequent' as const }],
      customEmojis: {},
      fromCache: false,
      hasCustomEmojiImages: false,
      scannedItems: 12,
    })),
    syncUserDirectory: vi.fn(async () => ({ ok: true, count: 1 })),
    syncUserGroupsDirectory: vi.fn(async () => ({ ok: true, count: 0 })),
    ...overrides,
  };
}

function createStubListener(
  api: SlackInboxApiLike,
  store: SlackInboxStore,
  overrides: Partial<SlackInboxListenerLike> = {},
): SlackInboxListenerLike {
  return {
    getState: vi.fn(() => ({
      status: 'connected' as const,
      connectedSince: 1700000000000,
      userLabel: 'Lu',
      team: 'Spacefold',
      lastEventAt: 1700000100000,
    })),
    restart: vi.fn(async () => undefined),
    getApiClient: vi.fn(() => api),
    syncNow: vi.fn(async () => ({
      ok: true,
      insertedCount: 1,
      skippedRepliedCount: 0,
      autoResolvedCount: 0,
      counts: store.getCounts(),
    })),
    ...overrides,
  };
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
  const stores: SlackInboxStore[] = [];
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
    const store = new SlackInboxStore(':memory:');
    stores.push(store);
    const todo = store.insertTodoIfNew({
      source: 'mention',
      channelId: 'C100',
      channelName: '#eng',
      channelType: 'channel',
      messageTs: '1700000100.000100',
      threadTs: null,
      senderId: 'U_ALICE',
      senderName: 'Alice',
      text: '<@U_ME> please check',
      displayText: '<@U_ME|Lu> please check',
      permalink: 'https://example.slack.com/archives/C100/p1700000100000100',
      hasFiles: false,
      messageCreatedAt: 1700000100000,
    });

    const api = createStubApi();
    const listener = createStubListener(api, store);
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

    const slackInboxService = new SlackInboxService({
      store,
      listener,
      agyAssist: {
        assistReply: assistMock,
        cancelActive: cancelAssistMock,
      },
      getAgyConfig: () => agyConfig,
    });

    const server = new MobileCompanionServer({
      userDataPath: dir,
      port: 0,
      enabled: false,
      macName: 'Studio-Mac',
      resolveBindHost: async () => '127.0.0.1',
      slackInboxService,
      getAgyConfig: () => agyConfig,
      updateAgyConfig: async (input) => {
        agyConfig = { model: input.model, effort: input.effort };
        return agyConfig;
      },
      getSyncHours: () => syncHours,
      getCounts: () => store.getCounts(),
      allowLoopbackForTest: true,
      sseHeartbeatMs: 5000,
      ...overrides,
    });
    servers.push(server);

    return { server, store, todoId: todo.id, api, listener, assistMock, cancelAssistMock };
  }

  afterEach(async () => {
    while (sseConns.length > 0) {
      sseConns.pop()?.close();
    }
    while (servers.length > 0) {
      await servers.pop()?.dispose();
    }
    while (stores.length > 0) {
      stores.pop()?.close();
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

    // 5. POST /api/v1/slack/assist with summarize + tone + requestId (including >1500-char & >20-item context)
    const longContext = Array.from({ length: 25 }, (_, idx) => ({
      senderName: 'Alice',
      text: idx === 24 ? `Should we ship today? ${'z'.repeat(2400)}` : `ctx-${idx}`,
      isTarget: idx === 24,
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
    expect(forwardedCtx).toHaveLength(20);
    expect(forwardedCtx?.[19]?.text.length).toBe(1500);
    expect(forwardedCtx?.[19]?.isTarget).toBe(true);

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

  it('serves /api/v1/agy/* REST endpoints and forwards AGY SSE events over /api/v1/bridge/events', async () => {
    const dir = await makeTempDir();
    const agyBaseDir = join(dir, 'agy-home');
    const wsDir = join(dir, 'workspace-demo');
    await mkdir(agyBaseDir, { recursive: true });
    await mkdir(wsDir, { recursive: true });

    // Seed read-only desktop history fixture
    const desktopConvId = '99999999-9999-4999-8999-999999999999';
    const desktopDb = new DatabaseSync(join(agyBaseDir, 'conversation_summaries.db'));
    desktopDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '',
        preview TEXT NOT NULL DEFAULT '',
        step_count INTEGER NOT NULL DEFAULT 0,
        last_modified_time DATETIME NOT NULL,
        workspace_uris TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT '',
        parent_conversation_id TEXT NOT NULL DEFAULT ''
      );
    `);
    desktopDb
      .prepare(
        `INSERT INTO conversation_summaries (
          conversation_id, title, preview, step_count, last_modified_time,
          workspace_uris, status, parent_conversation_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, '')`,
      )
      .run(
        desktopConvId,
        'Desktop Debug Session',
        'Investigated bridge logs',
        2,
        '2026-12-07 09:00:00+00:00',
        JSON.stringify([pathToFileURL(wsDir).href]),
        'CASCADE_RUN_STATUS_IDLE',
      );
    desktopDb.close();

    const transcriptDir = join(agyBaseDir, 'brain', desktopConvId, '.system_generated', 'logs');
    await mkdir(transcriptDir, { recursive: true });
    await writeFile(
      join(transcriptDir, 'transcript.jsonl'),
      [
        JSON.stringify({
          step_index: 0,
          type: 'USER_INPUT',
          content: '<USER_REQUEST>Check bridge auth</USER_REQUEST><ADDITIONAL_METADATA>ts</ADDITIONAL_METADATA>',
        }),
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          content: 'Bridge auth verified.',
          thinking: 'Looking at bearer check.',
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    const desktopHistory = new AgyDesktopHistoryService({ baseDir: agyBaseDir });

    // Fake ACP child process wired into real AgyAcpBridgeService
    const WireObjSchema = z.record(z.string(), z.unknown());
    let createdCount = 0;
    const promptRpcRef: { current: { id: unknown; sessionId: string } | null } = { current: null };
    const acpChildRef: {
      current:
        | (EventEmitter & AcpChildProcessLike & { emitLine: (p: Record<string, unknown>) => void })
        | null;
    } = { current: null };
    const receivedPromptTexts: string[] = [];

    let serverRef: MobileCompanionServer | null = null;
    const acpBridge = new AgyAcpBridgeService({
      homeDir: wsDir,
      probeVersion: async () => '1.5.25',
      listDesktopWorkspaces: () => desktopHistory.listRecentWorkspaces(),
      onEvent: (event) => {
        serverRef?.broadcastAgyEvent(event);
      },
      spawnProcess: () => {
        const ee = new EventEmitter();
        const stdin = new PassThrough();
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        let lineBuf = '';
        const emitLine = (payload: Record<string, unknown>): void => {
          stdout.write(`${JSON.stringify(payload)}\n`);
        };
        stdin.on('data', (chunk: Buffer | string) => {
          lineBuf += chunk.toString();
          const lines = lineBuf.split(/\r?\n/);
          lineBuf = lines.pop() ?? '';
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            const parsed = WireObjSchema.parse(JSON.parse(trimmed));
            if (parsed.method === 'initialize') {
              emitLine({
                jsonrpc: '2.0',
                id: parsed.id,
                result: { protocolVersion: 1, agentInfo: { version: '1.5.25' } },
              });
            } else if (parsed.method === 'session/list') {
              emitLine({ jsonrpc: '2.0', id: parsed.id, result: { sessions: [] } });
            } else if (parsed.method === 'session/new') {
              createdCount += 1;
              emitLine({
                jsonrpc: '2.0',
                id: parsed.id,
                result: {
                  sessionId: `acp-sess-${createdCount}`,
                  models: {
                    currentModelId: 'gemini-4-neon-high',
                    availableModels: [{ modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' }],
                  },
                  modes: {
                    currentModeId: 'default',
                    availableModes: [
                      { id: 'default', name: 'Default', description: '' },
                      { id: 'auto', name: 'Auto', description: '' },
                    ],
                  },
                },
              });
            } else if (parsed.method === 'session/set_mode' || parsed.method === 'session/set_model') {
              emitLine({ jsonrpc: '2.0', id: parsed.id, result: {} });
            } else if (parsed.method === 'session/prompt') {
              const paramsObj = WireObjSchema.parse(parsed.params);
              const sid = String(paramsObj.sessionId ?? '');
              const blocks = Array.isArray(paramsObj.prompt) ? paramsObj.prompt : [];
              for (const b of blocks) {
                const blockObj = WireObjSchema.safeParse(b);
                if (blockObj.success && blockObj.data.type === 'text' && typeof blockObj.data.text === 'string') {
                  receivedPromptTexts.push(blockObj.data.text);
                }
              }
              promptRpcRef.current = { id: parsed.id, sessionId: sid };
            }
          }
        });
        const child = Object.assign(ee, {
          stdin,
          stdout,
          stderr,
          kill: () => true,
          emitLine,
        });
        acpChildRef.current = child;
        return child;
      },
    });

    const { server } = createHarness(dir, {
      agyAcpBridge: acpBridge,
      agyDesktopHistory: desktopHistory,
      agyFallbackHomeDir: wsDir,
      clipboardPollIntervalMs: 0,
    });
    serverRef = server;

    const status = await server.setEnabled(true);
    const pair = await server.createPairingSession();
    if (!pair.ok) throw new Error('expected pairing ok');
    const pairRes = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/pair',
      body: { code: pair.pairing.code, deviceName: 'AGY Phone' },
    });
    const { deviceToken: token } = PairSuccessBodySchema.parse(pairRes.body);

    // 1. All /api/v1/agy/* routes enforce Bearer auth
    for (const [method, path] of [
      ['GET', '/api/v1/agy/status'],
      ['GET', '/api/v1/agy/fs/dirs'],
      ['GET', '/api/v1/agy/sessions'],
      ['POST', '/api/v1/agy/sessions'],
      ['GET', `/api/v1/agy/desktop/${desktopConvId}/messages`],
    ] as const) {
      const unauth = await sendHttpRequest({ port: status.port, method, path });
      expect(unauth.status).toBe(401);
    }

    // 1b. GET /api/v1/agy/fs/dirs lists within home and blocks outside paths with 403
    const dirsRes = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/agy/fs/dirs',
      token,
    });
    expect(dirsRes.status).toBe(200);
    const parsedDirs = AgyDirectoryListingSchema.parse(dirsRes.body);
    expect(parsedDirs.parentPath).toBeNull();

    const outsideDirsRes = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: `/api/v1/agy/fs/dirs?path=${encodeURIComponent('/etc')}`,
      token,
    });
    expect(outsideDirsRes.status).toBe(403);

    // 2. GET /api/v1/agy/status
    const agyStatusRes = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/agy/status',
      token,
    });
    expect(agyStatusRes.status).toBe(200);
    const parsedAgyStatus = AgyStatusSchema.parse(agyStatusRes.body);
    expect(parsedAgyStatus.available).toBe(true);
    expect(parsedAgyStatus.version).toBe('1.5.25');
    expect(parsedAgyStatus.workspaces.some((w) => w.path === wsDir)).toBe(true);

    // 3. Non-prompt route keeps strict 256 KB body limit
    const oversizedCreate = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/agy/sessions',
      token,
      body: { cwd: wsDir, extra: 'x'.repeat(300 * 1024) },
    });
    expect(oversizedCreate.status).toBe(413);

    // 4. POST /api/v1/agy/sessions creates interactive ACP session
    const createRes = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/agy/sessions',
      token,
      body: { cwd: wsDir },
    });
    expect(createRes.status).toBe(200);
    const sessionDetail = AgySessionDetailSchema.parse(createRes.body);
    expect(sessionDetail.sessionId).toBe('acp-sess-1');

    // 5. Subscribe to existing /api/v1/bridge/events SSE stream
    const sse = await openSseConnection(status.port, token, '/api/v1/bridge/events');
    expect(sse.statusCode).toBe(200);

    // 6. POST /api/v1/agy/sessions/:id/prompt accepts > 256KB body (16MB cap) and enforces 409 busy guard
    const largeImageBase64 = Buffer.alloc(300 * 1024, 0xab).toString('base64');
    const promptRes = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: `/api/v1/agy/sessions/${sessionDetail.sessionId}/prompt`,
      token,
      body: {
        text: 'Analyze screenshot',
        images: [{ dataBase64: largeImageBase64, mimeType: 'image/png' }],
      },
    });
    expect(promptRes.status).toBe(200);

    const busyRes = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: `/api/v1/agy/sessions/${sessionDetail.sessionId}/prompt`,
      token,
      body: { text: 'Concurrent call' },
    });
    expect(busyRes.status).toBe(409);

    // Emit streaming delta + permission request -> delivered over /api/v1/bridge/events SSE!
    acpChildRef.current?.emitLine({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: sessionDetail.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Working on it...' },
        },
      },
    });
    await sse.waitForText('event: agy_message_delta');
    await sse.waitForText('Working on it...');

    acpChildRef.current?.emitLine({
      jsonrpc: '2.0',
      id: 'perm-http-1',
      method: 'session/request_permission',
      params: {
        sessionId: sessionDetail.sessionId,
        toolCall: { toolCallId: 'tc-http', name: 'bash', kind: 'execute', title: 'Run build' },
        options: [
          { optionId: 'allow-1', name: 'Allow', kind: 'allow_once' },
          { optionId: 'deny-1', name: 'Deny', kind: 'reject_once' },
        ],
      },
    });
    await sse.waitForText('event: agy_permission_requested');

    const detailDuringPerm = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: `/api/v1/agy/sessions/${sessionDetail.sessionId}`,
      token,
    });
    const parsedDuringPerm = AgySessionDetailSchema.parse(detailDuringPerm.body);
    const permId = parsedDuringPerm.pendingPermissions[0]?.permissionId;
    expect(permId).toBeTruthy();

    const permRespond = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: `/api/v1/agy/sessions/${sessionDetail.sessionId}/permissions/${permId}`,
      token,
      body: { decision: 'switch_auto' },
    });
    expect(permRespond.status).toBe(200);
    expect(permRespond.body).toMatchObject({ ok: true, decision: 'switch_auto', modeId: 'auto' });
    await sse.waitForText('event: agy_permission_resolved');

    // Finish turn -> agy_turn_finished SSE arrives
    if (promptRpcRef.current) {
      acpChildRef.current?.emitLine({
        jsonrpc: '2.0',
        id: promptRpcRef.current.id,
        result: { stopReason: 'end_turn' },
      });
    }
    await sse.waitForText('event: agy_turn_finished');

    // 7. GET /api/v1/agy/sessions returns interactive + desktop
    const sessionsRes = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/agy/sessions?source=all',
      token,
    });
    expect(sessionsRes.status).toBe(200);
    expect(sessionsRes.body).toMatchObject({
      ok: true,
      desktopTotal: 1,
    });

    // 8. GET /api/v1/agy/desktop/:id/messages & bad UUID guard
    const badDesktopRes = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/agy/desktop/not-a-uuid/messages',
      token,
    });
    expect(badDesktopRes.status).toBe(400);

    const desktopMsgsRes = await sendHttpRequest({
      port: status.port,
      method: 'GET',
      path: `/api/v1/agy/desktop/${desktopConvId}/messages?limit=10`,
      token,
    });
    expect(desktopMsgsRes.status).toBe(200);
    expect(desktopMsgsRes.body).toMatchObject({
      ok: true,
      conversationId: desktopConvId,
      hasMore: false,
    });

    // 9. POST /api/v1/agy/desktop/:id/fork creates new interactive session and sends handoff context
    const forkRes = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: `/api/v1/agy/desktop/${desktopConvId}/fork`,
      token,
      body: { prompt: 'Continue fixing SSE reconnect' },
    });
    expect(forkRes.status).toBe(200);
    expect(forkRes.body).toMatchObject({
      ok: true,
      sessionId: 'acp-sess-2',
      forkedFromConversationId: desktopConvId,
      initialPromptSent: true,
    });
    const lastForkPrompt = receivedPromptTexts[receivedPromptTexts.length - 1] ?? '';
    expect(lastForkPrompt).toContain('Desktop Debug Session');
    expect(lastForkPrompt).toContain('Continue fixing SSE reconnect');

    sse.close();
    acpBridge.dispose();
    await server.dispose();
  });

  it('enforces CSRF/Host/Content-Type guards, SSE channel filtering, GET /slack/todos/:id, Range 206, and clipboard token caching', async () => {
    const dir = await makeTempDir();
    const desktopBridgeEvents: MobileBridgePushEvent[] = [];
    let readImageCalls = 0;
    const pngFixture = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
    let clipToken = 'img-v1';

    const store = new SlackInboxStore(':memory:');
    const inserted = store.insertTodoIfNew({
      source: 'mention',
      channelId: 'C77',
      channelName: '#ops',
      channelType: 'channel',
      messageTs: '1700000077.000100',
      threadTs: null,
      senderId: 'U77',
      senderName: 'Grace',
      text: 'Check single todo endpoint',
      displayText: 'Check single todo endpoint',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: 1700000077000,
    });
    const stubApi = createStubApi();
    const slackService = new SlackInboxService({
      store,
      listener: createStubListener(stubApi, store),
    });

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
      getCounts: () => store.getCounts(),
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

    // 4. SSE channel filtering: /slack/events does NOT receive agy_*, /bridge/events receives both
    const slackSse = await openSseConnection(status.port, token, '/api/v1/slack/events');
    const bridgeSse = await openSseConnection(status.port, token, '/api/v1/bridge/events');
    expect(
      desktopBridgeEvents.some((e) => e.type === 'companion_status_changed' && e.connectedClients === 2),
    ).toBe(true);

    server.broadcastAgyEvent({
      type: 'agy_message_delta',
      sessionId: 's1',
      messageId: 'm1',
      role: 'assistant',
      channel: 'text',
      delta: 'ONLY_ON_BRIDGE',
      updatedAt: Date.now(),
    });
    server.broadcastSlackEvent({
      type: 'todos_updated',
      counts: { pending: 1, snoozed: 0, replied: 0, done: 0, ignored: 0, total: 1 },
    });

    await bridgeSse.waitForText('ONLY_ON_BRIDGE');
    await slackSse.waitForText('"type":"todos_updated"');
    expect(slackSse.chunks.join('')).not.toContain('ONLY_ON_BRIDGE');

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
    store.close();
  });

  it('exposes allowlisted /api/v1/im/* proxy routes, rejects unknown paths/traversal/oversized uploads, and muxes IM SSE onto /bridge/events only', async () => {
    const dir = await makeTempDir();
    const store = new SlackInboxStore(join(dir, 'im-proxy-slack.db'));
    const stubApi = createStubApi();
    const slackService = new SlackInboxService({
      store,
      listener: createStubListener(stubApi, store),
    });

    const imToken = 'agent-loopback-secret-42';
    let rejectUpstreamAuth = false;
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
        req.resume();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, pts: 8 }));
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
      getCounts: () => store.getCounts(),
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

      // 2. Validated action route with encoded chatId (`assistant:main`)
      const actionRes = await sendHttpRequest({
        port: status.port,
        method: 'POST',
        path: '/api/v1/im/chats/assistant%3Amain/actions',
        token,
        body: { type: 'approval', approved: true },
      });
      expect(actionRes.status).toBe(200);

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
      store.close();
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

  it('coalesces rapid agy_message_delta SSE bursts and strictly flushes before non-delta events and dispose', async () => {
    const dir = await makeTempDir();
    const { server } = createHarness(dir, {
      clipboardPollIntervalMs: 0,
      agyDeltaCoalesceMs: 60,
    });
    const status = await server.setEnabled(true);
    const pair = await server.createPairingSession();
    if (!pair.ok) throw new Error('expected pairing ok');
    const pairRes = await sendHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/pair',
      body: { code: pair.pairing.code, deviceName: 'Coalesce Phone' },
    });
    const { deviceToken: token } = PairSuccessBodySchema.parse(pairRes.body);

    const sse = await openSseConnection(status.port, token, '/api/v1/bridge/events');
    sseConns.push(sse);
    await sse.waitForText(': connected');

    const parseSseFrames = (raw: string): Array<{ event: string; data: Record<string, unknown> }> =>
      raw
        .split('\n\n')
        .map((block) => block.trim())
        .filter((block) => block.startsWith('event:'))
        .map((block) => {
          const lines = block.split('\n');
          const eventName = lines[0]!.replace(/^event:\s*/, '');
          const dataLine = lines.find((l) => l.startsWith('data:')) ?? 'data: {}';
          return {
            event: eventName,
            data: JSON.parse(dataLine.replace(/^data:\s*/, '')) as Record<string, unknown>,
          };
        });

    // 1. Burst of 8 rapid text deltas within <5ms coalesces into a single SSE frame
    const now = Date.now();
    const parts = ['Hel', 'lo', ', ', 'Sp', 'ace', 'fo', 'ld', '!'];
    for (let i = 0; i < parts.length; i += 1) {
      server.broadcastAgyEvent({
        type: 'agy_message_delta',
        sessionId: 'sess-c1',
        messageId: 'msg-1',
        role: 'assistant',
        channel: 'text',
        delta: parts[i]!,
        updatedAt: now + i,
      });
    }
    await sse.waitForText('Hello, Spacefold!');
    const framesAfterBurst1 = parseSseFrames(sse.chunks.join(''));
    expect(framesAfterBurst1).toHaveLength(1);
    expect(framesAfterBurst1[0]).toMatchObject({
      event: 'agy_message_delta',
      data: {
        sessionId: 'sess-c1',
        messageId: 'msg-1',
        channel: 'text',
        delta: 'Hello, Spacefold!',
      },
    });

    // 2. Thinking deltas -> text deltas -> agy_turn_finished sent synchronously MUST preserve exact order
    const offsetBeforeOrdered = sse.chunks.join('').length;
    server.broadcastAgyEvent({
      type: 'agy_message_delta',
      sessionId: 'sess-c1',
      messageId: 'msg-2',
      role: 'assistant',
      channel: 'thinking',
      delta: 'Step 1. ',
      updatedAt: now + 100,
    });
    server.broadcastAgyEvent({
      type: 'agy_message_delta',
      sessionId: 'sess-c1',
      messageId: 'msg-2',
      role: 'assistant',
      channel: 'thinking',
      delta: 'Step 2.',
      updatedAt: now + 101,
    });
    server.broadcastAgyEvent({
      type: 'agy_message_delta',
      sessionId: 'sess-c1',
      messageId: 'msg-2',
      role: 'assistant',
      channel: 'text',
      delta: 'Final ',
      updatedAt: now + 102,
    });
    server.broadcastAgyEvent({
      type: 'agy_message_delta',
      sessionId: 'sess-c1',
      messageId: 'msg-2',
      role: 'assistant',
      channel: 'text',
      delta: 'answer.',
      updatedAt: now + 103,
    });
    server.broadcastAgyEvent({
      type: 'agy_turn_finished',
      sessionId: 'sess-c1',
      sessionTitle: 'Coalesce test',
      messageId: 'msg-2',
      stopReason: 'end_turn',
      error: null,
      previewText: 'Final answer.',
      usage: null,
      activeCount: 0,
      waitingPermissionCount: 0,
      finishedAt: now + 104,
    });

    await sse.waitForText('event: agy_turn_finished');
    const orderedFrames = parseSseFrames(sse.chunks.join('').slice(offsetBeforeOrdered));
    expect(orderedFrames.map((f) => `${f.event}:${String(f.data.channel ?? '')}`)).toEqual([
      'agy_message_delta:thinking',
      'agy_message_delta:text',
      'agy_turn_finished:',
    ]);
    expect(orderedFrames[0]?.data.delta).toBe('Step 1. Step 2.');
    expect(orderedFrames[1]?.data.delta).toBe('Final answer.');

    // 3. Buffered delta flushes cleanly on dispose() with zero lost characters
    const offsetBeforeDispose = sse.chunks.join('').length;
    server.broadcastAgyEvent({
      type: 'agy_message_delta',
      sessionId: 'sess-c1',
      messageId: 'msg-3',
      role: 'assistant',
      channel: 'text',
      delta: 'flushed-on-dispose',
      updatedAt: now + 200,
    });
    await server.dispose();
    await new Promise((r) => setTimeout(r, 20));
    expect(sse.chunks.join('').slice(offsetBeforeDispose)).toContain('flushed-on-dispose');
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
});
