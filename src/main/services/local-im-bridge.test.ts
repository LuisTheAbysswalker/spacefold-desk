import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LOCAL_IM_MAX_ATTACHMENT_BYTES,
  LocalImBriefingProfileSchema,
  LocalImPatchChatBodySchema,
  validateLocalImUrl,
  type LocalImChat,
  type LocalImMessage,
  type LocalImPushEvent,
} from '../../shared/local-im-types';
import {
  createLocalImMediaProtocolHandler,
  LocalImBridgeService,
  type LocalImNotificationPayload,
} from './local-im-bridge';

function createSampleChat(overrides: Partial<LocalImChat> = {}): LocalImChat {
  return {
    id: 'assistant:main',
    kind: 'dm',
    title: '主助手',
    folder: 'chats',
    pinnedRank: 100,
    mutedUntil: null,
    unreadCount: 0,
    readSeq: 1,
    lastSeq: 1,
    isRunning: false,
    hasPendingApproval: false,
    createdAt: '2026-12-08T00:00:00Z',
    updatedAt: '2026-12-08T00:00:00Z',
    ...overrides,
  };
}

function createSampleMessage(overrides: Partial<LocalImMessage> = {}): LocalImMessage {
  return {
    id: 'msg-1',
    seq: 2,
    chatId: 'assistant:main',
    senderRole: 'assistant',
    senderName: '主助手',
    msgKind: 'text',
    textMd: '已完成代码重构，详情见 `src/app.ts`',
    attachments: [],
    reactionState: 'done',
    status: 'final',
    createdAt: '2026-12-08T00:01:00Z',
    ...overrides,
  };
}

function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3_000,
  intervalMs = 20,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const check = (): void => {
      if (predicate()) {
        resolve();
        return;
      }
      if (Date.now() - start >= timeoutMs) {
        reject(new Error('Timed out waiting for condition'));
        return;
      }
      setTimeout(check, intervalMs);
    };
    check();
  });
}

describe('validateLocalImUrl', () => {
  it('accepts strict loopback HTTP origins and normalizes trailing slash', () => {
    expect(validateLocalImUrl('http://127.0.0.1:3890')).toEqual({
      ok: true,
      normalizedUrl: 'http://127.0.0.1:3890',
    });
    expect(validateLocalImUrl('http://[::1]:3890/')).toEqual({
      ok: true,
      normalizedUrl: 'http://[::1]:3890',
    });
    expect(validateLocalImUrl('http://LOCALHOST:4001/')).toEqual({
      ok: true,
      normalizedUrl: 'http://localhost:4001',
    });
  });

  it('rejects non-loopback hosts, non-http schemes, credentials, paths, and ambiguous IP notations', () => {
    const invalidCases = [
      '',
      'https://127.0.0.1:3890',
      'ws://127.0.0.1:3890',
      'http://192.168.1.5:3890',
      'http://100.64.0.1:3890',
      'http://0.0.0.0:3890',
      'http://127.0.0.2:3890',
      'http://127.1:3890',
      'http://[::ffff:127.0.0.1]:3890',
      'http://localhost.evil.com:3890',
      'http://user:pass@127.0.0.1:3890',
      'http://127.0.0.1:3890/api/im/v1',
      'http://127.0.0.1:3890/?x=1',
      'http://127.0.0.1:3890/#frag',
      'http://127.0.0.1',
      'http://127.0.0.1:0',
      'http://127.0.0.1:70000',
    ];
    for (const candidate of invalidCases) {
      expect(validateLocalImUrl(candidate).ok, `expected reject for "${candidate}"`).toBe(false);
    }
  });
});

describe('LocalImBridgeService', () => {
  const servers: Server[] = [];
  const bridges: LocalImBridgeService[] = [];

  async function startMockAgentServer(
    handler: (req: IncomingMessage, res: ServerResponse) => void,
  ): Promise<{ server: Server; url: string }> {
    const server = createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Expected TCP address');
    }
    return { server, url: `http://127.0.0.1:${addr.port}` };
  }

  afterEach(async () => {
    while (bridges.length > 0) {
      bridges.pop()?.dispose();
    }
    while (servers.length > 0) {
      const s = servers.pop();
      if (s) {
        await new Promise<void>((resolve) => {
          s.close(() => resolve());
          if (typeof s.closeAllConnections === 'function') {
            s.closeAllConnections();
          }
        });
      }
    }
  });

  it('injects Bearer token, encodes path params, redacts token on errors, and enforces 16 MiB attachment cap', async () => {
    const expectedToken = 'im-secret-token-998877';
    const seenRequests: Array<{ method: string; url: string; auth?: string; filename?: string }> = [];

    const { url } = await startMockAgentServer((req, res) => {
      const reqUrl = req.url ?? '/';
      seenRequests.push({
        method: req.method ?? 'GET',
        url: reqUrl,
        auth: req.headers.authorization,
        filename: typeof req.headers['x-filename'] === 'string' ? req.headers['x-filename'] : undefined,
      });

      if (req.headers.authorization !== `Bearer ${expectedToken}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: `bad token ${expectedToken}` }));
        return;
      }

      if (reqUrl === '/api/im/v1/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            version: '1.2.0',
            latestPts: 42,
            unreadTotal: 3,
            activeRunsCount: 1,
            defaultBackend: 'antigravity',
            defaultModel: 'gemini-4-hydrogen',
            defaultEffort: 'medium',
          }),
        );
        return;
      }

      if (reqUrl === '/api/im/v1/chats?folder=chats') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ latestPts: 42, chats: [createSampleChat()] }));
        return;
      }

      if (reqUrl === '/api/im/v1/chats/assistant%3Amain/messages' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            message: createSampleMessage({ senderRole: 'user', textMd: 'hi' }),
            deduplicated: false,
            pts: 43,
          }),
        );
        return;
      }

      if (reqUrl === '/api/im/v1/attachments' && req.method === 'POST') {
        req.resume();
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            attachment: {
              id: 'att-1',
              kind: 'image',
              name: 'shot.png',
              mimeType: 'image/png',
              sizeBytes: 4,
              url: '/api/im/v1/attachments/att-1',
            },
          }),
        );
        return;
      }

      if (reqUrl === '/api/im/v1/attachments/att-1' && req.method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Content-Disposition': 'inline; filename="shot.png"',
        });
        res.end(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
        return;
      }

      if (reqUrl === '/api/im/v1/search?q=refactor&chatId=assistant%3Amain&limit=5') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ results: [] }));
        return;
      }

      if (reqUrl === '/api/im/v1/chats/malformed-chat/topics' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ wrongKey: 123 }));
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: `not found: ${expectedToken}` }));
    });

    const bridge = new LocalImBridgeService({
      enabled: true,
      url,
      loadToken: async () => expectedToken,
    });
    bridges.push(bridge);

    const status = await bridge.refreshStatus();
    expect(status.connected).toBe(true);
    expect(status.hasToken).toBe(true);
    expect(status.latestPts).toBe(42);
    expect(status.unreadTotal).toBe(3);

    const chats = await bridge.listChats('chats');
    expect(chats.ok).toBe(true);

    const sent = await bridge.sendMessage({
      chatId: 'assistant:main',
      text: 'hi',
      clientMsgId: 'c-1',
    });
    expect(sent.ok).toBe(true);
    expect(seenRequests.some((r) => r.url === '/api/im/v1/chats/assistant%3Amain/messages')).toBe(
      true,
    );

    const uploaded = await bridge.uploadAttachmentBuffer({
      name: 'shot.png',
      mimeType: 'image/png',
      buffer: Buffer.from([1, 2, 3, 4]),
    });
    expect(uploaded.ok).toBe(true);

    const downloaded = await bridge.downloadAttachment('att-1');
    expect(downloaded.ok).toBe(true);
    if (downloaded.ok) {
      expect(downloaded.mimeType).toBe('image/png');
      expect(downloaded.name).toBe('shot.png');
      expect(downloaded.bytes.length).toBe(4);
    }

    const searchRes = await bridge.search({ q: 'refactor', chatId: 'assistant:main', limit: 5 });
    expect(searchRes.ok).toBe(true);

    // Malformed upstream JSON fails Zod schema validation with 502
    const malformed = await bridge.listTopics('malformed-chat');
    expect(malformed.ok).toBe(false);
    if (!malformed.ok) {
      expect(malformed.statusCode).toBe(502);
    }

    // Reject oversized buffer (> 16 MiB) fail-closed before network call
    const tooBig = await bridge.uploadAttachmentBuffer({
      name: 'huge.bin',
      mimeType: 'application/octet-stream',
      buffer: Buffer.alloc(LOCAL_IM_MAX_ATTACHMENT_BYTES + 1),
    });
    expect(tooBig.ok).toBe(false);
    if (!tooBig.ok) {
      expect(tooBig.statusCode).toBe(413);
    }

    // Error message redacts secret token
    const missing = await bridge.deleteChat('unknown-chat');
    expect(missing.ok).toBe(false);
    if (!missing.ok) {
      expect(missing.message).not.toContain(expectedToken);
      expect(missing.message).toContain('[REDACTED]');
    }
  });

  it('parses SSE events, reconnects with backoff after drop, self-heals on resume, and filters notifications', async () => {
    let sseConnectionCount = 0;
    let dynamicUnreadTotal = 1;
    const activeSseResponses: ServerResponse[] = [];
    const nowMs = 1_700_000_000_000;

    const { url } = await startMockAgentServer((req, res) => {
      const reqUrl = req.url ?? '/';
      if (reqUrl === '/api/im/v1/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            latestPts: 14,
            unreadTotal: dynamicUnreadTotal,
            activeRunsCount: 0,
          }),
        );
        return;
      }
      if (reqUrl.startsWith('/api/im/v1/chats')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            latestPts: 10,
            chats: [
              createSampleChat({ id: 'assistant:main', title: '主助手', mutedUntil: null }),
              createSampleChat({
                id: 'assistant:muted',
                title: '静音助手',
                mutedUntil: nowMs + 60_000,
              }),
            ],
          }),
        );
        return;
      }
      if (reqUrl === '/api/im/v1/events') {
        sseConnectionCount += 1;
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        activeSseResponses.push(res);
        res.write(`event: im_ready\ndata: ${JSON.stringify({ latestPts: 10 })}\n\n`);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const events: LocalImPushEvent[] = [];
    const notifications: LocalImNotificationPayload[] = [];
    const bridge = new LocalImBridgeService({
      enabled: true,
      url,
      loadToken: async () => null,
      onEvent: (ev) => events.push(ev),
      onNotification: (n) => notifications.push(n),
      reconnectBaseMs: 100,
      reconnectMaxMs: 300,
      jitterRatio: 0,
      statusRefreshDebounceMs: 40,
      now: () => nowMs,
    });
    bridges.push(bridge);

    await bridge.start();
    await waitForCondition(() => events.some((e) => e.type === 'im_ready'));
    // Ensure chat metadata cache is loaded
    await bridge.listChats('all');

    const firstSse = activeSseResponses[0]!;
    // 1. Streaming frame -> forwarded, NO notification
    firstSse.write(
      `event: im_stream\ndata: ${JSON.stringify({
        chatId: 'assistant:main',
        messageId: 'm-stream',
        textMd: 'partial...',
        status: 'streaming',
      })}\n\n`,
    );

    // 2. Muted chat assistant reply -> forwarded, NO notification
    firstSse.write(
      `event: im_pts\ndata: ${JSON.stringify({
        pts: 11,
        eventType: 'message_created',
        chatId: 'assistant:muted',
        payload: {
          message: createSampleMessage({ id: 'm-muted', chatId: 'assistant:muted' }),
        },
      })}\n\n`,
    );

    // 3. Non-muted assistant reply -> triggers notification (and dedups repeat)
    firstSse.write(
      `event: im_pts\ndata: ${JSON.stringify({
        pts: 12,
        eventType: 'message_created',
        chatId: 'assistant:main',
        payload: {
          message: createSampleMessage({ id: 'm-reply-1', textMd: '构建完成' }),
        },
      })}\n\n`,
    );
    firstSse.write(
      `event: im_pts\ndata: ${JSON.stringify({
        pts: 13,
        eventType: 'message_updated',
        chatId: 'assistant:main',
        payload: {
          message: createSampleMessage({ id: 'm-reply-1', textMd: '构建完成' }),
        },
      })}\n\n`,
    );

    // 4. Approval card via canonical message_created -> triggers approval notification & debounced unreadTotal refresh
    dynamicUnreadTotal = 5;
    firstSse.write(
      `event: im_pts\ndata: ${JSON.stringify({
        pts: 14,
        eventType: 'message_created',
        chatId: 'assistant:main',
        topicId: 'topic-1',
        payload: {
          message: createSampleMessage({
            id: 'm-approval-1',
            topicId: 'topic-1',
            msgKind: 'approval',
            textMd: '允许执行 git push?',
            card: { approval: { sessionKey: 's1', status: 'pending' } },
          }),
        },
      })}\n\n`,
    );

    await waitForCondition(() => notifications.length === 2);
    await waitForCondition(() =>
      events.some((e) => e.type === 'im_status' && e.status.unreadTotal === 5),
    );
    expect(events.some((e) => e.type === 'im_stream' && e.frame.messageId === 'm-stream')).toBe(
      true,
    );
    expect(notifications[0]?.title).toBe('主助手');
    expect(notifications[0]?.chatId).toBe('assistant:main');
    expect(notifications[1]?.title).toContain('需要审批');
    expect(notifications[1]?.topicId).toBe('topic-1');

    // Drop SSE from server side -> bridge auto-reconnects
    firstSse.end();
    await waitForCondition(() => sseConnectionCount >= 2);

    // System resume triggers immediate fresh SSE connection
    const beforeResume = sseConnectionCount;
    bridge.handleSystemResume();
    await waitForCondition(() => sseConnectionCount > beforeResume);

    // Reject non-loopback update via applyConfig without mutating url
    const badCfg = await bridge.applyConfig({ url: 'http://evil.example:3890' });
    expect(badCfg.ok).toBe(false);
    expect(bridge.getStatus().url).toBe(url);
  });

  it('fetches channel feeds and runs validated channel control actions', async () => {
    const { url } = await startMockAgentServer((req, res) => {
      const reqUrl = req.url ?? '/';
      if (reqUrl === '/api/im/v1/channels/channel%3Aalerts/feed' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            kind: 'alerts',
            channelId: 'channel:alerts',
            available: true,
            unackedCount: 1,
            alerts: [],
            rules: [],
          }),
        );
        return;
      }
      if (reqUrl === '/api/im/v1/channels/channel%3Aalerts/action' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            message: '已全部确认',
            feed: {
              kind: 'alerts',
              channelId: 'channel:alerts',
              available: true,
              unackedCount: 0,
              alerts: [],
              rules: [],
            },
          }),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const bridge = new LocalImBridgeService({
      enabled: true,
      url,
      loadToken: async () => null,
      onEvent: () => undefined,
    });
    bridges.push(bridge);

    const feedRes = await bridge.getChannelFeed({ channelId: 'channel:alerts' });
    expect(feedRes.ok).toBe(true);
    if (feedRes.ok) {
      expect(feedRes.feed.kind).toBe('alerts');
      if (feedRes.feed.kind === 'alerts') {
        expect(feedRes.feed.unackedCount).toBe(1);
      }
    }

    const actionRes = await bridge.runChannelAction({
      channelId: 'channel:alerts',
      action: { type: 'ack_all_alerts' },
    });
    expect(actionRes.ok).toBe(true);
    if (actionRes.ok) {
      expect(actionRes.message).toBe('已全部确认');
      expect(actionRes.feed.kind).toBe('alerts');
    }
  });

  it('forwards base64 uploadAttachment as raw binary bytes via uploadAttachmentBuffer without JSON re-encoding', async () => {
    const rawPayload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    let seenContentType: string | undefined;
    let seenFilename: string | undefined;
    let seenBody: Buffer = Buffer.alloc(0);

    const { url } = await startMockAgentServer((req, res) => {
      if (req.url === '/api/im/v1/attachments' && req.method === 'POST') {
        seenContentType = req.headers['content-type'];
        seenFilename =
          typeof req.headers['x-filename'] === 'string' ? req.headers['x-filename'] : undefined;
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          seenBody = Buffer.concat(chunks);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              attachment: {
                id: 'att-bin-1',
                kind: 'image',
                name: 'photo 1.png',
                mimeType: 'image/png',
                sizeBytes: seenBody.length,
                url: '/api/im/v1/attachments/att-bin-1',
              },
            }),
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const bridge = new LocalImBridgeService({
      enabled: true,
      url,
      loadToken: async () => null,
    });
    bridges.push(bridge);

    const res = await bridge.uploadAttachment({
      name: 'photo 1.png',
      mimeType: 'image/png',
      dataBase64: rawPayload.toString('base64'),
    });
    expect(res.ok).toBe(true);
    expect(seenContentType).toBe('image/png');
    expect(seenFilename).toBe(encodeURIComponent('photo 1.png'));
    expect(seenBody.equals(rawPayload)).toBe(true);
  });

  it('coalesces concurrent refreshStatus calls, protects live SSE state from stale failures, and preserves errorCode', async () => {
    let statusRequestCount = 0;
    let failFirstStatus = true;
    let releaseFirstStatus: (() => void) | null = null;
    const sseResponses: ServerResponse[] = [];

    const { url } = await startMockAgentServer((req, res) => {
      if (req.url === '/api/im/v1/status') {
        statusRequestCount += 1;
        if (failFirstStatus) {
          failFirstStatus = false;
          releaseFirstStatus = () => {
            res.writeHead(401, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ error: 'Unauthorized', code: 'INVALID_TOKEN' }));
          };
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            version: '1.3.0',
            latestPts: 7,
            unreadTotal: 0,
            activeRunsCount: 0,
          }),
        );
        return;
      }
      if (req.url === '/api/im/v1/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        sseResponses.push(res);
        res.write(`event: im_ready\ndata: ${JSON.stringify({ latestPts: 7 })}\n\n`);
        return;
      }
      if (req.url === '/api/im/v1/chats/bad-auth/topics') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Bearer token required', code: 'AUTH_REQUIRED' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const bridge = new LocalImBridgeService({
      enabled: true,
      url,
      loadToken: async () => null,
    });
    bridges.push(bridge);

    // 1. Concurrent refreshStatus() calls in the same generation coalesce to a single HTTP request.
    const p1 = bridge.refreshStatus();
    const p2 = bridge.refreshStatus();
    const p3 = bridge.refreshStatus();
    await waitForCondition(() => releaseFirstStatus !== null);
    expect(statusRequestCount).toBe(1);
    releaseFirstStatus!();
    const [s1, s2, s3] = await Promise.all([p1, p2, p3]);
    expect(s1.connected).toBe(false);
    expect(s1.errorCode).toBe('INVALID_TOKEN');
    expect(s2.errorCode).toBe('INVALID_TOKEN');
    expect(s3.errorCode).toBe('INVALID_TOKEN');

    // 2. Structured errorCode is preserved on LocalImResult errors.
    const authErr = await bridge.listTopics('bad-auth');
    expect(authErr.ok).toBe(false);
    if (!authErr.ok) {
      expect(authErr.statusCode).toBe(401);
      expect(authErr.errorCode).toBe('AUTH_REQUIRED');
    }

    // 3. Stale-generation failure never overwrites connected state after reconnect.
    failFirstStatus = true;
    releaseFirstStatus = null;
    const staleRefresh = bridge.refreshStatus();
    await waitForCondition(() => releaseFirstStatus !== null);
    const releaseStale = releaseFirstStatus!;

    const reconnected = await bridge.reconnect();
    expect(reconnected.connected).toBe(true);
    expect(reconnected.errorCode).toBeNull();

    // Now finish the stale pre-reconnect 401 failure — it must be ignored!
    releaseStale();
    await staleRefresh;
    expect(bridge.getStatus().connected).toBe(true);
    expect(bridge.getStatus().error).toBeNull();
    expect(bridge.getStatus().errorCode).toBeNull();
    expect(sseResponses.length).toBeGreaterThanOrEqual(1);
  });

  it('validates schema contract fixes (lastSentAt on briefing profile and nullable defaultBackend on patch)', () => {
    const profile = LocalImBriefingProfileSchema.parse({
      id: 'bp-1',
      ownerKey: 'owner',
      enabled: true,
      cronExpr: '0 8 * * *',
      lastSentAt: '2026-12-08T08:00:00Z',
    });
    expect(profile.lastSentAt).toBe('2026-12-08T08:00:00Z');

    const patch = LocalImPatchChatBodySchema.parse({
      defaultBackend: null,
    });
    expect(patch.defaultBackend).toBeNull();
  });

  it('Batch 2: enforces SSE connect timeout & read-inactivity watchdog, keeps alive on keepalive comments, and passes through delta im_stream frames', async () => {
    let sseAttempts = 0;
    const activeResponses: ServerResponse[] = [];
    let stallFirstConnect = true;

    const { url } = await startMockAgentServer((req, res) => {
      if (req.url === '/api/im/v1/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ latestPts: 1, unreadTotal: 0, activeRunsCount: 0 }));
        return;
      }
      if (req.url === '/api/im/v1/chats?folder=all') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ latestPts: 1, chats: [] }));
        return;
      }
      if (req.url === '/api/im/v1/events') {
        sseAttempts += 1;
        if (stallFirstConnect) {
          // Accept TCP connection but never send HTTP headers -> triggers sseConnectTimeoutMs
          stallFirstConnect = false;
          activeResponses.push(res);
          return;
        }
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        activeResponses.push(res);
        res.write(`event: im_ready\ndata: ${JSON.stringify({ latestPts: 1 })}\n\n`);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const events: LocalImPushEvent[] = [];
    const bridge = new LocalImBridgeService({
      enabled: true,
      url,
      loadToken: async () => null,
      onEvent: (ev) => events.push(ev),
      sseConnectTimeoutMs: 120,
      sseInactivityTimeoutMs: 180,
      reconnectBaseMs: 60,
      reconnectMaxMs: 120,
      jitterRatio: 0,
    });
    bridges.push(bridge);

    await bridge.start();
    // Attempt 1 stalls on headers -> connect timeout fires -> Attempt 2 succeeds
    await waitForCondition(() => sseAttempts >= 2 && events.some((e) => e.type === 'im_ready'));
    const liveRes = activeResponses[1]!;

    // Keepalive comments reset watchdog across >2x inactivity timeout without reconnecting
    for (let i = 0; i < 4; i += 1) {
      await new Promise((r) => setTimeout(r, 80));
      liveRes.write(': keepalive\n\n');
    }
    expect(sseAttempts).toBe(2);

    // Delta im_stream frame (omitting textMd, carrying seq, textDelta, traceStepOp, activeTool: null) passes through intact
    liveRes.write(
      `event: im_stream\ndata: ${JSON.stringify({
        chatId: 'assistant:main',
        topicId: null,
        messageId: 'm-delta-1',
        seq: 1,
        mode: 'delta',
        textDelta: 'hello ',
        traceStepOp: { op: 'upsert', step: { id: 's1', title: 'read_file', status: 'in_progress' } },
        status: 'streaming',
        activeTool: null,
      })}\n\n`,
    );
    await waitForCondition(() =>
      events.some((e) => e.type === 'im_stream' && e.frame.messageId === 'm-delta-1'),
    );
    const deltaEvent = events.find(
      (e): e is Extract<LocalImPushEvent, { type: 'im_stream' }> =>
        e.type === 'im_stream' && e.frame.messageId === 'm-delta-1',
    );
    expect(deltaEvent?.frame.mode).toBe('delta');
    expect(deltaEvent?.frame.seq).toBe(1);
    expect(deltaEvent?.frame.textMd).toBeUndefined();
    expect(deltaEvent?.frame.textDelta).toBe('hello ');
    expect(deltaEvent?.frame.traceStepOp?.step.id).toBe('s1');
    expect(deltaEvent?.frame.activeTool).toBeNull();

    // Stop sending keepalives -> read-inactivity watchdog destroys socket and triggers Attempt 3
    await waitForCondition(() => sseAttempts >= 3, 2_000);
    expect(sseAttempts).toBeGreaterThanOrEqual(3);
  });

  it('Batch 2: streams attachments via openAttachmentStream(?thumb=1) and enforces strict spacefold-im-media:// protocol security', async () => {
    const secretToken = 'im-proto-secret-42';
    const thumbBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02]);
    const fullBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
    const seenAuthHeaders: string[] = [];

    const { url } = await startMockAgentServer((req, res) => {
      if (typeof req.headers.authorization === 'string') {
        seenAuthHeaders.push(req.headers.authorization);
      }
      if (req.headers.authorization !== `Bearer ${secretToken}`) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      if (req.url === '/api/im/v1/attachments/att-img?thumb=1') {
        res.writeHead(200, {
          'Content-Type': 'image/jpeg',
          'Content-Length': String(thumbBytes.length),
          'Content-Disposition': 'inline; filename="att-img.jpg"',
        });
        res.end(thumbBytes);
        return;
      }
      if (req.url === '/api/im/v1/attachments/att-img') {
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Content-Length': String(fullBytes.length),
          'Content-Disposition': 'inline; filename="att-img.png"',
        });
        res.end(fullBytes);
        return;
      }
      if (req.url === '/api/im/v1/attachments/att-svg') {
        res.writeHead(200, {
          'Content-Type': 'image/svg+xml',
          'Content-Disposition': 'inline; filename="xss.svg"',
        });
        res.end(Buffer.from('<svg onload=alert(1)></svg>', 'utf8'));
        return;
      }
      if (req.url === '/api/im/v1/attachments/att-huge') {
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Content-Length': String(LOCAL_IM_MAX_ATTACHMENT_BYTES + 10),
        });
        res.end();
        return;
      }
      if (req.url === '/api/im/v1/intel/covers/bili-hot/hash1234') {
        res.writeHead(200, {
          'Content-Type': 'image/webp',
          'Content-Length': String(thumbBytes.length),
        });
        res.end(thumbBytes);
        return;
      }
      if (req.url === '/api/im/v1/intel/covers/bili-hot/badsvg') {
        res.writeHead(200, {
          'Content-Type': 'image/svg+xml',
        });
        res.end(Buffer.from('<svg></svg>', 'utf8'));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: 'not found' }));
    });

    const bridge = new LocalImBridgeService({
      enabled: true,
      url,
      loadToken: async () => secretToken,
    });
    bridges.push(bridge);

    // Direct openAttachmentStream with ?thumb=1
    const opened = await bridge.openAttachmentStream('att-img', { thumb: true });
    expect(opened.ok).toBe(true);
    if (opened.ok) {
      const chunks: Buffer[] = [];
      for await (const chunk of opened.stream) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      expect(Buffer.concat(chunks).equals(thumbBytes)).toBe(true);
      expect(opened.mimeType).toBe('image/jpeg');
      expect(opened.contentLength).toBe(thumbBytes.length);
    }

    // Oversized Content-Length fails closed with 413
    const hugeRes = await bridge.openAttachmentStream('att-huge');
    expect(hugeRes.ok).toBe(false);
    if (!hugeRes.ok) {
      expect(hugeRes.statusCode).toBe(413);
    }

    // Protocol handler tests
    const handler = createLocalImMediaProtocolHandler(() => bridge);

    // Valid thumbnail & full image stream cleanly with security headers
    const thumbResp = await handler(new Request('spacefold-im-media://attachment/att-img?thumb=1'));
    expect(thumbResp.status).toBe(200);
    expect(thumbResp.headers.get('content-type')).toBe('image/jpeg');
    expect(thumbResp.headers.get('x-content-type-options')).toBe('nosniff');
    expect(thumbResp.headers.get('cache-control')).toBe('private, max-age=3600');
    expect(thumbResp.headers.get('content-security-policy')).toBe('sandbox');
    const thumbBuf = Buffer.from(await thumbResp.arrayBuffer());
    expect(thumbBuf.equals(thumbBytes)).toBe(true);

    const fullResp = await handler(new Request('spacefold-im-media://attachment/att-img'));
    expect(fullResp.status).toBe(200);
    expect(fullResp.headers.get('content-type')).toBe('image/png');
    expect(Buffer.from(await fullResp.arrayBuffer()).equals(fullBytes)).toBe(true);

    // Auth header sent strictly in Main process
    expect(seenAuthHeaders.every((h) => h === `Bearer ${secretToken}`)).toBe(true);

    // Unsafe SVG MIME rejected fail-closed with 415
    const svgResp = await handler(new Request('spacefold-im-media://attachment/att-svg'));
    expect(svgResp.status).toBe(415);

    // Fail-closed guards: non-GET, wrong host, path traversal, extra path segments, unknown query params
    expect(
      (await handler(new Request('spacefold-im-media://attachment/att-img', { method: 'POST' })))
        .status,
    ).toBe(405);
    expect((await handler(new Request('spacefold-im-media://evil/att-img'))).status).toBe(403);
    expect(
      (await handler(new Request('spacefold-im-media://attachment/..%2F..%2Fetc%2Fpasswd'))).status,
    ).toBe(400);
    expect(
      (await handler(new Request('spacefold-im-media://attachment/att..img'))).status,
    ).toBe(400);
    expect(
      (await handler(new Request('spacefold-im-media://attachment/a/b'))).status,
    ).toBe(400);
    const retryThumbResp = await handler(
      new Request('spacefold-im-media://attachment/att-img?thumb=1&retry=2'),
    );
    expect(retryThumbResp.status).toBe(200);
    expect(Buffer.from(await retryThumbResp.arrayBuffer()).equals(thumbBytes)).toBe(true);

    const retryFullResp = await handler(
      new Request('spacefold-im-media://attachment/att-img?retry=1'),
    );
    expect(retryFullResp.status).toBe(200);
    expect(Buffer.from(await retryFullResp.arrayBuffer()).equals(fullBytes)).toBe(true);

    expect(
      (await handler(new Request('spacefold-im-media://attachment/att-img?retry=abc'))).status,
    ).toBe(400);
    expect(
      (await handler(new Request('spacefold-im-media://attachment/att-img?foo=bar'))).status,
    ).toBe(400);

    // Intel cover media protocol: streams cached cover & enforces strict path/MIME validation
    const coverResp = await handler(
      new Request('spacefold-im-media://intel-cover/bili-hot/hash1234'),
    );
    expect(coverResp.status).toBe(200);
    expect(coverResp.headers.get('content-type')).toBe('image/webp');
    expect(coverResp.headers.get('content-security-policy')).toBe('sandbox');
    expect(Buffer.from(await coverResp.arrayBuffer()).equals(thumbBytes)).toBe(true);

    expect(
      (await handler(new Request('spacefold-im-media://intel-cover/bili-hot/badsvg'))).status,
    ).toBe(415);
    expect(
      (await handler(new Request('spacefold-im-media://intel-cover/..%2Fetc/hash1234'))).status,
    ).toBe(400);
    expect(
      (await handler(new Request('spacefold-im-media://intel-cover/only-one-segment'))).status,
    ).toBe(400);
    expect(
      (await handler(new Request('spacefold-im-media://intel-cover/bili-hot/hash1234?foo=bar')))
        .status,
    ).toBe(400);
  });

  it('propagates authoritative downward latestPts on DB reset and forwards baseSeq & nullable optional IDs', async () => {
    let serverPts = 120;
    let lastDraftBody: Record<string, unknown> | null = null;
    const activeSse: ServerResponse[] = [];

    const { url } = await startMockAgentServer((req, res) => {
      const reqUrl = req.url ?? '/';
      if (reqUrl === '/api/im/v1/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ latestPts: serverPts, unreadTotal: 0, activeRunsCount: 0 }));
        return;
      }
      if (reqUrl.startsWith('/api/im/v1/sync')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            latestPts: serverPts,
            fullResyncRequired: true,
            events: [],
            snapshot: { chats: [], topics: [] },
          }),
        );
        return;
      }
      if (reqUrl === '/api/im/v1/chats/assistant%3Amain/draft' && req.method === 'PUT') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          lastDraftBody = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ pts: serverPts }));
        });
        return;
      }
      if (reqUrl === '/api/im/v1/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        activeSse.push(res);
        res.write(`event: im_ready\ndata: ${JSON.stringify({ latestPts: serverPts })}\n\n`);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const bridge = new LocalImBridgeService({
      enabled: true,
      url,
      loadToken: async () => null,
    });
    bridges.push(bridge);

    await bridge.start();
    await waitForCondition(() => bridge.getStatus().latestPts === 120);

    // Simulate agent DB reset: authoritative latestPts drops from 120 -> 3 across /status, /sync, and im_ready
    serverPts = 3;
    const statusAfterReset = await bridge.refreshStatus();
    expect(statusAfterReset.latestPts).toBe(3);

    serverPts = 1;
    const syncAfterReset = await bridge.sync(120);
    expect(syncAfterReset.ok).toBe(true);
    expect(bridge.getStatus().latestPts).toBe(1);

    // Forward baseSeq + accept null topicId/replyToId
    const draftRes = await bridge.saveDraft({
      chatId: 'assistant:main',
      topicId: null,
      text: 'draft with baseSeq',
      replyToId: null,
      baseSeq: 7,
    });
    expect(draftRes.ok).toBe(true);
    expect(lastDraftBody).toEqual({
      topicId: null,
      text: 'draft with baseSeq',
      replyToId: null,
      baseSeq: 7,
    });

    for (const s of activeSse) {
      s.destroy();
    }
  });

  it('supports markAllRead, unified_approval actions (with 423/409 errors), topic badgeState patches, and rich notifications for unified approvals & automation threads', async () => {
    let lastReadAllBody: Record<string, unknown> | null = null;
    let lastActionBody: Record<string, unknown> | null = null;
    let lastTopicPatchBody: Record<string, unknown> | null = null;
    let actionMode: 'ok' | 'kill_switch' | 'conflict' = 'ok';
    const activeSse: ServerResponse[] = [];

    const { url } = await startMockAgentServer((req, res) => {
      const reqUrl = req.url ?? '/';
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        const jsonBody = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};

        if (reqUrl === '/api/im/v1/status') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ latestPts: 20, unreadTotal: 4, activeRunsCount: 0 }));
          return;
        }
        if (reqUrl.startsWith('/api/im/v1/chats?')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              latestPts: 20,
              chats: [
                createSampleChat({
                  id: 'forum:engineering',
                  kind: 'forum',
                  title: '工程交付',
                  avatarGlyph: 'git-branch',
                  folder: 'topics',
                  openTopicCount: 2,
                  pendingApprovalCount: 1,
                  hasPendingApproval: true,
                  unreadCount: 3,
                }),
              ],
            }),
          );
          return;
        }
        if (reqUrl === '/api/im/v1/read-all' && req.method === 'POST') {
          lastReadAllBody = jsonBody;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, markedCount: 3, unreadTotal: 0, pts: 21 }));
          return;
        }
        if (
          reqUrl === '/api/im/v1/chats/forum%3Aengineering/topics/topic-pr-42' &&
          req.method === 'PATCH'
        ) {
          lastTopicPatchBody = jsonBody;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              pts: 22,
              topic: {
                id: 'topic-pr-42',
                chatId: 'forum:engineering',
                title: 'PR #42 · Fix auth race',
                status: 'open',
                pinnedRank: 0,
                sessionKey: 'localim:forum:engineering:topic-pr-42',
                externalKey: 'pr:org/repo#42',
                sourceKind: 'engineering_pr',
                badgeState: jsonBody.badgeState ?? null,
                meta: {
                  subtitle: 'org/repo · main',
                  prNumber: 42,
                  prUrl: 'https://github.com/example-org/sample-repo/pull/42',
                  links: [{ label: '打开 PR', url: 'https://github.com/example-org/sample-repo/pull/42' }],
                },
                unreadCount: 0,
                readSeq: 5,
                lastSeq: 5,
                isRunning: false,
                hasPendingApproval: false,
                pendingApprovalCount: 0,
                createdAt: '2026-12-08T00:00:00Z',
                updatedAt: '2026-12-08T00:01:00Z',
              },
            }),
          );
          return;
        }
        if (reqUrl === '/api/im/v1/chats/forum%3Aengineering/actions' && req.method === 'POST') {
          lastActionBody = jsonBody;
          if (actionMode === 'kill_switch') {
            res.writeHead(423, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ code: 'KILL_SWITCH', error: '全局 Kill Switch 已启用' }));
            return;
          }
          if (actionMode === 'conflict') {
            res.writeHead(409, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ code: 'ALREADY_DECIDED', error: '审批已由 Slack 处理' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: true,
              message: '已执行审批操作',
              pts: 23,
            }),
          );
          return;
        }
        if (reqUrl === '/api/im/v1/events') {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
          });
          activeSse.push(res);
          res.write(`event: im_ready\ndata: ${JSON.stringify({ latestPts: 20 })}\n\n`);
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    const notifications: LocalImNotificationPayload[] = [];
    const bridge = new LocalImBridgeService({
      enabled: true,
      url,
      loadToken: async () => null,
      onNotification: (n) => notifications.push(n),
    });
    bridges.push(bridge);

    await bridge.start();
    await waitForCondition(() => activeSse.length === 1);
    const chatsRes = await bridge.listChats('all');
    expect(chatsRes.ok).toBe(true);
    if (chatsRes.ok) {
      expect(chatsRes.chats[0]?.openTopicCount).toBe(2);
      expect(chatsRes.chats[0]?.pendingApprovalCount).toBe(1);
    }

    // 1. markAllRead updates unreadTotal without advancing latestPts via HTTP
    const readAllRes = await bridge.markAllRead({ folder: 'all' });
    expect(readAllRes).toEqual({ ok: true, markedCount: 3, unreadTotal: 0, pts: 21 });
    expect(lastReadAllBody).toEqual({ folder: 'all' });
    expect(bridge.getStatus().unreadTotal).toBe(0);
    expect(bridge.getStatus().latestPts).toBe(20);

    // 2. patchTopic supports badgeState
    const patchRes = await bridge.patchTopic({
      chatId: 'forum:engineering',
      topicId: 'topic-pr-42',
      badgeState: 'watching',
    });
    expect(patchRes.ok).toBe(true);
    expect(lastTopicPatchBody).toEqual({ badgeState: 'watching' });
    if (patchRes.ok) {
      expect(patchRes.topic.badgeState).toBe('watching');
      expect(patchRes.topic.sourceKind).toBe('engineering_pr');
    }

    // 3. sendAction unified_approval (success, 423 Kill Switch, 409 Already Decided)
    const okAction = await bridge.sendAction({
      chatId: 'forum:engineering',
      action: {
        type: 'unified_approval',
        approvalId: 'apr_1234',
        decision: 'approve',
        messageId: 'msg-u-1',
        topicId: 'topic-pr-42',
      },
    });
    expect(okAction.ok).toBe(true);
    expect(lastActionBody).toEqual({
      type: 'unified_approval',
      approvalId: 'apr_1234',
      decision: 'approve',
      messageId: 'msg-u-1',
      topicId: 'topic-pr-42',
    });

    actionMode = 'kill_switch';
    const lockedAction = await bridge.sendAction({
      chatId: 'forum:engineering',
      action: {
        type: 'unified_approval',
        approvalId: 'apr_1234',
        decision: 'approve',
      },
    });
    expect(lockedAction).toEqual({
      ok: false,
      statusCode: 423,
      errorCode: 'KILL_SWITCH',
      message: '全局 Kill Switch 已启用',
    });

    actionMode = 'conflict';
    const conflictAction = await bridge.sendAction({
      chatId: 'forum:engineering',
      action: {
        type: 'unified_approval',
        approvalId: 'apr_1234',
        decision: 'deny',
      },
    });
    expect(conflictAction).toEqual({
      ok: false,
      statusCode: 409,
      errorCode: 'ALREADY_DECIDED',
      message: '审批已由 Slack 处理',
    });

    // 4. Desktop notifications for unifiedApproval & automationEvent (with cached topic title)
    const sse = activeSse[0]!;
    sse.write(
      `event: im_pts\ndata: ${JSON.stringify({
        pts: 24,
        eventType: 'message_created',
        chatId: 'forum:engineering',
        topicId: 'topic-pr-42',
        payload: {
          message: createSampleMessage({
            id: 'm-unified-1',
            chatId: 'forum:engineering',
            topicId: 'topic-pr-42',
            msgKind: 'approval',
            textMd: 'fallback text',
            card: {
              unifiedApproval: {
                approvalId: 'apr_999',
                shortId: '999',
                sourceKind: 'slack_reply',
                sourceLabel: 'Slack 代回',
                title: '回复 PR #42 评审意见',
                status: 'pending',
                originPlatform: 'slack',
                originChatLabel: '#eng-pr',
                proposedText: 'LGTM，已修复竞态并补充单测。',
                needsAttention: true,
              },
            },
          }),
        },
      })}\n\n`,
    );

    // Already-resolved unifiedApproval update must NOT produce a duplicate notification
    sse.write(
      `event: im_pts\ndata: ${JSON.stringify({
        pts: 25,
        eventType: 'message_updated',
        chatId: 'forum:engineering',
        topicId: 'topic-pr-42',
        payload: {
          message: createSampleMessage({
            id: 'm-unified-resolved',
            chatId: 'forum:engineering',
            topicId: 'topic-pr-42',
            msgKind: 'approval',
            textMd: 'resolved',
            card: {
              unifiedApproval: {
                approvalId: 'apr_old',
                shortId: 'old',
                sourceKind: 'slack_reply',
                sourceLabel: 'Slack 代回',
                title: '已处理审批',
                status: 'executed',
                originPlatform: 'slack',
                originChatLabel: '#eng-pr',
                proposedText: 'done',
              },
            },
          }),
        },
      })}\n\n`,
    );

    sse.write(
      `event: im_pts\ndata: ${JSON.stringify({
        pts: 26,
        eventType: 'message_created',
        chatId: 'forum:engineering',
        topicId: 'topic-pr-42',
        payload: {
          message: createSampleMessage({
            id: 'm-auto-1',
            chatId: 'forum:engineering',
            topicId: 'topic-pr-42',
            msgKind: 'text',
            textMd: '详细日志...',
            card: {
              automationEvent: {
                sourceKind: 'engineering_pr',
                sourceLabel: 'PR Watch',
                headline: 'CI 检查失败：unit-test 超时',
                badgeText: '失败',
                tone: 'error',
              },
            },
          }),
        },
      })}\n\n`,
    );

    await waitForCondition(() => notifications.length === 2);
    expect(notifications[0]?.title).toBe('需重点审批 · 回复 PR #42 评审意见');
    expect(notifications[0]?.body).toContain('[#eng-pr]');
    expect(notifications[0]?.body).toContain('LGTM');
    expect(notifications[1]?.title).toBe('[失败] 工程交付 · PR #42 · Fix auth race');
    expect(notifications[1]?.body).toContain('CI 检查失败');

    for (const s of activeSse) {
      s.destroy();
    }
  });

  it('streams NDJSON from /api/im/v1/slack/assist, calls handoff/managed-channels, and dispatches SSE im_slack_bridge events', async () => {
    const activeSse: ServerResponse[] = [];
    const seenPaths: string[] = [];
    const assistBodies: Array<{ stream?: boolean }> = [];

    const { url } = await startMockAgentServer((req, res) => {
      const reqUrl = req.url ?? '/';
      seenPaths.push(`${req.method} ${reqUrl}`);

      if (reqUrl === '/api/im/v1/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
        });
        res.write(`event: im_ready\ndata: ${JSON.stringify({ latestPts: 5 })}\n\n`);
        activeSse.push(res);
        return;
      }

      if (reqUrl === '/api/im/v1/status') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ version: '1.1.0', latestPts: 5, unreadTotal: 0, activeRunsCount: 0 }));
        return;
      }

      if (reqUrl === '/api/im/v1/slack/assist' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          assistBodies.push(
            JSON.parse(Buffer.concat(chunks).toString('utf8')) as { stream?: boolean },
          );
          res.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
          res.write(`${JSON.stringify({ type: 'delta', delta: '收到，' })}\n`);
          res.write(`${JSON.stringify({ type: 'delta', delta: '今晚确认。' })}\n`);
          res.write(
            `${JSON.stringify({
              type: 'done',
              ok: true,
              text: '收到，今晚确认。',
              model: 'gemini-4-neon-medium',
              durationMs: 185,
            })}\n`,
          );
          res.end();
        });
        return;
      }

      if (reqUrl === '/api/im/v1/slack/handoff' && req.method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            chatId: 'forum:engineering',
            topicId: 'topic-pr-99',
            messageId: 'msg-99',
            createdTopic: true,
          }),
        );
        return;
      }

      if (reqUrl === '/api/im/v1/slack/managed-channels' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            channels: [
              {
                channelId: 'C_AUTO_1',
                reason: 'engineering_handoff',
                sourceId: 'repo-1',
                sourceName: 'sample/repo',
                suppressInboxNotifications: true,
              },
            ],
            updatedAt: '2026-12-25T08:00:00.000Z',
          }),
        );
        return;
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ latestPts: 5, chats: [] }));
    });

    const pushEvents: LocalImPushEvent[] = [];
    const bridgeEvents: unknown[] = [];
    const bridge = new LocalImBridgeService({
      enabled: true,
      url,
      loadToken: async () => 'bridge-secret-token',
      onEvent: (ev) => pushEvents.push(ev),
      onSlackBridgeEvent: (ev) => bridgeEvents.push(ev),
    });
    bridges.push(bridge);

    await bridge.start();
    await waitForCondition(() => activeSse.length === 1 && bridge.getStatus().connected);

    // 1. Streaming NDJSON assistSlackReply with >1500 char context
    const streamed: Array<{ delta: string; full: string }> = [];
    const assistRes = await bridge.assistSlackReply(
      {
        action: 'draft',
        todo: {
          channelId: 'C_AUTO_1',
          channelName: 'eng-pr',
          channelType: 'channel',
          source: 'mention',
          senderName: 'Alice',
          displayText: 'Can you confirm release window?',
        },
        draftText: '',
        contextMessages: [{ senderName: 'Alice', text: 'x'.repeat(2500), isTarget: true }],
      },
      {
        onStreamDelta: (delta, full) => streamed.push({ delta, full }),
      },
    );
    expect(assistRes).toEqual({
      ok: true,
      text: '收到，今晚确认。',
      model: 'gemini-4-neon-medium',
      durationMs: 185,
    });
    expect(streamed).toEqual([
      { delta: '收到，', full: '收到，' },
      { delta: '今晚确认。', full: '收到，今晚确认。' },
    ]);
    expect(assistBodies[0]?.stream).toBe(true);

    // 2. handoffSlackTodo & getManagedSlackChannels
    const handoffRes = await bridge.handoffSlackTodo({
      target: 'engineering',
      channelId: 'C_AUTO_1',
      channelName: 'eng-pr',
      messageTs: '1700000100.000100',
      senderName: 'Alice',
      text: 'Check PR #99',
    });
    expect(handoffRes).toEqual({
      ok: true,
      chatId: 'forum:engineering',
      topicId: 'topic-pr-99',
      messageId: 'msg-99',
      createdTopic: true,
    });

    const managedRes = await bridge.getManagedSlackChannels();
    expect(managedRes.ok).toBe(true);
    if (managedRes.ok) {
      expect(managedRes.channels).toHaveLength(1);
      expect(managedRes.channels[0]?.channelId).toBe('C_AUTO_1');
    }

    // 3. SSE im_slack_bridge frames forwarded to both onEvent and onSlackBridgeEvent
    const sse = activeSse[0]!;
    sse.write(
      `event: im_slack_bridge\ndata: ${JSON.stringify({
        type: 'slack_reply_executed',
        approvalId: 'apr_55',
        source: 'engineering_handoff',
        channelId: 'C_AUTO_1',
        threadTs: '1700000100.000100',
        messageTs: '1700000100.000800',
        summary: 'Replied to PR #99',
        executedAt: '2026-12-25T08:10:00.000Z',
      })}\n\n`,
    );
    sse.write(
      `event: im_slack_bridge\ndata: ${JSON.stringify({
        type: 'managed_channels_changed',
        updatedAt: '2026-12-25T08:11:00.000Z',
      })}\n\n`,
    );

    await waitForCondition(() => bridgeEvents.length === 2);
    expect(bridgeEvents[0]).toMatchObject({
      type: 'slack_reply_executed',
      approvalId: 'apr_55',
      channelId: 'C_AUTO_1',
    });
    expect(bridgeEvents[1]).toEqual({
      type: 'managed_channels_changed',
      updatedAt: '2026-12-25T08:11:00.000Z',
    });
    expect(pushEvents.filter((e) => e.type === 'im_slack_bridge')).toHaveLength(2);
    expect(seenPaths).toContain('POST /api/im/v1/slack/assist');
    expect(seenPaths).toContain('POST /api/im/v1/slack/handoff');
    expect(seenPaths).toContain('GET /api/im/v1/slack/managed-channels');

    for (const s of activeSse) {
      s.destroy();
    }
  });
});
