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
});
