import http, { type ClientRequest, type IncomingMessage } from 'node:http';
import { StringDecoder } from 'node:string_decoder';
import {
  extractErrorInfo,
  parseLoopbackTarget,
  redactBearerSecret,
  type LocalImTransportContext,
} from './http-transport';

const DEFAULT_SSE_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_SSE_INACTIVITY_TIMEOUT_MS = 45_000;
const DEFAULT_RECONNECT_BASE_MS = 1_000;
const DEFAULT_RECONNECT_MAX_MS = 30_000;
const DEFAULT_JITTER_RATIO = 0.25;
const MAX_SSE_BUFFER_BYTES = 3 * 1024 * 1024;

export interface LocalImSseClientOptions {
  readonly getContext: () => LocalImTransportContext;
  readonly isActive: () => boolean;
  readonly onInvalidUrl: (message: string) => void;
  readonly onConnected: () => void;
  readonly onDisconnected: (errorMessage: string, errorCode: string | null) => void;
  readonly onFrame: (eventName: string, dataText: string) => void;
  readonly onReconnectAttempt?: () => void;
  readonly connectTimeoutMs?: number;
  readonly inactivityTimeoutMs?: number;
  readonly reconnectBaseMs?: number;
  readonly reconnectMaxMs?: number;
  readonly jitterRatio?: number;
  readonly random?: () => number;
}

/**
 * Resilient loopback SSE client for `/api/im/v1/events`.
 * Owns UTF-8 SSE line framing, connect timeout, 45s read-inactivity watchdog,
 * exponential backoff + jitter reconnect, and persistent socket error listeners.
 */
export class LocalImSseClient {
  private readonly getContext: () => LocalImTransportContext;
  private readonly isActive: () => boolean;
  private readonly onInvalidUrl: (message: string) => void;
  private readonly onConnected: () => void;
  private readonly onDisconnected: (errorMessage: string, errorCode: string | null) => void;
  private readonly onFrame: (eventName: string, dataText: string) => void;
  private readonly onReconnectAttempt?: () => void;
  private readonly connectTimeoutMs: number;
  private readonly inactivityTimeoutMs: number;
  private readonly reconnectBaseMs: number;
  private readonly reconnectMaxMs: number;
  private readonly jitterRatio: number;
  private readonly random: () => number;

  private generation = 0;
  private sseRequest: ClientRequest | null = null;
  private sseResponse: IncomingMessage | null = null;
  private connected = false;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private watchdogTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;

  constructor(options: LocalImSseClientOptions) {
    this.getContext = options.getContext;
    this.isActive = options.isActive;
    this.onInvalidUrl = options.onInvalidUrl;
    this.onConnected = options.onConnected;
    this.onDisconnected = options.onDisconnected;
    this.onFrame = options.onFrame;
    this.onReconnectAttempt = options.onReconnectAttempt;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_SSE_CONNECT_TIMEOUT_MS;
    this.inactivityTimeoutMs = options.inactivityTimeoutMs ?? DEFAULT_SSE_INACTIVITY_TIMEOUT_MS;
    this.reconnectBaseMs = options.reconnectBaseMs ?? DEFAULT_RECONNECT_BASE_MS;
    this.reconnectMaxMs = options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS;
    this.jitterRatio = options.jitterRatio ?? DEFAULT_JITTER_RATIO;
    this.random = options.random ?? (() => Math.random());
  }

  isLive(): boolean {
    return this.connected && this.sseResponse !== null && !this.sseResponse.destroyed;
  }

  resetBackoff(): void {
    this.reconnectAttempt = 0;
  }

  disconnect(): void {
    this.generation += 1;
    this.clearReconnectTimer();
    this.abortConnection();
  }

  connect(): void {
    if (!this.isActive()) {
      return;
    }
    this.generation += 1;
    this.clearReconnectTimer();
    this.abortConnection();

    const ctx = this.getContext();
    if (!ctx.enabled) {
      return;
    }

    const parsedTarget = parseLoopbackTarget(ctx.url);
    if (!parsedTarget.ok) {
      this.onInvalidUrl(parsedTarget.message);
      return;
    }

    const gen = this.generation;
    let connectionClosed = false;
    const redact = (text: string): string => redactBearerSecret(text, this.getContext().token);

    const disconnectOnce = (errorMessage: string, errorCode: string | null = null): void => {
      if (connectionClosed || gen !== this.generation) {
        return;
      }
      connectionClosed = true;
      this.abortConnection();
      this.handleDisconnected(gen, errorMessage, errorCode);
    };

    const headers: Record<string, string> = {
      Host: parsedTarget.target.hostHeader,
      Accept: 'text/event-stream',
      'Cache-Control': 'no-cache',
    };
    if (ctx.token) {
      headers.Authorization = `Bearer ${ctx.token}`;
    }

    const req = http.request(
      {
        protocol: 'http:',
        hostname: parsedTarget.target.connectHost,
        port: parsedTarget.target.port,
        method: 'GET',
        path: '/api/im/v1/events',
        headers,
      },
      (res) => {
        this.clearConnectTimer();
        if (connectionClosed || gen !== this.generation || !this.isActive()) {
          res.resume();
          res.destroy();
          return;
        }
        this.sseResponse = res;

        // Always attach persistent error listener immediately ([node/stream-error-listener])
        res.on('error', (err: Error) => {
          disconnectOnce(redact(err.message || 'SSE 连接中断'));
        });

        const statusCode = res.statusCode ?? 0;
        if (statusCode !== 200) {
          const errChunks: Buffer[] = [];
          let errLen = 0;
          res.on('data', (chunk: Buffer | string) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
            if (errLen < 4096) {
              errChunks.push(buf);
              errLen += buf.length;
            }
          });
          const finishErrorResponse = (): void => {
            const errInfo = extractErrorInfo(Buffer.concat(errChunks).toString('utf8'), statusCode);
            const msg = redact(errInfo.message);
            const code = errInfo.errorCode ? redact(errInfo.errorCode) : null;
            disconnectOnce(msg, code);
          };
          res.once('end', finishErrorResponse);
          res.once('close', finishErrorResponse);
          return;
        }

        // SSE stream established — start read-inactivity watchdog (reset on every chunk/keepalive)
        this.connected = true;
        this.reconnectAttempt = 0;
        this.resetWatchdog(gen, () => {
          disconnectOnce('Agent IM 实时连接心跳超时，正在重连');
        });
        this.onConnected();

        const decoder = new StringDecoder('utf8');
        let lineBuffer = '';
        let currentEventName = '';
        let currentDataLines: string[] = [];
        let currentDataBytes = 0;

        const dispatchFrame = (): void => {
          if (currentDataLines.length === 0) {
            currentEventName = '';
            currentDataBytes = 0;
            return;
          }
          const eventName = currentEventName.trim() || 'message';
          const dataText = currentDataLines.join('\n');
          currentEventName = '';
          currentDataLines = [];
          currentDataBytes = 0;
          this.onFrame(eventName, dataText);
        };

        const processLine = (rawLine: string): void => {
          const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
          if (line.length === 0) {
            dispatchFrame();
            return;
          }
          if (line.startsWith(':')) {
            // Keepalive comment (watchdog already reset on chunk receipt)
            return;
          }
          const colonIdx = line.indexOf(':');
          const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
          let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
          if (value.startsWith(' ')) {
            value = value.slice(1);
          }
          if (field === 'event') {
            currentEventName = value;
          } else if (field === 'data') {
            currentDataBytes += Buffer.byteLength(value, 'utf8');
            if (currentDataBytes > MAX_SSE_BUFFER_BYTES) {
              // Drop oversized malformed event safely
              currentDataLines = [];
              currentDataBytes = 0;
              return;
            }
            currentDataLines.push(value);
          }
        };

        res.on('data', (chunk: Buffer | string) => {
          if (connectionClosed || gen !== this.generation || !this.isActive()) {
            return;
          }
          this.resetWatchdog(gen, () => {
            disconnectOnce('Agent IM 实时连接心跳超时，正在重连');
          });
          const text = Buffer.isBuffer(chunk) ? decoder.write(chunk) : chunk;
          lineBuffer += text;
          if (Buffer.byteLength(lineBuffer, 'utf8') > MAX_SSE_BUFFER_BYTES) {
            lineBuffer = '';
            currentEventName = '';
            currentDataLines = [];
            currentDataBytes = 0;
            return;
          }
          let newlineIdx = lineBuffer.indexOf('\n');
          while (newlineIdx !== -1) {
            const line = lineBuffer.slice(0, newlineIdx);
            lineBuffer = lineBuffer.slice(newlineIdx + 1);
            processLine(line);
            newlineIdx = lineBuffer.indexOf('\n');
          }
        });

        res.on('end', () => {
          if (connectionClosed || gen !== this.generation || !this.isActive()) {
            return;
          }
          const tail = decoder.end();
          if (tail.length > 0) {
            lineBuffer += tail;
          }
          if (lineBuffer.length > 0) {
            processLine(lineBuffer);
            lineBuffer = '';
          }
          dispatchFrame();
          disconnectOnce('Agent IM 实时连接已断开，正在重连');
        });

        // Half-open / abrupt TCP teardown fallback when 'end' never fires
        res.on('close', () => {
          disconnectOnce('Agent IM 实时连接已断开，正在重连');
        });
      },
    );

    // Always attach error listener immediately ([node/stream-error-listener])
    req.on('error', (err: Error) => {
      const message = redact(
        err.message && err.message.length > 0
          ? `无法连接 Agent IM (${err.message})`
          : '无法连接本地 Agent IM 服务',
      );
      disconnectOnce(message);
    });

    this.sseRequest = req;
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      disconnectOnce('Agent IM 实时连接握手超时，正在重连');
    }, this.connectTimeoutMs);
    this.connectTimer.unref();
    req.end();
  }

  private clearConnectTimer(): void {
    if (this.connectTimer !== null) {
      clearTimeout(this.connectTimer);
      this.connectTimer = null;
    }
  }

  private clearWatchdogTimer(): void {
    if (this.watchdogTimer !== null) {
      clearTimeout(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private resetWatchdog(gen: number, onTimeout: () => void): void {
    this.clearWatchdogTimer();
    this.watchdogTimer = setTimeout(() => {
      this.watchdogTimer = null;
      if (gen !== this.generation || !this.isActive() || !this.connected) {
        return;
      }
      onTimeout();
    }, this.inactivityTimeoutMs);
    this.watchdogTimer.unref();
  }

  private abortConnection(): void {
    this.clearConnectTimer();
    this.clearWatchdogTimer();
    this.connected = false;
    const res = this.sseResponse;
    this.sseResponse = null;
    if (res && !res.destroyed) {
      res.destroy();
    }
    const req = this.sseRequest;
    this.sseRequest = null;
    if (req && !req.destroyed) {
      req.destroy();
    }
  }

  private handleDisconnected(
    gen: number,
    errorMessage: string,
    errorCode: string | null,
  ): void {
    if (!this.isActive() || !this.getContext().enabled) {
      return;
    }
    this.onDisconnected(errorMessage, errorCode);
    this.scheduleReconnect(gen);
  }

  private scheduleReconnect(gen: number): void {
    if (
      gen !== this.generation ||
      !this.isActive() ||
      !this.getContext().enabled ||
      this.reconnectTimer !== null
    ) {
      return;
    }
    const exp = Math.min(this.reconnectAttempt, 10);
    const baseDelay = Math.min(this.reconnectMaxMs, this.reconnectBaseMs * Math.pow(2, exp));
    const jitterSpan = baseDelay * this.jitterRatio;
    const jitterOffset = (this.random() * 2 - 1) * jitterSpan;
    const delayMs = Math.max(100, Math.round(baseDelay + jitterOffset));
    this.reconnectAttempt += 1;

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (gen !== this.generation || !this.isActive() || !this.getContext().enabled) {
        return;
      }
      this.connect();
      this.onReconnectAttempt?.();
    }, delayMs);
    this.reconnectTimer.unref();
  }
}
