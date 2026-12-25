import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FetchLike, FetchLikeResponse } from './api';
import { loadSlackEnv, type SlackEnvConfig } from './env';
import {
  BoundedEnvelopeDedup,
  computeBackoffDelayMs,
  SlackSocketListener,
  type SocketEventType,
  type SocketLike,
} from './listener';
import { SlackInboxStore } from './store';

class FakeWebSocket implements SocketLike {
  readyState = 1;
  readonly sent: string[] = [];
  closed = false;
  pingCount = 0;
  ping?: () => void;
  private readonly listeners = new Map<string, Set<(ev: unknown) => void>>();

  constructor(options: { enablePing?: boolean; onPing?: () => void } = {}) {
    if (options.enablePing) {
      this.ping = () => {
        this.pingCount += 1;
        options.onPing?.();
      };
    }
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.emit('close', {});
  }

  addEventListener(type: SocketEventType, listener: (ev: unknown) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener);
  }

  removeEventListener(type: SocketEventType, listener: (ev: unknown) => void): void {
    this.listeners.get(type)?.delete(listener);
  }

  emit(type: string, ev: unknown): void {
    const set = this.listeners.get(type);
    if (!set) return;
    for (const fn of Array.from(set)) {
      fn(ev);
    }
  }
}

function jsonResp(body: unknown): FetchLikeResponse {
  return {
    ok: true,
    status: 200,
    headers: { get: () => '' },
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

const VALID_ENV: SlackEnvConfig = {
  envFilePath: '/tmp/slack-mcp.env',
  envFileExists: true,
  appToken: 'xapp-1-A123-0001-token',
  userToken: 'xoxp-111-222-333-token',
  appTokenValid: true,
  userTokenValid: true,
  dbPath: ':memory:',
  allowedBotIds: new Set(),
};

describe('SlackSocketListener protocol resilience', () => {
  const stores: SlackInboxStore[] = [];
  const listeners: SlackSocketListener[] = [];

  afterEach(() => {
    vi.useRealTimers();
    while (listeners.length > 0) listeners.pop()?.stop();
    while (stores.length > 0) stores.pop()?.close();
  });

  it('BoundedEnvelopeDedup evicts FIFO at 1,000 entries and backoff stays within ±20% jitter 1s..60s', () => {
    const dedup = new BoundedEnvelopeDedup(3);
    expect(dedup.markAndCheckDuplicate('e1')).toBe(false);
    expect(dedup.markAndCheckDuplicate('e1')).toBe(true);
    expect(dedup.markAndCheckDuplicate('e2')).toBe(false);
    expect(dedup.markAndCheckDuplicate('e3')).toBe(false);
    expect(dedup.markAndCheckDuplicate('e4')).toBe(false); // evicts e1
    expect(dedup.size).toBe(3);
    expect(dedup.markAndCheckDuplicate('e1')).toBe(false);

    // attempt 0 -> base 1000ms -> [800, 1200]
    expect(computeBackoffDelayMs(0, () => 0)).toBe(800);
    expect(computeBackoffDelayMs(0, () => 0.9999)).toBe(1200);
    // attempt 10 -> capped base 60000ms -> [48000, 72000]
    expect(computeBackoffDelayMs(10, () => 0)).toBe(48_000);
    expect(computeBackoffDelayMs(10, () => 1)).toBe(72_000);
  });

  it('pauses cleanly when external slack-inbox/listener.mjs conflict is detected', async () => {
    const store = new SlackInboxStore(':memory:');
    stores.push(store);
    const createWs = vi.fn(() => new FakeWebSocket());

    const listener = new SlackSocketListener({
      store,
      loadEnv: () => VALID_ENV,
      detectExternalListener: async () => true,
      createWebSocket: createWs,
    });
    listeners.push(listener);

    await listener.start();
    expect(listener.getState().status).toBe('paused_external_conflict');
    expect(createWs).not.toHaveBeenCalled();
  });

  it('sends synchronous ACK immediately, deduplicates envelope_id, and fast-reconnects 200ms on refresh_requested without backoff race', async () => {
    vi.useFakeTimers();
    const store = new SlackInboxStore(':memory:');
    stores.push(store);

    const sockets: FakeWebSocket[] = [];
    const newTodosCalls: Array<{ count: number; source: string }> = [];

    const fetchMock: FetchLike = async (url) => {
      if (url.includes('auth.test')) {
        return jsonResp({
          ok: true,
          user_id: 'U_ME',
          user: 'lu',
          team: 'Spacefold',
          url: 'https://sf.slack.com',
        });
      }
      if (url.includes('apps.connections.open')) {
        return jsonResp({ ok: true, url: `wss://slack.example/socket-${sockets.length + 1}` });
      }
      if (url.includes('users.info')) {
        return jsonResp({ ok: true, user: { id: 'U_ALICE', name: 'alice', real_name: 'Alice' } });
      }
      if (url.includes('conversations.info')) {
        return jsonResp({ ok: true, channel: { id: 'D1', is_im: true, user: 'U_ALICE' } });
      }
      if (url.includes('search.messages')) {
        return jsonResp({ ok: true, messages: { matches: [] } });
      }
      return jsonResp({ ok: true });
    };

    const listener = new SlackSocketListener({
      store,
      loadEnv: () => VALID_ENV,
      detectExternalListener: async () => false,
      createWebSocket: () => {
        const ws = new FakeWebSocket();
        sockets.push(ws);
        return ws;
      },
      fetchImpl: fetchMock,
      fastReconnectMs: 200,
      onNewTodos: (todos, source) => {
        newTodosCalls.push({ count: todos.length, source });
      },
    });
    listeners.push(listener);

    await listener.start();
    expect(sockets).toHaveLength(1);
    const ws1 = sockets[0];
    expect(ws1).toBeDefined();
    if (!ws1) return;

    // 1. Hello transitions to connected
    ws1.emit('message', { data: JSON.stringify({ type: 'hello' }) });
    expect(listener.getState().status).toBe('connected');

    // 2. Events API message triggers IMMEDIATE synchronous ACK before microtasks flush
    const dmFrame = JSON.stringify({
      type: 'events_api',
      envelope_id: 'env-001',
      payload: {
        event_id: 'Ev001',
        event: {
          type: 'message',
          channel: 'D1',
          channel_type: 'im',
          user: 'U_ALICE',
          text: 'Need your approval on deploy',
          ts: '1700000100.000100',
        },
      },
    });
    ws1.emit('message', { data: dmFrame });
    // Synchronous assertion right here — zero awaits!
    expect(ws1.sent).toEqual([JSON.stringify({ envelope_id: 'env-001' })]);

    // Duplicate envelope_id is ACKed again (in case Slack missed ACK) but NOT re-inserted
    ws1.emit('message', { data: dmFrame });
    expect(ws1.sent).toHaveLength(2);

    // Flush async enrichment promises
    await vi.advanceTimersByTimeAsync(10);
    expect(store.getCounts().pending).toBe(1);
    expect(newTodosCalls).toEqual([{ count: 1, source: 'realtime' }]);

    // 3. `disconnect` with `refresh_requested` clears activeSocket BEFORE close and reconnects in 200ms
    ws1.emit('message', {
      data: JSON.stringify({ type: 'disconnect', reason: 'refresh_requested' }),
    });
    expect(ws1.closed).toBe(true);
    // Must be in `connecting` (fast reconnect), NOT `error` (backoff)!
    expect(listener.getState()).toEqual({ status: 'connecting', attempt: 0 });

    await vi.advanceTimersByTimeAsync(210);
    expect(sockets).toHaveLength(2);
  });

  it('reconnects on handleSystemResume and fires a single merged sync notification for multiple missed todos', async () => {
    vi.useFakeTimers();
    const store = new SlackInboxStore(':memory:');
    stores.push(store);

    const sockets: FakeWebSocket[] = [];
    const notifications: Array<{ count: number; source: string }> = [];
    let syncWave = 0;

    const fetchMock: FetchLike = async (url) => {
      if (url.includes('auth.test')) {
        return jsonResp({
          ok: true,
          user_id: 'U_ME',
          user: 'lu',
          team: 'Spacefold',
          url: 'https://sf.slack.com',
        });
      }
      if (url.includes('apps.connections.open')) {
        return jsonResp({ ok: true, url: 'wss://slack.example/ws' });
      }
      if (url.includes('users.info')) {
        return jsonResp({ ok: true, user: { id: 'U_BOB', name: 'bob', real_name: 'Bob' } });
      }
      if (url.includes('search.messages')) {
        if (syncWave >= 1 && url.includes('is%3Adm')) {
          const nowSec = Math.floor(Date.now() / 1000);
          return jsonResp({
            ok: true,
            messages: {
              matches: [
                {
                  ts: `${nowSec - 30}.000100`,
                  user: 'U_BOB',
                  text: 'missed msg 1',
                  channel: { id: 'D2', is_im: true },
                },
                {
                  ts: `${nowSec - 10}.000100`,
                  user: 'U_BOB',
                  text: 'missed msg 2',
                  channel: { id: 'D2', is_im: true },
                },
              ],
            },
          });
        }
        return jsonResp({ ok: true, messages: { matches: [] } });
      }
      return jsonResp({ ok: true });
    };

    const listener = new SlackSocketListener({
      store,
      loadEnv: () => VALID_ENV,
      detectExternalListener: async () => false,
      createWebSocket: () => {
        const ws = new FakeWebSocket();
        sockets.push(ws);
        return ws;
      },
      fetchImpl: fetchMock,
      onNewTodos: (todos, source) => {
        notifications.push({ count: todos.length, source });
      },
    });
    listeners.push(listener);

    await listener.start();
    sockets[0]?.emit('message', { data: JSON.stringify({ type: 'hello' }) });
    await vi.advanceTimersByTimeAsync(10);

    // Simulate laptop wake from sleep with 2 missed DM messages
    syncWave = 1;
    listener.handleSystemResume();
    await vi.advanceTimersByTimeAsync(10);
    expect(sockets).toHaveLength(2);
    expect(sockets[0]?.closed).toBe(true);

    sockets[1]?.emit('message', { data: JSON.stringify({ type: 'hello' }) });
    await vi.advanceTimersByTimeAsync(20);

    expect(store.getCounts().pending).toBe(2);
    // Single merged notification batch with count: 2!
    expect(notifications).toEqual([{ count: 2, source: 'sync' }]);
  });

  it('clears cached API client and identity on restart when switching to an unconfigured .env path', async () => {
    const store = new SlackInboxStore(':memory:');
    stores.push(store);

    let activeEnv: SlackEnvConfig = VALID_ENV;
    const sockets: FakeWebSocket[] = [];
    const fetchMock: FetchLike = async (url) => {
      if (url.includes('auth.test')) {
        return jsonResp({ ok: true, user_id: 'U_ME', user: 'lu', team: 'Spacefold' });
      }
      if (url.includes('apps.connections.open')) {
        return jsonResp({ ok: true, url: 'wss://wss.slack.com/t1' });
      }
      return jsonResp({ ok: true });
    };

    const listener = new SlackSocketListener({
      store,
      loadEnv: () => activeEnv,
      detectExternalListener: async () => false,
      createWebSocket: () => {
        const ws = new FakeWebSocket();
        sockets.push(ws);
        return ws;
      },
      fetchImpl: fetchMock,
    });
    listeners.push(listener);

    await listener.start();
    expect(listener.getApiClient()).not.toBeNull();

    // Switch to a missing/unconfigured custom .env path and restart
    activeEnv = {
      envFilePath: '/tmp/missing-custom.env',
      envFileExists: false,
      appToken: null,
      userToken: null,
      appTokenValid: false,
      userTokenValid: false,
      dbPath: ':memory:',
      allowedBotIds: new Set(),
    };
    await listener.restart();

    expect(listener.getState().status).toBe('unconfigured');
    expect(listener.getApiClient()).toBeNull();
  });

  it('auto-resolves existing pending todos in real time when own reply arrives from another Slack client, and skips offline-replied items during sync', async () => {
    vi.useFakeTimers();
    const store = new SlackInboxStore(':memory:');
    stores.push(store);

    const sockets: FakeWebSocket[] = [];
    const updatedCounts: number[] = [];

    const fetchMock: FetchLike = async (url) => {
      if (url.includes('auth.test')) {
        return jsonResp({
          ok: true,
          user_id: 'U_ME',
          user: 'lu',
          team: 'Spacefold',
          url: 'https://sf.slack.com',
        });
      }
      if (url.includes('apps.connections.open')) {
        return jsonResp({ ok: true, url: 'wss://slack.example/ws-auto-resolve' });
      }
      if (url.includes('users.info')) {
        return jsonResp({ ok: true, user: { id: 'U_ALICE', real_name: 'Alice' } });
      }
      if (url.includes('search.messages')) {
        const q = new URL(url).searchParams.get('query') ?? '';
        const nowSec = Math.floor(Date.now() / 1000);
        if (q === 'is:dm') {
          return jsonResp({
            ok: true,
            messages: {
              matches: [
                {
                  ts: `${nowSec - 120}.000100`,
                  user: 'U_ALICE',
                  text: 'ping while offline',
                  channel: { id: 'D_OFFLINE', is_im: true },
                },
              ],
            },
          });
        }
        if (q === 'from:<@U_ME>') {
          return jsonResp({
            ok: true,
            messages: {
              matches: [
                {
                  ts: `${nowSec - 60}.000100`,
                  user: 'U_ME',
                  text: 'replied on phone',
                  channel: { id: 'D_OFFLINE', is_im: true },
                },
              ],
            },
          });
        }
        return jsonResp({ ok: true, messages: { matches: [] } });
      }
      return jsonResp({ ok: true });
    };

    const listener = new SlackSocketListener({
      store,
      loadEnv: () => VALID_ENV,
      getSyncHours: () => 72,
      detectExternalListener: async () => false,
      createWebSocket: () => {
        const ws = new FakeWebSocket();
        sockets.push(ws);
        return ws;
      },
      fetchImpl: fetchMock,
      onTodosUpdated: (counts) => {
        updatedCounts.push(counts.pending);
      },
    });
    listeners.push(listener);

    await listener.start();
    const ws = sockets[0];
    expect(ws).toBeDefined();
    if (!ws) return;

    // 1. Hello triggers catch-up sync -> offline DM replied on phone is skipped!
    ws.emit('message', { data: JSON.stringify({ type: 'hello' }) });
    await vi.advanceTimersByTimeAsync(20);
    expect(store.getCounts().pending).toBe(0);

    // 2. Incoming DM from Alice enters Inbox as pending
    ws.emit('message', {
      data: JSON.stringify({
        type: 'events_api',
        envelope_id: 'env-alice-1',
        payload: {
          event_id: 'EvA1',
          event: {
            type: 'message',
            channel: 'D_LIVE',
            channel_type: 'im',
            user: 'U_ALICE',
            text: 'can you check prod?',
            ts: '1700001000.000100',
          },
        },
      }),
    });
    await vi.advanceTimersByTimeAsync(20);
    expect(store.getCounts().pending).toBe(1);

    // 3. User replies from iPhone Slack app -> Socket Mode delivers self message -> auto-resolves pending todo!
    ws.emit('message', {
      data: JSON.stringify({
        type: 'events_api',
        envelope_id: 'env-me-1',
        payload: {
          event_id: 'EvM1',
          event: {
            type: 'message',
            channel: 'D_LIVE',
            channel_type: 'im',
            user: 'U_ME',
            text: 'checking right now',
            ts: '1700001050.000100',
          },
        },
      }),
    });
    await vi.advanceTimersByTimeAsync(20);
    expect(store.getCounts().pending).toBe(0);
    expect(store.getCounts().replied).toBe(1);
    expect(updatedCounts.at(-1)).toBe(0);
  });

  it('triggers catch-up sync after both fast reconnect (refresh_requested) and backoff reconnect (network close)', async () => {
    vi.useFakeTimers();
    const store = new SlackInboxStore(':memory:');
    stores.push(store);

    const sockets: FakeWebSocket[] = [];
    let searchCalls = 0;

    const fetchMock: FetchLike = async (url) => {
      if (url.includes('auth.test')) {
        return jsonResp({ ok: true, user_id: 'U_ME', user: 'lu', team: 'Spacefold', url: 'https://sf.slack.com' });
      }
      if (url.includes('apps.connections.open')) {
        return jsonResp({ ok: true, url: `wss://slack.example/s-${sockets.length + 1}` });
      }
      if (url.includes('users.info')) {
        return jsonResp({ ok: true, user: { id: 'U_ALICE', real_name: 'Alice' } });
      }
      if (url.includes('search.messages')) {
        searchCalls += 1;
        return jsonResp({ ok: true, messages: { matches: [] } });
      }
      return jsonResp({ ok: true });
    };

    const listener = new SlackSocketListener({
      store,
      loadEnv: () => VALID_ENV,
      detectExternalListener: async () => false,
      createWebSocket: () => {
        const ws = new FakeWebSocket();
        sockets.push(ws);
        return ws;
      },
      fetchImpl: fetchMock,
      fastReconnectMs: 50,
      random: () => 0,
    });
    listeners.push(listener);

    await listener.start();
    sockets[0]?.emit('message', { data: JSON.stringify({ type: 'hello' }) });
    await vi.advanceTimersByTimeAsync(10);
    const afterInitialSync = searchCalls;
    expect(afterInitialSync).toBeGreaterThan(0);

    // 1. Fast reconnect via disconnect(refresh_requested) must set pendingCatchUp = true
    sockets[0]?.emit('message', { data: JSON.stringify({ type: 'disconnect', reason: 'refresh_requested' }) });
    await vi.advanceTimersByTimeAsync(60);
    expect(sockets).toHaveLength(2);
    sockets[1]?.emit('message', { data: JSON.stringify({ type: 'hello' }) });
    await vi.advanceTimersByTimeAsync(10);
    const afterFastReconnect = searchCalls;
    expect(afterFastReconnect).toBeGreaterThan(afterInitialSync);

    // 2. Backoff reconnect via unexpected socket close must also set pendingCatchUp = true
    sockets[1]?.close();
    expect(listener.getState().status).toBe('error');
    await vi.advanceTimersByTimeAsync(900);
    expect(sockets).toHaveLength(3);
    sockets[2]?.emit('message', { data: JSON.stringify({ type: 'hello' }) });
    await vi.advanceTimersByTimeAsync(10);
    expect(searchCalls).toBeGreaterThan(afterFastReconnect);
  });

  it('recovers from WebSocket handshake timeout and half-open silent sockets via ping/frame watchdog', async () => {
    vi.useFakeTimers();
    const store = new SlackInboxStore(':memory:');
    stores.push(store);

    const sockets: FakeWebSocket[] = [];
    let enablePing = false;

    const fetchMock: FetchLike = async (url) => {
      if (url.includes('auth.test')) {
        return jsonResp({ ok: true, user_id: 'U_ME', user: 'lu', team: 'Spacefold', url: 'https://sf.slack.com' });
      }
      if (url.includes('apps.connections.open')) {
        return jsonResp({ ok: true, url: `wss://slack.example/wd-${sockets.length + 1}` });
      }
      if (url.includes('search.messages')) {
        return jsonResp({ ok: true, messages: { matches: [] } });
      }
      return jsonResp({ ok: true });
    };

    const listener = new SlackSocketListener({
      store,
      loadEnv: () => VALID_ENV,
      detectExternalListener: async () => false,
      createWebSocket: () => {
        const ws = new FakeWebSocket({ enablePing });
        sockets.push(ws);
        return ws;
      },
      fetchImpl: fetchMock,
      handshakeTimeoutMs: 100,
      frameTimeoutMs: 200,
      pingGraceMs: 80,
      watchdogIntervalMs: 40,
      random: () => 0,
    });
    listeners.push(listener);

    // 1. Handshake timeout when `hello` never arrives
    await listener.start();
    expect(sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(110);
    expect(sockets[0]?.closed).toBe(true);
    expect(listener.getState().status).toBe('error');

    // Wait for backoff reconnect (attempt 0 with random=0 -> 800ms) -> socket #2 supports ping()
    enablePing = true;
    await vi.advanceTimersByTimeAsync(850);
    expect(sockets).toHaveLength(2);
    const ws2 = sockets[1];
    expect(ws2).toBeDefined();
    if (!ws2) return;

    ws2.emit('message', { data: JSON.stringify({ type: 'hello' }) });
    expect(listener.getState().status).toBe('connected');

    // 2. Watchdog sends ping after frameTimeoutMs (200ms); pong keeps socket alive!
    await vi.advanceTimersByTimeAsync(220);
    expect(ws2.pingCount).toBe(1);
    expect(ws2.closed).toBe(false);
    ws2.emit('pong', {});

    // Still healthy after pong
    await vi.advanceTimersByTimeAsync(120);
    expect(ws2.closed).toBe(false);

    // 3. Next silence without pong triggers half-open teardown after frameTimeoutMs + pingGraceMs
    await vi.advanceTimersByTimeAsync(260);
    expect(ws2.pingCount).toBe(2);
    expect(ws2.closed).toBe(true);
    expect(listener.getState().status).toBe('error');
  });

  it('keeps no-ping WHATWG WebSocket connected across quiet idle periods without false-positive reconnects', async () => {
    vi.useFakeTimers();
    const store = new SlackInboxStore(':memory:');
    stores.push(store);

    const sockets: FakeWebSocket[] = [];
    const createWs = vi.fn(() => {
      // Production Node/Electron WHATWG WebSocket has no `.ping()` method
      const ws = new FakeWebSocket({ enablePing: false });
      sockets.push(ws);
      return ws;
    });

    const fetchMock: FetchLike = async (url) => {
      if (url.includes('auth.test')) {
        return jsonResp({ ok: true, user_id: 'U_ME', user: 'lu', team: 'Spacefold', url: 'https://sf.slack.com' });
      }
      if (url.includes('apps.connections.open')) {
        return jsonResp({ ok: true, url: 'wss://slack.example/quiet-ws' });
      }
      if (url.includes('search.messages')) {
        return jsonResp({ ok: true, messages: { matches: [] } });
      }
      return jsonResp({ ok: true });
    };

    const listener = new SlackSocketListener({
      store,
      loadEnv: () => VALID_ENV,
      detectExternalListener: async () => false,
      createWebSocket: createWs,
      fetchImpl: fetchMock,
      handshakeTimeoutMs: 100,
      frameTimeoutMs: 200,
      pingGraceMs: 80,
      watchdogIntervalMs: 40,
      random: () => 0,
    });
    listeners.push(listener);

    await listener.start();
    expect(createWs).toHaveBeenCalledTimes(1);
    const ws = sockets[0];
    expect(ws).toBeDefined();
    if (!ws) return;

    ws.emit('message', { data: JSON.stringify({ type: 'hello' }) });
    expect(listener.getState().status).toBe('connected');

    // Advance well past frameTimeoutMs + pingGraceMs on a quiet workspace: must stay connected with 0 reconnects!
    await vi.advanceTimersByTimeAsync(1_000);
    expect(ws.closed).toBe(false);
    expect(listener.getState().status).toBe('connected');
    expect(createWs).toHaveBeenCalledTimes(1);

    // If the underlying socket silently leaves OPEN (readyState=3) without emitting `close`, watchdog still recovers it
    ws.readyState = 3;
    await vi.advanceTimersByTimeAsync(50);
    expect(listener.getState().status).toBe('error');
  });

  it('caches disconnected getApiClient() by envFilePath + mtimeMs and refreshes only on config change', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'spacefold-slack-env-'));
    try {
      const envPath = join(tempDir, '.env');
      writeFileSync(
        envPath,
        'SLACK_APP_TOKEN=xapp-1-A123-0001-token\nSLACK_USER_TOKEN=xoxp-111-222-333-token\n',
        'utf8',
      );
      const store = new SlackInboxStore(':memory:');
      stores.push(store);

      const userInfoCalls: string[] = [];
      const fetchMock: FetchLike = async (url) => {
        if (url.includes('users.info')) {
          const uid = new URL(url).searchParams.get('user') ?? '';
          userInfoCalls.push(uid);
          return jsonResp({ ok: true, user: { id: uid, real_name: 'Alice' } });
        }
        return jsonResp({ ok: true });
      };

      const listener = new SlackSocketListener({
        store,
        loadEnv: () => loadSlackEnv({ envFilePath: envPath, processEnv: {} }),
        fetchImpl: fetchMock,
      });
      listeners.push(listener);

      // Disconnected state: repeated getApiClient() calls reuse the exact same instance & L1 memory cache
      const client1 = listener.getApiClient();
      const client2 = listener.getApiClient();
      expect(client1).not.toBeNull();
      expect(client2).toBe(client1);

      expect(await client1?.resolveUserName('U_CACHE')).toBe('Alice');
      expect(await client2?.resolveUserName('U_CACHE')).toBe('Alice');
      expect(userInfoCalls).toEqual(['U_CACHE']);

      // Rotating token + updating file mtime invalidates cache cleanly
      writeFileSync(
        envPath,
        'SLACK_APP_TOKEN=xapp-1-A123-0001-token\nSLACK_USER_TOKEN=xoxp-999-888-777-rotated\n',
        'utf8',
      );
      const bumped = new Date(Date.now() + 5_000);
      utimesSync(envPath, bumped, bumped);

      const client3 = listener.getApiClient();
      expect(client3).not.toBeNull();
      expect(client3).not.toBe(client1);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('prevents real-time TOCTOU duplicate todos when a self-reply arrives while async message enrichment is in flight', async () => {
    const store = new SlackInboxStore(':memory:');
    stores.push(store);

    const sockets: FakeWebSocket[] = [];
    const newTodoEvents: number[] = [];
    let releaseUserInfo!: () => void;
    const userInfoGate = new Promise<void>((resolve) => {
      releaseUserInfo = resolve;
    });

    const fetchMock: FetchLike = async (url) => {
      if (url.includes('auth.test')) {
        return jsonResp({ ok: true, user_id: 'U_ME', user: 'lu', team: 'Spacefold', url: 'https://sf.slack.com' });
      }
      if (url.includes('apps.connections.open')) {
        return jsonResp({ ok: true, url: 'wss://slack.example/toctou' });
      }
      if (url.includes('users.info')) {
        await userInfoGate;
        return jsonResp({ ok: true, user: { id: 'U_ALICE', real_name: 'Alice' } });
      }
      if (url.includes('search.messages')) {
        return jsonResp({ ok: true, messages: { matches: [] } });
      }
      return jsonResp({ ok: true });
    };

    const listener = new SlackSocketListener({
      store,
      loadEnv: () => VALID_ENV,
      detectExternalListener: async () => false,
      createWebSocket: () => {
        const ws = new FakeWebSocket();
        sockets.push(ws);
        return ws;
      },
      fetchImpl: fetchMock,
      onNewTodos: (todos) => newTodoEvents.push(todos.length),
    });
    listeners.push(listener);

    await listener.start();
    const ws = sockets[0];
    expect(ws).toBeDefined();
    if (!ws) return;
    ws.emit('message', { data: JSON.stringify({ type: 'hello' }) });
    await new Promise((r) => setTimeout(r, 10));

    // 1. Incoming DM arrives and pauses on async users.info enrichment
    ws.emit('message', {
      data: JSON.stringify({
        type: 'events_api',
        envelope_id: 'env-race-1',
        payload: {
          event_id: 'EvRace1',
          event: {
            type: 'message',
            channel: 'D_RACE',
            channel_type: 'im',
            user: 'U_ALICE',
            text: 'are you there?',
            ts: '1700005000.000100',
          },
        },
      }),
    });

    // 2. Before users.info completes, user's own reply arrives from another client and records watermark
    ws.emit('message', {
      data: JSON.stringify({
        type: 'events_api',
        envelope_id: 'env-race-2',
        payload: {
          event_id: 'EvRace2',
          event: {
            type: 'message',
            channel: 'D_RACE',
            channel_type: 'im',
            user: 'U_ME',
            text: 'yep!',
            ts: '1700005010.000100',
          },
        },
      }),
    });

    // 3. Release async enrichment -> insertTodoIfNew must atomically reject via watermark inside BEGIN IMMEDIATE!
    releaseUserInfo();
    await new Promise((r) => setTimeout(r, 20));

    expect(store.getCounts().pending).toBe(0);
    expect(store.getCounts().total).toBe(0);
    expect(newTodoEvents).toEqual([]);
  });

  it('handles message_changed, message_deleted, and dynamic getFilterPrefs (muted channels/bots & merged allowedBotIds)', async () => {
    const store = new SlackInboxStore(':memory:');
    stores.push(store);

    const sockets: FakeWebSocket[] = [];
    let todosUpdatedCalls = 0;

    const fetchMock: FetchLike = async (url) => {
      if (url.includes('auth.test')) {
        return jsonResp({
          ok: true,
          user_id: 'U_ME',
          user: 'lu',
          team: 'Spacefold',
          url: 'https://sf.slack.com',
        });
      }
      if (url.includes('apps.connections.open')) {
        return jsonResp({ ok: true, url: 'wss://slack.example/ws-lifecycle' });
      }
      if (url.includes('users.info')) {
        return jsonResp({ ok: true, user: { id: 'U_ALICE', real_name: 'Alice' } });
      }
      if (url.includes('conversations.info')) {
        return jsonResp({ ok: true, channel: { id: 'C_ENG', name: 'eng' } });
      }
      if (url.includes('search.messages')) {
        return jsonResp({ ok: true, messages: { matches: [] } });
      }
      return jsonResp({ ok: true });
    };

    const listener = new SlackSocketListener({
      store,
      loadEnv: () => ({
        ...VALID_ENV,
        allowedBotIds: new Set(['B_ENV_ALLOWED', 'B_MUTED_OVERRIDE']),
      }),
      getFilterPrefs: () => ({
        mutedChannelIds: ['C_MUTED'],
        mutedBotIds: ['B_MUTED_OVERRIDE'],
        allowedBotIds: ['B_PREF_ALLOWED'],
      }),
      detectExternalListener: async () => false,
      createWebSocket: () => {
        const ws = new FakeWebSocket();
        sockets.push(ws);
        return ws;
      },
      fetchImpl: fetchMock,
      onTodosUpdated: () => {
        todosUpdatedCalls += 1;
      },
    });
    listeners.push(listener);

    await listener.start();
    const ws = sockets[0];
    expect(ws).toBeDefined();
    if (!ws) return;
    ws.emit('message', { data: JSON.stringify({ type: 'hello' }) });
    await new Promise((r) => setTimeout(r, 15));

    // 1. Muted channel message is ignored
    ws.emit('message', {
      data: JSON.stringify({
        type: 'events_api',
        envelope_id: 'env-muted-ch',
        payload: {
          event: {
            type: 'message',
            channel: 'C_MUTED',
            channel_type: 'channel',
            user: 'U_ALICE',
            text: '<@U_ME> muted channel alert',
            ts: '1700006001.000100',
          },
        },
      }),
    });

    // 2. Bot in BOTH env.allowedBotIds and prefs.mutedBotIds is blocked
    ws.emit('message', {
      data: JSON.stringify({
        type: 'events_api',
        envelope_id: 'env-muted-bot',
        payload: {
          event: {
            type: 'message',
            channel: 'C_ENG',
            channel_type: 'channel',
            user: 'U_ALICE',
            bot_id: 'B_MUTED_OVERRIDE',
            text: '<@U_ME> muted bot alert',
            ts: '1700006002.000100',
          },
        },
      }),
    });

    // 3. Bot in prefs.allowedBotIds with file attachment is ingested with botId & redacted files
    ws.emit('message', {
      data: JSON.stringify({
        type: 'events_api',
        envelope_id: 'env-ok-bot',
        payload: {
          event: {
            type: 'message',
            channel: 'C_ENG',
            channel_type: 'channel',
            user: 'U_ALICE',
            bot_id: 'B_PREF_ALLOWED',
            text: '<@U_ME> initial text',
            ts: '1700006003.000100',
            files: [
              {
                id: 'F_RT1',
                name: 'pic.png',
                mimetype: 'image/png',
                size: 512,
                url_private: 'https://files.slack.com/files-pri/T1-F_RT1/pic.png',
              },
            ],
          },
        },
      }),
    });
    await new Promise((r) => setTimeout(r, 25));

    const list = store.listTodos('pending');
    expect(list.items).toHaveLength(1);
    const todo = list.items[0];
    expect(todo?.botId).toBe('B_PREF_ALLOWED');
    expect(todo?.files).toEqual([
      { id: 'F_RT1', name: 'pic.png', mimetype: 'image/png', size: 512, isImage: true },
    ]);
    const callsBeforeEdit = todosUpdatedCalls;

    // 4. `message_changed` updates text, displayText, editedAt and triggers onTodosUpdated
    ws.emit('message', {
      data: JSON.stringify({
        type: 'events_api',
        envelope_id: 'env-edit-1',
        payload: {
          event: {
            type: 'message',
            subtype: 'message_changed',
            channel: 'C_ENG',
            message: {
              ts: '1700006003.000100',
              text: '<@U_ME> edited text',
              user: 'U_ALICE',
              edited: { user: 'U_ALICE', ts: '1700006010.000100' },
            },
          },
        },
      }),
    });
    await new Promise((r) => setTimeout(r, 20));
    const editedTodo = todo ? store.getTodoById(todo.id) : null;
    expect(editedTodo?.displayText).toContain('edited text');
    expect(editedTodo?.editedAt).toBe(1700006010000);
    expect(todosUpdatedCalls).toBeGreaterThan(callsBeforeEdit);

    // 5. `message_deleted` marks todo as deleted and triggers onTodosUpdated
    const callsBeforeDelete = todosUpdatedCalls;
    ws.emit('message', {
      data: JSON.stringify({
        type: 'events_api',
        envelope_id: 'env-del-1',
        payload: {
          event: {
            type: 'message',
            subtype: 'message_deleted',
            channel: 'C_ENG',
            deleted_ts: '1700006003.000100',
          },
        },
      }),
    });
    await new Promise((r) => setTimeout(r, 20));
    const deletedTodo = todo ? store.getTodoById(todo.id) : null;
    expect(deletedTodo?.isDeleted).toBe(true);
    expect(todosUpdatedCalls).toBeGreaterThan(callsBeforeDelete);

    // 6. Untracked `message_changed` & `message_deleted` skip update/broadcast fast-path
    const callsBeforeUntracked = todosUpdatedCalls;
    ws.emit('message', {
      data: JSON.stringify({
        type: 'events_api',
        envelope_id: 'env-untracked-edit',
        payload: {
          event: {
            type: 'message',
            subtype: 'message_changed',
            channel: 'C_ENG',
            message: { ts: '1700009999.000100', text: 'unrelated channel edit' },
          },
        },
      }),
    });
    ws.emit('message', {
      data: JSON.stringify({
        type: 'events_api',
        envelope_id: 'env-untracked-del',
        payload: {
          event: {
            type: 'message',
            subtype: 'message_deleted',
            channel: 'C_ENG',
            deleted_ts: '1700009999.000100',
          },
        },
      }),
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(todosUpdatedCalls).toBe(callsBeforeUntracked);

    // 7. Scheduled snooze wakeup proactively wakes due todo and calls onTodosUpdated
    const nowMs = Date.now();
    const snoozeItem = store.insertTodoIfNew({
      source: 'mention',
      channelId: 'C_ENG',
      channelName: '#eng',
      channelType: 'channel',
      messageTs: '1700007777.000100',
      threadTs: null,
      senderId: 'U_ALICE',
      senderName: 'Alice',
      text: 'wake me up soon',
      displayText: 'wake me up soon',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: nowMs,
      nowMs,
    });
    expect(snoozeItem.inserted).toBe(true);
    store.updateStatus(snoozeItem.id, 'snoozed', { until: String(nowMs + 30), nowMs });
    const callsBeforeWake = todosUpdatedCalls;
    listener.scheduleSnoozeWakeup();
    await new Promise((r) => setTimeout(r, 80));
    expect(store.getTodoById(snoozeItem.id)?.status).toBe('pending');
    expect(todosUpdatedCalls).toBeGreaterThan(callsBeforeWake);

    await listener.stopAndDrain(500);
  });

  it('suppresses desktop onNewTodos notifications for managedHandoffChannelIds without deleting stored SQLite todos', async () => {
    const store = new SlackInboxStore(':memory:');
    stores.push(store);
    let socket: FakeWebSocket | null = null;
    const newTodoNotifications: string[] = [];
    const suppressedEvents: Array<{ channelId: string; reason: string; count: number }> = [];
    let todosUpdatedCount = 0;

    const fetchImpl: FetchLike = async (url) => {
      if (url.includes('auth.test')) {
        return jsonResp({
          ok: true,
          user_id: 'U_ME',
          user: 'dev',
          team: 'DemoTeam',
          url: 'https://demo.slack.com/',
        });
      }
      if (url.includes('apps.connections.open')) {
        return jsonResp({ ok: true, url: 'wss://wss-primary.slack.com/link/?ticket=t1' });
      }
      if (url.includes('users.info')) {
        return jsonResp({
          ok: true,
          user: { id: 'U_ALICE', name: 'alice', profile: { display_name: 'Alice' } },
        });
      }
      if (url.includes('conversations.info')) {
        const ch = url.includes('C_MANAGED') ? 'C_MANAGED' : 'C_NORMAL';
        return jsonResp({
          ok: true,
          channel: { id: ch, name: ch === 'C_MANAGED' ? 'eng-pr' : 'general', is_channel: true },
        });
      }
      if (url.includes('users.list')) {
        return jsonResp({ ok: true, members: [] });
      }
      if (url.includes('usergroups.list')) {
        return jsonResp({ ok: true, usergroups: [] });
      }
      if (url.includes('search.messages')) {
        return jsonResp({ ok: true, messages: { matches: [] } });
      }
      if (url.includes('conversations.list')) {
        return jsonResp({ ok: true, channels: [] });
      }
      return jsonResp({ ok: true });
    };

    const listener = new SlackSocketListener({
      store,
      loadEnv: () => VALID_ENV,
      detectExternalListener: async () => false,
      fetchImpl,
      createWebSocket: () => {
        socket = new FakeWebSocket();
        return socket;
      },
      getManagedHandoffChannelIds: () => new Set(['C_MANAGED']),
      onTodosUpdated: () => {
        todosUpdatedCount += 1;
      },
      onNewTodos: (todos) => {
        for (const t of todos) {
          newTodoNotifications.push(t.channelId);
        }
      },
      onManagedChannelSuppressed: (info) => {
        suppressedEvents.push({
          channelId: info.channelId,
          reason: info.reason,
          count: info.todos.length,
        });
      },
    });
    listeners.push(listener);

    await listener.start();
    const ws = socket as FakeWebSocket | null;
    if (!ws) throw new Error('Expected FakeWebSocket');
    ws.emit('message', { data: JSON.stringify({ type: 'hello' }) });
    await new Promise((r) => setTimeout(r, 20));

    // Message in managed channel -> stored in SQLite + counts updated, but desktop notification suppressed
    ws.emit('message', {
      data: JSON.stringify({
        type: 'events_api',
        envelope_id: 'env-managed-1',
        payload: {
          event: {
            type: 'message',
            channel: 'C_MANAGED',
            channel_type: 'channel',
            user: 'U_ALICE',
            text: '<@U_ME> PR review ping in managed channel',
            ts: '1700090001.000100',
          },
        },
      }),
    });

    // Message in normal channel -> stored AND notifies normally
    ws.emit('message', {
      data: JSON.stringify({
        type: 'events_api',
        envelope_id: 'env-normal-1',
        payload: {
          event: {
            type: 'message',
            channel: 'C_NORMAL',
            channel_type: 'channel',
            user: 'U_ALICE',
            text: '<@U_ME> Normal mention ping',
            ts: '1700090002.000100',
          },
        },
      }),
    });

    await new Promise((r) => setTimeout(r, 40));

    const stored = store.listTodos('pending');
    expect(stored.items.map((it) => it.channelId).sort()).toEqual(['C_MANAGED', 'C_NORMAL']);
    expect(todosUpdatedCount).toBeGreaterThanOrEqual(2);
    expect(newTodoNotifications).toEqual(['C_NORMAL']);
    expect(suppressedEvents).toEqual([
      { channelId: 'C_MANAGED', reason: 'managed_handoff', count: 1 },
    ]);

    await listener.stopAndDrain(500);
  });

  it('ingests Block Kit Socket Mode messages, updates via Block Kit message_changed, and heals empty-text stored todos during syncNow without mutating status', async () => {
    const store = new SlackInboxStore(':memory:');
    stores.push(store);

    // Seed two pre-existing empty-text todos:
    // 1. A streaming placeholder in the sync window (marked `snoozed` to ensure status is preserved!)
    const nowSec = Math.floor(Date.now() / 1000);
    const streamingTs = `${nowSec - 60}.000100`;
    const historicalTs = '1700000050.000100';
    const brokenTs = '1700000040.000100';

    const streamingPlaceholder = store.insertTodoIfNew({
      source: 'dm',
      channelId: 'D0000BRIEF1',
      channelName: 'DM · BriefBot',
      channelType: 'im',
      messageTs: streamingTs,
      threadTs: null,
      senderId: 'U0000BOT01',
      senderName: 'BriefBot',
      botId: 'B0000BRIEF1',
      text: '',
      displayText: '',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: (nowSec - 60) * 1000,
    });
    const historicalEmpty = store.insertTodoIfNew({
      source: 'dm',
      channelId: 'D0000HIST01',
      channelName: 'DM · BriefBot',
      channelType: 'im',
      messageTs: historicalTs,
      threadTs: null,
      senderId: 'U0000BOT01',
      senderName: 'BriefBot',
      botId: 'B0000BRIEF1',
      text: '',
      displayText: '',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: 1700000050000,
    });
    const failingEmpty = store.insertTodoIfNew({
      source: 'dm',
      channelId: 'D0000FAIL01',
      channelName: 'DM · BriefBot',
      channelType: 'im',
      messageTs: brokenTs,
      threadTs: null,
      senderId: 'U0000BOT01',
      senderName: 'BriefBot',
      botId: 'B0000BRIEF1',
      text: '',
      displayText: '',
      permalink: null,
      hasFiles: false,
      messageCreatedAt: 1700000040000,
    });
    expect(streamingPlaceholder.inserted && historicalEmpty.inserted && failingEmpty.inserted).toBe(
      true,
    );
    store.updateStatus(streamingPlaceholder.id, 'snoozed', { until: '2h' });
    store.markDone(historicalEmpty.id, 'reviewed earlier');

    let socket: FakeWebSocket | null = null;
    let todosUpdatedCount = 0;

    const fetchImpl: FetchLike = async (url) => {
      if (url.includes('auth.test')) {
        return jsonResp({
          ok: true,
          user_id: 'U0000ME0001',
          user: 'dev',
          team: 'DemoTeam',
          url: 'https://demo.slack.com/',
        });
      }
      if (url.includes('apps.connections.open')) {
        return jsonResp({ ok: true, url: 'wss://slack.example/ws-blockkit' });
      }
      if (url.includes('users.info')) {
        const uid = new URL(url).searchParams.get('user') ?? '';
        return jsonResp({
          ok: true,
          user: {
            id: uid,
            profile: { display_name: uid === 'U0000BOT01' ? 'BriefBot' : 'Teammate' },
          },
        });
      }
      if (url.includes('conversations.info')) {
        return jsonResp({
          ok: true,
          channel: { id: 'D0000LIVE01', is_im: true, user: 'U0000BOT01' },
        });
      }
      if (url.includes('search.messages')) {
        const q = new URL(url).searchParams.get('query') ?? '';
        if (q === 'is:dm') {
          return jsonResp({
            ok: true,
            messages: {
              matches: [
                {
                  ts: streamingTs,
                  user: 'U0000BOT01',
                  bot_id: 'B0000BRIEF1',
                  text: '',
                  blocks: [
                    {
                      type: 'container',
                      title: { type: 'plain_text', text: 'Streamed Brief' },
                      child_blocks: [
                        {
                          type: 'section',
                          text: { type: 'mrkdwn', text: 'Ready for <@U0000ME0001>' },
                        },
                      ],
                    },
                  ],
                  channel: { id: 'D0000BRIEF1', is_im: true },
                },
              ],
            },
          });
        }
        return jsonResp({ ok: true, messages: { matches: [] } });
      }
      if (url.includes('conversations.history')) {
        const ch = new URL(url).searchParams.get('channel') ?? '';
        if (ch === 'D0000FAIL01') {
          throw new Error('transient network failure');
        }
        if (ch === 'D0000HIST01') {
          return jsonResp({
            ok: true,
            messages: [
              {
                ts: historicalTs,
                user: 'U0000BOT01',
                text: '',
                blocks: [
                  {
                    type: 'container',
                    title: { type: 'plain_text', text: 'Historical Morning Brief' },
                    subtitle: { type: 'plain_text', text: '3 key highlights' },
                    child_blocks: [
                      {
                        type: 'section',
                        text: { type: 'mrkdwn', text: 'Check <@U0000ME0001> notes' },
                      },
                    ],
                  },
                ],
              },
            ],
          });
        }
        return jsonResp({ ok: true, messages: [] });
      }
      return jsonResp({ ok: true });
    };

    const listener = new SlackSocketListener({
      store,
      loadEnv: () => ({
        ...VALID_ENV,
        allowedBotIds: new Set(['B0000BRIEF1']),
      }),
      detectExternalListener: async () => false,
      fetchImpl,
      createWebSocket: () => {
        socket = new FakeWebSocket();
        return socket;
      },
      onTodosUpdated: () => {
        todosUpdatedCount += 1;
      },
    });
    listeners.push(listener);

    await listener.start();
    const ws = socket as FakeWebSocket | null;
    if (!ws) throw new Error('Expected FakeWebSocket');

    // 1. Hello triggers catch-up syncNow -> heals BOTH streaming placeholder (via candidate backfill)
    //    AND historical empty todo (via bounded listEmptyTextTodos + fetchSingleMessageText),
    //    surviving D0000FAIL01 error without mutating statuses!
    ws.emit('message', { data: JSON.stringify({ type: 'hello' }) });
    await new Promise((r) => setTimeout(r, 40));

    const healedStream = store.getTodoById(streamingPlaceholder.id);
    expect(healedStream?.status).toBe('snoozed');
    expect(healedStream?.displayText).toBe('*Streamed Brief*\n\nReady for <@U0000ME0001|Teammate>');

    const healedHist = store.getTodoById(historicalEmpty.id);
    expect(healedHist?.status).toBe('done');
    expect(healedHist?.note).toBe('reviewed earlier');
    expect(healedHist?.displayText).toBe(
      '*Historical Morning Brief*\n3 key highlights\n\nCheck <@U0000ME0001|Teammate> notes',
    );
    expect(todosUpdatedCount).toBeGreaterThanOrEqual(1);

    // 2. Real-time Socket Mode event with empty `text` and Block Kit `blocks`
    ws.emit('message', {
      data: JSON.stringify({
        type: 'events_api',
        envelope_id: 'env-bk-1',
        payload: {
          event: {
            type: 'message',
            channel: 'D0000LIVE01',
            channel_type: 'im',
            user: 'U0000BOT01',
            bot_id: 'B0000BRIEF1',
            text: '',
            ts: '1700099001.000100',
            blocks: [
              {
                type: 'header',
                text: { type: 'plain_text', text: 'Initial Brief' },
              },
            ],
          },
        },
      }),
    });
    await new Promise((r) => setTimeout(r, 30));

    const liveItems = store.listTodos('pending').items;
    const liveTodo = liveItems.find((t) => t.messageTs === '1700099001.000100');
    expect(liveTodo?.displayText).toBe('*Initial Brief*');

    // 3. Real-time `message_changed` with empty `text` and updated Block Kit `container`
    ws.emit('message', {
      data: JSON.stringify({
        type: 'events_api',
        envelope_id: 'env-bk-edit-1',
        payload: {
          event: {
            type: 'message',
            subtype: 'message_changed',
            channel: 'D0000LIVE01',
            message: {
              ts: '1700099001.000100',
              user: 'U0000BOT01',
              text: '',
              blocks: [
                {
                  type: 'container',
                  title: { type: 'plain_text', text: 'Final Morning Brief' },
                  child_blocks: [
                    {
                      type: 'section',
                      text: { type: 'mrkdwn', text: 'Updated items ready' },
                    },
                  ],
                },
              ],
              edited: { user: 'U0000BOT01', ts: '1700099010.000100' },
            },
          },
        },
      }),
    });
    await new Promise((r) => setTimeout(r, 30));

    const updatedLive = liveTodo ? store.getTodoById(liveTodo.id) : null;
    expect(updatedLive?.displayText).toBe('*Final Morning Brief*\n\nUpdated items ready');
    expect(updatedLive?.editedAt).toBe(1700099010000);

    await listener.stopAndDrain(500);
  });
});
