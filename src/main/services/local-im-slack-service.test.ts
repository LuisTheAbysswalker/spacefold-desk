import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultDeskPreferences, type SlackPushEvent } from '../../shared/types';
import { LocalImBridgeService } from './local-im-bridge';
import {
  LOCAL_IM_OFFLINE_MESSAGE,
  LocalImSlackService,
  type SlackNewTodoDesktopNotice,
  type UpstreamSlackPreferences,
} from './local-im-slack-service';

interface MockUpstreamRequest {
  readonly method: string;
  readonly url: string;
  readonly body: unknown;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

describe('LocalImSlackService (thin local-im-agent Slack plugin client)', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('fails closed when local-im-agent bridge is offline without making external calls', async () => {
    const svc = new LocalImSlackService({
      bridge: () => null,
      getLocalPreferences: async () => createDefaultDeskPreferences(),
      getAgyConfig: () => ({ model: 'gemini-4-hydrogen', effort: 'low' }),
    });

    expect(svc.getListenerState()).toEqual({
      status: 'error',
      message: LOCAL_IM_OFFLINE_MESSAGE,
      nextRetryAt: null,
    });

    const listRes = await svc.listTodos('pending');
    expect(listRes).toEqual({ ok: false, message: LOCAL_IM_OFFLINE_MESSAGE });

    const replyRes = await svc.replyTodo({
      todoId: 1,
      text: 'hello',
      sendToMainChannel: false,
      confirmed: true,
    });
    expect(replyRes).toEqual({ ok: false, message: LOCAL_IM_OFFLINE_MESSAGE });

    const doctor = await svc.runDoctor();
    expect(doctor.ok).toBe(false);
    expect(doctor.error).toBe(LOCAL_IM_OFFLINE_MESSAGE);
    expect(doctor.envFilePath).toBe('local-im-agent (.env)');
  });

  it('hydrates state on reconnect, seeds legacy preferences once when upstream has none, proxies HTTP + file previews, and dispatches live im_slack_inbox SSE events', async () => {
    const requests: MockUpstreamRequest[] = [];
    let sseRes: ServerResponse | null = null;
    let hasPersistedPreferences = false;
    let storedPrefs: UpstreamSlackPreferences = {
      slackSyncHours: 24,
      slackAgyModel: 'gemini-4-hydrogen',
      slackAgyEffort: 'low',
      slackAgyStylePrompt: '',
      slackMutedChannelIds: [],
      slackMutedChannelNames: {},
      slackMutedBotIds: [],
      slackAllowedBotIds: [],
      slackNotifyDmOnly: false,
      slackDndStart: '',
      slackDndEnd: '',
    };

    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

    const server = createServer(async (req, res) => {
      const url = req.url ?? '/';
      const method = req.method ?? 'GET';
      const rawBody = method === 'GET' || method === 'HEAD' ? '' : await readBody(req);
      let parsedBody: unknown = undefined;
      if (rawBody.length > 0) {
        try {
          parsedBody = JSON.parse(rawBody);
        } catch {
          parsedBody = rawBody;
        }
      }
      requests.push({ method, url, body: parsedBody });

      if (url === '/api/im/v1/status' && method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            version: '1.0.0',
            latestPts: 3,
            unreadTotal: 0,
            activeRunsCount: 0,
          }),
        );
        return;
      }

      if (url.startsWith('/api/im/v1/events') && method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        res.write(`event: ready\ndata: ${JSON.stringify({ latestPts: 3 })}\n\n`);
        sseRes = res;
        return;
      }

      if (url === '/api/im/v1/slack/state' && method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            configured: true,
            listenerState: {
              status: 'connected',
              connectedSince: 1700000000000,
              userLabel: 'Lu',
              team: 'Spacefold',
              lastEventAt: 1700000100000,
            },
            counts: { pending: 2, snoozed: 0, replied: 1, done: 3, ignored: 0, total: 6 },
            preferences: storedPrefs,
            hasPersistedPreferences,
          }),
        );
        return;
      }

      if (url === '/api/im/v1/slack/preferences' && method === 'PATCH') {
        storedPrefs = {
          ...storedPrefs,
          ...(parsedBody as Partial<UpstreamSlackPreferences>),
        };
        hasPersistedPreferences = true;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            preferences: storedPrefs,
            hasPersistedPreferences: true,
          }),
        );
        return;
      }

      if (url === '/api/im/v1/slack/todos?status=pending' && method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            status: 'pending',
            counts: { pending: 1, snoozed: 0, replied: 0, done: 0, ignored: 0, total: 1 },
            items: [
              {
                id: 42,
                source: 'dm',
                channelId: 'DALICE001',
                channelName: 'Alice',
                channelType: 'im',
                messageTs: '1700000100.000100',
                threadTs: null,
                senderId: 'U_ALICE',
                senderName: 'Alice',
                displayText: 'Ping from local-im-agent',
                permalink: 'https://demo.slack.com/archives/DALICE001/p1700000100000100',
                hasFiles: false,
                status: 'pending',
                snoozedUntil: null,
                replyTs: null,
                replyText: null,
                note: null,
                messageCreatedAt: 1700000100000,
                updatedAt: 1700000100000,
              },
            ],
          }),
        );
        return;
      }

      if (url === '/api/im/v1/slack/todos/42' && method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            todo: {
              id: 42,
              source: 'dm',
              channelId: 'DALICE001',
              channelName: 'Alice',
              channelType: 'im',
              messageTs: '1700000100.000100',
              threadTs: null,
              senderId: 'U_ALICE',
              senderName: 'Alice',
              displayText: 'Ping from local-im-agent',
              permalink: 'https://demo.slack.com/archives/DALICE001/p1700000100000100',
              hasFiles: false,
              status: 'pending',
              snoozedUntil: null,
              replyTs: null,
              replyText: null,
              note: null,
              messageCreatedAt: 1700000100000,
              updatedAt: 1700000100000,
            },
            counts: { pending: 1, snoozed: 0, replied: 0, done: 0, ignored: 0, total: 1 },
          }),
        );
        return;
      }

      if (url === '/api/im/v1/slack/todos/42/reply' && method === 'POST') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            counts: { pending: 0, snoozed: 0, replied: 1, done: 0, ignored: 0, total: 1 },
          }),
        );
        return;
      }

      if (url === '/api/im/v1/slack/files/preview?todoId=42&fileId=F001' && method === 'GET') {
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Content-Length': String(pngBytes.length),
          'X-Slack-File-Name': encodeURIComponent('shot.png'),
        });
        res.end(pngBytes);
        return;
      }

      if (url === '/api/im/v1/slack/assist' && method === 'POST') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
        });
        res.write(
          `event: delta\ndata: ${JSON.stringify({ type: 'delta', delta: '收到，', fullText: '收到，' })}\n\n`,
        );
        res.write(
          `event: done\ndata: ${JSON.stringify({
            type: 'done',
            ok: true,
            text: '收到，马上处理。',
            model: 'gemini-4-hydrogen',
            durationMs: 45,
          })}\n\n`,
        );
        res.end();
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, message: `unhandled ${method} ${url}` }));
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    cleanups.push(async () => {
      sseRes?.end();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const syncedPrefsHistory: UpstreamSlackPreferences[] = [];
    const noticesHistory: SlackNewTodoDesktopNotice[] = [];
    const assistEvents: Array<Extract<SlackPushEvent, { type: 'assist_stream' }>> = [];
    const draftEvents: Array<{ todoId: number; text: string | null }> = [];

    let bridgeRef: LocalImBridgeService | null = null;
    const slackSvc = new LocalImSlackService({
      bridge: () => bridgeRef,
      getLocalPreferences: async () => ({
        ...createDefaultDeskPreferences(),
        slackSyncHours: 72,
        slackAgyStylePrompt: '简短直接',
        slackMutedChannelIds: ['CNOISE1'],
      }),
      getAgyConfig: () => ({ model: 'gemini-4-hydrogen', effort: 'low', stylePrompt: '简短直接' }),
      onCountsChanged: (_counts, opts) => {
        if (opts.newTodos) {
          noticesHistory.push(...opts.newTodos);
        }
      },
      onDraftUpdated: (todoId, draft) => {
        draftEvents.push({ todoId, text: draft?.draftText ?? null });
      },
      onAssistStream: (ev) => assistEvents.push(ev),
      onUpstreamPreferencesSynced: (prefs) => {
        syncedPrefsHistory.push(prefs);
      },
    });

    const bridge = new LocalImBridgeService({
      enabled: true,
      url: `http://127.0.0.1:${port}`,
      loadToken: async () => null,
      onEvent: (event) => {
        if (event.type === 'im_status') {
          if (event.status.connected) {
            void slackSvc.handleBridgeConnected();
          } else {
            slackSvc.handleBridgeDisconnected();
          }
        }
      },
      onSlackInboxEvent: (payload) => {
        slackSvc.handleInboxSseEvent(payload);
      },
    });
    bridgeRef = bridge;
    cleanups.push(async () => {
      bridge.dispose();
    });

    await bridge.start();
    await slackSvc.handleBridgeConnected();

    // 1. State hydrated & legacy preferences seeded once upstream
    expect(slackSvc.getListenerState()).toMatchObject({
      status: 'connected',
      userLabel: 'Lu',
      team: 'Spacefold',
    });
    expect(slackSvc.getCounts().pending).toBe(2);
    expect(
      requests.some((r) => r.method === 'PATCH' && r.url === '/api/im/v1/slack/preferences'),
    ).toBe(true);
    expect(syncedPrefsHistory[syncedPrefsHistory.length - 1]?.slackSyncHours).toBe(72);
    expect(syncedPrefsHistory[syncedPrefsHistory.length - 1]?.slackAgyStylePrompt).toBe('简短直接');

    // 2. listTodos & confirmed reply proxy
    const listed = await slackSvc.listTodos('pending');
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      expect(listed.items).toHaveLength(1);
      expect(listed.items[0]?.id).toBe(42);
    }

    const unconfirmed = await slackSvc.replyTodo({
      todoId: 42,
      text: 'no confirm',
      sendToMainChannel: false,
    });
    expect(unconfirmed.ok).toBe(false);

    const confirmed = await slackSvc.replyTodo({
      todoId: 42,
      text: 'confirmed reply',
      sendToMainChannel: false,
      confirmed: true,
    });
    expect(confirmed.ok).toBe(true);

    // 3. Binary file preview download + dataUrl encoding
    const preview = await slackSvc.fetchFilePreview({ todoId: 42, fileId: 'F001' });
    expect(preview.ok).toBe(true);
    if (preview.ok) {
      expect(preview.name).toBe('shot.png');
      expect(preview.mimetype).toBe('image/png');
      expect(preview.dataUrl.startsWith('data:image/png;base64,')).toBe(true);
    }

    // 4. Streaming AI assist
    const assist = await slackSvc.assistReply({
      todoId: 42,
      action: 'draft',
      draftText: '',
      contextMessages: [],
      requestId: 'req-1',
    });
    expect(assist.ok).toBe(true);
    if (assist.ok) {
      expect(assist.text).toBe('收到，马上处理。');
    }
    expect(assistEvents.some((e) => e.delta === '收到，')).toBe(true);

    // 5. Live `im_slack_inbox` SSE events propagate notices & draft updates
    expect(sseRes).not.toBeNull();
    sseRes!.write(
      `event: im_slack_inbox\ndata: ${JSON.stringify({
        type: 'todos_updated',
        counts: { pending: 3, snoozed: 0, replied: 1, done: 3, ignored: 0, total: 7 },
        newTodos: [
          {
            id: 99,
            source: 'dm',
            channelId: 'DALICE001',
            channelName: 'Alice',
            senderName: 'Alice',
            displayText: 'Live SSE DM!',
          },
        ],
      })}\n\n`,
    );
    sseRes!.write(
      `event: im_slack_inbox\ndata: ${JSON.stringify({
        type: 'draft_updated',
        todoId: 99,
        draft: { todoId: 99, draftText: 'Draft from phone', pickedMentions: [], updatedAt: 1700000200000 },
      })}\n\n`,
    );

    await vi.waitFor(() => {
      expect(noticesHistory).toHaveLength(1);
      expect(draftEvents).toHaveLength(1);
    });
    expect(noticesHistory[0]?.displayText).toBe('Live SSE DM!');
    expect(draftEvents[0]).toEqual({ todoId: 99, text: 'Draft from phone' });
    expect(slackSvc.getCounts().pending).toBe(3);

    slackSvc.dispose();
  });
});
