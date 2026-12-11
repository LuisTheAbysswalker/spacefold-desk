import { createConnection, type Socket } from 'node:net';

/**
 * Maximum IPC frame payload accepted from RustDesk's local Unix socket (2 MiB).
 * Protects Electron main process from unbounded allocations on corrupt frames.
 */
export const RUSTDESK_IPC_MAX_FRAME_BYTES = 2 * 1024 * 1024;
export const RUSTDESK_IPC_DEFAULT_TIMEOUT_MS = 1_500;
const RUSTDESK_WIRE_MAX_FRAME_LENGTH = 0x3fff_ffff;

export interface DecodedRustDeskIpcFrame {
  readonly frame: Buffer;
  readonly bytesConsumed: number;
}

export type RustDeskIpcSetResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly message: string; readonly unavailable?: boolean };

export interface RustDeskIpcOptionsAdapter {
  /**
   * Reads the live `[options]` map from RustDesk `--server` over its main IPC socket.
   * Returns `null` when no candidate IPC socket is reachable (service not running).
   * Throws when a reachable daemon returns a protocol or security error.
   */
  getOptions(): Promise<Record<string, string> | null>;
  /**
   * Atomically updates `[options]` inside RustDesk `--server` via `Data::Options(Some(...))`.
   * RustDesk writes the user config file immediately before ACKing and its background
   * `sync_and_watch_config_dir` loop propagates the change up to the root `service` daemon.
   */
  setOptions(options: Readonly<Record<string, string>>): Promise<RustDeskIpcSetResult>;
}

/**
 * Resolves the candidate Unix domain socket paths for RustDesk `--server`'s main IPC (`postfix = ""`).
 * Matches `hbb_common::config::Config::ipc_path("")`:
 * - RustDesk 1.5+: `/tmp/RustDesk-<uid>/ipc`
 * - Legacy fallback: `/tmp/RustDesk/ipc`
 */
export function resolveRustDeskIpcSocketPaths(
  uid: number | null,
  platform: NodeJS.Platform = process.platform,
): string[] {
  if (platform !== 'darwin' && platform !== 'linux') {
    return [];
  }
  const paths: string[] = [];
  if (uid !== null && Number.isInteger(uid) && uid >= 0) {
    paths.push(`/tmp/RustDesk-${uid}/ipc`);
  }
  paths.push('/tmp/RustDesk/ipc');
  return paths;
}

/**
 * Encodes a payload using RustDesk's `hbb_common::bytes_codec::BytesCodec` variable-length header.
 */
export function encodeRustDeskIpcFrame(
  payload: string | Buffer,
  maxFrameBytes: number = RUSTDESK_IPC_MAX_FRAME_BYTES,
): Buffer {
  const body = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
  const len = body.length;
  const effectiveMax = Math.min(maxFrameBytes, RUSTDESK_WIRE_MAX_FRAME_LENGTH);
  if (len > effectiveMax) {
    throw new Error(`RustDesk IPC frame length (${len}) exceeds limit (${effectiveMax})`);
  }

  let header: Buffer;
  if (len <= 0x3f) {
    header = Buffer.from([(len << 2) & 0xff]);
  } else if (len <= 0x3fff) {
    header = Buffer.alloc(2);
    header.writeUInt16LE(((len << 2) | 0x1) >>> 0, 0);
  } else if (len <= 0x3f_ffff) {
    const packed = ((len << 2) | 0x2) >>> 0;
    header = Buffer.from([packed & 0xff, (packed >>> 8) & 0xff, (packed >>> 16) & 0xff]);
  } else {
    header = Buffer.alloc(4);
    header.writeUInt32LE(((len << 2) | 0x3) >>> 0, 0);
  }

  return Buffer.concat([header, body]);
}

/**
 * Attempts to decode one complete `BytesCodec` frame from the beginning of `buffer`.
 * Returns `null` when more bytes are needed.
 */
export function tryDecodeRustDeskIpcFrame(
  buffer: Buffer,
  maxFrameBytes: number = RUSTDESK_IPC_MAX_FRAME_BYTES,
): DecodedRustDeskIpcFrame | null {
  if (buffer.length === 0) {
    return null;
  }
  const firstByte = buffer[0] ?? 0;
  const headLen = (firstByte & 0x3) + 1;
  if (buffer.length < headLen) {
    return null;
  }

  let packed = firstByte;
  if (headLen > 1) {
    packed |= (buffer[1] ?? 0) << 8;
  }
  if (headLen > 2) {
    packed |= (buffer[2] ?? 0) << 16;
  }
  if (headLen > 3) {
    packed |= (buffer[3] ?? 0) << 24;
  }
  const payloadLen = packed >>> 2;

  if (payloadLen > maxFrameBytes) {
    throw new Error(`RustDesk IPC frame length (${payloadLen}) exceeds max (${maxFrameBytes})`);
  }
  const totalLen = headLen + payloadLen;
  if (buffer.length < totalLen) {
    return null;
  }

  return {
    frame: buffer.subarray(headLen, totalLen),
    bytesConsumed: totalLen,
  };
}

class SocketUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SocketUnavailableError';
  }
}

const UNAVAILABLE_ERRNO_CODES = new Set(['ENOENT', 'ECONNREFUSED', 'ENOTSOCK']);

function isUnavailableSocketError(err: unknown): boolean {
  if (err instanceof SocketUnavailableError) {
    return true;
  }
  const code = (err as NodeJS.ErrnoException | null)?.code;
  return typeof code === 'string' && UNAVAILABLE_ERRNO_CODES.has(code);
}

function sendSingleRustDeskIpcRequest(
  socketPath: string,
  requestPayload: unknown,
  timeoutMs: number,
  maxFrameBytes: number,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let connected = false;
    let recvBuffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    let socket: Socket | null = null;

    const timer = setTimeout(() => {
      finishError(new Error(`RustDesk IPC 请求超时 (${timeoutMs}ms)`));
    }, timeoutMs);

    const cleanup = (): void => {
      clearTimeout(timer);
      if (socket) {
        socket.removeAllListeners();
        socket.destroy();
        socket = null;
      }
    };

    const finishResolve = (value: unknown): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };

    const finishError = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    let encoded: Buffer;
    try {
      encoded = encodeRustDeskIpcFrame(JSON.stringify(requestPayload), maxFrameBytes);
    } catch (err: unknown) {
      finishError(err instanceof Error ? err : new Error('RustDesk IPC 帧编码失败'));
      return;
    }

    socket = createConnection({ path: socketPath });

    socket.once('connect', () => {
      connected = true;
      socket?.write(encoded, (writeErr) => {
        if (writeErr) {
          finishError(writeErr);
        }
      });
    });

    socket.on('data', (chunk: Buffer) => {
      if (settled) return;
      if (recvBuffer.length + chunk.length > maxFrameBytes + 4) {
        finishError(new Error('RustDesk IPC 响应体积超过上限'));
        return;
      }
      recvBuffer = recvBuffer.length === 0 ? chunk : Buffer.concat([recvBuffer, chunk]);

      try {
        const decoded = tryDecodeRustDeskIpcFrame(recvBuffer, maxFrameBytes);
        if (!decoded) return;
        const text = decoded.frame.toString('utf8');
        const parsed: unknown = JSON.parse(text);
        finishResolve(parsed);
      } catch (err: unknown) {
        finishError(
          err instanceof Error
            ? new Error(`解析 RustDesk IPC 响应失败: ${err.message}`)
            : new Error('解析 RustDesk IPC 响应失败'),
        );
      }
    });

    socket.once('error', (err: NodeJS.ErrnoException) => {
      if (!connected && isUnavailableSocketError(err)) {
        finishError(new SocketUnavailableError(err.message));
        return;
      }
      finishError(err);
    });

    socket.once('close', () => {
      if (!settled) {
        finishError(
          connected
            ? new Error('RustDesk IPC 连接在收到响应前已断开')
            : new SocketUnavailableError('RustDesk IPC 套接字不可用'),
        );
      }
    });
  });
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseSecurityConfigError(response: unknown): string | null {
  if (!isPlainRecord(response)) return null;
  if (response.t === 'SecurityConfigError') {
    return typeof response.c === 'string' && response.c.trim().length > 0
      ? response.c.trim()
      : '远控核心拒绝了安全配置修改';
  }
  return null;
}

function parseOptionsRecord(response: unknown): Record<string, string> {
  const securityErr = parseSecurityConfigError(response);
  if (securityErr !== null) {
    throw new Error(securityErr);
  }
  if (!isPlainRecord(response) || response.t !== 'Options' || !isPlainRecord(response.c)) {
    throw new Error('RustDesk IPC 返回了非预期的 Options 数据格式');
  }
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(response.c)) {
    if (typeof value === 'string') {
      result[key] = value;
    }
  }
  return result;
}

/**
 * Creates a RustDesk main-IPC options adapter trying each candidate socket path in order.
 */
export function createRustDeskIpcClient(
  socketPaths: readonly string[],
  options: {
    readonly timeoutMs?: number;
    readonly maxFrameBytes?: number;
  } = {},
): RustDeskIpcOptionsAdapter {
  const timeoutMs = options.timeoutMs ?? RUSTDESK_IPC_DEFAULT_TIMEOUT_MS;
  const maxFrameBytes = options.maxFrameBytes ?? RUSTDESK_IPC_MAX_FRAME_BYTES;

  return {
    async getOptions(): Promise<Record<string, string> | null> {
      for (const socketPath of socketPaths) {
        try {
          const response = await sendSingleRustDeskIpcRequest(
            socketPath,
            { t: 'Options', c: null },
            timeoutMs,
            maxFrameBytes,
          );
          return parseOptionsRecord(response);
        } catch (err: unknown) {
          if (isUnavailableSocketError(err)) {
            continue;
          }
          throw err;
        }
      }
      return null;
    },

    async setOptions(nextOptions: Readonly<Record<string, string>>): Promise<RustDeskIpcSetResult> {
      for (const socketPath of socketPaths) {
        try {
          const response = await sendSingleRustDeskIpcRequest(
            socketPath,
            { t: 'Options', c: { ...nextOptions } },
            timeoutMs,
            maxFrameBytes,
          );
          const securityErr = parseSecurityConfigError(response);
          if (securityErr !== null) {
            return { ok: false, message: securityErr };
          }
          if (isPlainRecord(response) && response.t === 'Options' && response.c === null) {
            return { ok: true };
          }
          return {
            ok: false,
            message: '远控核心未确认配置写入（返回非预期响应）',
          };
        } catch (err: unknown) {
          if (isUnavailableSocketError(err)) {
            continue;
          }
          return {
            ok: false,
            message: err instanceof Error ? err.message : 'RustDesk IPC 写入配置失败',
          };
        }
      }
      return {
        ok: false,
        unavailable: true,
        message: '未找到可用的远控核心 IPC 通道',
      };
    },
  };
}
