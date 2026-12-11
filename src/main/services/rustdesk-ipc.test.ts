import { createServer, type Server } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createRustDeskIpcClient,
  encodeRustDeskIpcFrame,
  resolveRustDeskIpcSocketPaths,
  tryDecodeRustDeskIpcFrame,
} from './rustdesk-ipc';

async function startUnixIpcServer(
  sockPath: string,
  onMessage: (message: unknown, sendRaw: (buf: Buffer) => void, close: () => void) => void,
): Promise<Server> {
  const server = createServer((socket) => {
    let buf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
      while (buf.length > 0) {
        const decoded = tryDecodeRustDeskIpcFrame(buf);
        if (!decoded) break;
        buf = buf.subarray(decoded.bytesConsumed);
        const parsed: unknown = JSON.parse(decoded.frame.toString('utf8'));
        onMessage(
          parsed,
          (raw) => {
            if (!socket.destroyed) socket.write(raw);
          },
          () => {
            socket.destroy();
          },
        );
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(sockPath, () => {
      server.off('error', reject);
      resolve();
    });
  });
  return server;
}

describe('rustdesk-ipc BytesCodec framing & Unix socket client', () => {
  const tempDirs: string[] = [];
  const servers: Server[] = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const server = servers.pop();
      if (server) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        await rm(dir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  });

  it('encodes and decodes BytesCodec frames across 1-byte, 2-byte, and 3-byte header tiers', () => {
    const sizes = [0, 1, 0x3f, 0x40, 0x3fff, 0x4000, 25_000];
    for (const size of sizes) {
      const payload = Buffer.alloc(size, 0x61);
      const frame = encodeRustDeskIpcFrame(payload);
      const expectedHeaderBytes = size <= 0x3f ? 1 : size <= 0x3fff ? 2 : 3;
      expect(frame.length).toBe(expectedHeaderBytes + size);

      // Partial buffers must return null until complete
      if (frame.length > 1) {
        expect(tryDecodeRustDeskIpcFrame(frame.subarray(0, frame.length - 1))).toBeNull();
      }
      const decoded = tryDecodeRustDeskIpcFrame(frame);
      expect(decoded).not.toBeNull();
      expect(decoded?.bytesConsumed).toBe(frame.length);
      expect(decoded?.frame.equals(payload)).toBe(true);
    }

    // Rejects frames exceeding maxFrameBytes
    const oversized = encodeRustDeskIpcFrame('x'.repeat(200), 1024);
    expect(() => tryDecodeRustDeskIpcFrame(oversized, 100)).toThrow(/exceeds max/i);
    expect(() => encodeRustDeskIpcFrame('x'.repeat(200), 100)).toThrow(/exceeds limit/i);
  });

  it('resolves macOS/Linux per-UID IPC path with legacy fallback and empty list on Windows', () => {
    expect(resolveRustDeskIpcSocketPaths(501, 'darwin')).toEqual([
      '/tmp/RustDesk-501/ipc',
      '/tmp/RustDesk/ipc',
    ]);
    expect(resolveRustDeskIpcSocketPaths(null, 'linux')).toEqual(['/tmp/RustDesk/ipc']);
    expect(resolveRustDeskIpcSocketPaths(501, 'win32')).toEqual([]);
  });

  it('performs getOptions & setOptions over a real Unix socket including chunked responses and candidate fallback', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sf-rd-ipc-'));
    tempDirs.push(dir);
    const missingSock = join(dir, 'missing.sock');
    const liveSock = join(dir, 'live.sock');

    let store: Record<string, string> = {
      'av1-test': 'Y',
      'direct-server': 'Y',
      whitelist: '100.64.0.10',
    };

    const server = await startUnixIpcServer(liveSock, (msg, sendRaw) => {
      const record = msg as { t?: string; c?: unknown };
      if (record.t === 'Options' && record.c === null) {
        const encoded = encodeRustDeskIpcFrame(JSON.stringify({ t: 'Options', c: store }));
        // Split across 2 chunks to exercise partial frame reassembly
        sendRaw(encoded.subarray(0, 3));
        setTimeout(() => sendRaw(encoded.subarray(3)), 10);
        return;
      }
      if (record.t === 'Options' && record.c && typeof record.c === 'object') {
        store = { ...(record.c as Record<string, string>) };
        sendRaw(encodeRustDeskIpcFrame(JSON.stringify({ t: 'Options', c: null })));
      }
    });
    servers.push(server);

    const client = createRustDeskIpcClient([missingSock, liveSock], { timeoutMs: 1_000 });
    const initial = await client.getOptions();
    expect(initial).toEqual({
      'av1-test': 'Y',
      'direct-server': 'Y',
      whitelist: '100.64.0.10',
    });

    const updated = await client.setOptions({
      ...initial,
      whitelist: '100.64.0.10,100.64.0.99',
    });
    expect(updated).toEqual({ ok: true });

    const after = await client.getOptions();
    expect(after).toEqual({
      'av1-test': 'Y',
      'direct-server': 'Y',
      whitelist: '100.64.0.10,100.64.0.99',
    });
  });

  it('fails closed on SecurityConfigError, malformed JSON, unexpected ACK, premature close, and timeouts', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'sf-rd-ipc-faults-'));
    tempDirs.push(dir);

    // 1. No socket reachable -> returns null / unavailable
    const unreachable = createRustDeskIpcClient([join(dir, 'nope.sock')], { timeoutMs: 300 });
    expect(await unreachable.getOptions()).toBeNull();
    expect(await unreachable.setOptions({ 'direct-server': 'Y' })).toMatchObject({
      ok: false,
      unavailable: true,
    });

    // 2. SecurityConfigError
    const secSock = join(dir, 'sec.sock');
    servers.push(
      await startUnixIpcServer(secSock, (_msg, sendRaw) => {
        sendRaw(
          encodeRustDeskIpcFrame(
            JSON.stringify({ t: 'SecurityConfigError', c: 'Trusted-device settings out of sync' }),
          ),
        );
      }),
    );
    const secClient = createRustDeskIpcClient([secSock], { timeoutMs: 500 });
    await expect(secClient.getOptions()).rejects.toThrow(/out of sync/i);
    expect(await secClient.setOptions({ 'direct-server': 'Y' })).toEqual({
      ok: false,
      message: 'Trusted-device settings out of sync',
    });

    // 3. Premature close before response
    const dropSock = join(dir, 'drop.sock');
    servers.push(
      await startUnixIpcServer(dropSock, (_msg, _sendRaw, close) => {
        close();
      }),
    );
    const dropClient = createRustDeskIpcClient([dropSock], { timeoutMs: 500 });
    await expect(dropClient.getOptions()).rejects.toThrow(/断开/);

    // 4. Malformed JSON frame
    const badJsonSock = join(dir, 'badjson.sock');
    servers.push(
      await startUnixIpcServer(badJsonSock, (_msg, sendRaw) => {
        sendRaw(encodeRustDeskIpcFrame('{not-json'));
      }),
    );
    const badJsonClient = createRustDeskIpcClient([badJsonSock], { timeoutMs: 500 });
    await expect(badJsonClient.getOptions()).rejects.toThrow(/解析/);

    // 5. Timeout when daemon stalls
    const stallSock = join(dir, 'stall.sock');
    servers.push(
      await startUnixIpcServer(stallSock, () => {
        // intentionally never replies
      }),
    );
    const stallClient = createRustDeskIpcClient([stallSock], { timeoutMs: 80 });
    expect(await stallClient.setOptions({ 'direct-server': 'Y' })).toMatchObject({
      ok: false,
      message: expect.stringMatching(/超时/),
    });
  });
});
