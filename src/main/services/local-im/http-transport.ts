import http, { type ClientRequest, type IncomingMessage } from 'node:http';
import { StringDecoder } from 'node:string_decoder';
import type { z } from 'zod';
import {
  LOCAL_IM_MAX_ATTACHMENT_BYTES,
  LocalImIdSchema,
  LocalImUploadAttachmentDataSchema,
  validateLocalImUrl,
  type LocalImResult,
  type LocalImUploadAttachmentData,
} from '../../../shared/local-im-types';

export const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
export const DEFAULT_UPLOAD_TIMEOUT_MS = 30_000;
export const DEFAULT_CHANNEL_ACTION_TIMEOUT_MS = 90_000;
export const MAX_JSON_RESPONSE_BYTES = 4 * 1024 * 1024;

export type HttpMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';

const UNSAFE_INLINE_ATTACHMENT_MIMES = new Set([
  'text/html',
  'image/svg+xml',
  'application/xhtml+xml',
  'text/javascript',
  'application/javascript',
  'application/x-javascript',
  'application/ecmascript',
  'text/xml',
  'application/xml',
]);

export function isUnsafeInlineAttachmentMime(mimeType: string): boolean {
  const base = mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
  return UNSAFE_INLINE_ATTACHMENT_MIMES.has(base);
}

export function isSafeMediaProtocolImageMime(baseMime: string): boolean {
  return (
    baseMime.startsWith('image/') &&
    !UNSAFE_INLINE_ATTACHMENT_MIMES.has(baseMime) &&
    !baseMime.includes('svg') &&
    !baseMime.includes('xml') &&
    !baseMime.includes('html')
  );
}

export type LocalImAttachmentDownloadResult =
  | {
      readonly ok: true;
      readonly bytes: Buffer;
      readonly mimeType: string;
      readonly name: string;
      readonly sizeBytes: number;
    }
  | {
      readonly ok: false;
      readonly message: string;
      readonly statusCode?: number;
      readonly errorCode?: string;
    };

export type LocalImAttachmentStreamResult =
  | {
      readonly ok: true;
      readonly stream: IncomingMessage;
      readonly mimeType: string;
      readonly name: string;
      readonly contentLength?: number;
      readonly abort: () => void;
    }
  | {
      readonly ok: false;
      readonly message: string;
      readonly statusCode?: number;
      readonly errorCode?: string;
    };

export interface ParsedLoopbackTarget {
  readonly normalizedOrigin: string;
  readonly connectHost: string;
  readonly hostHeader: string;
  readonly port: number;
}

export function parseLoopbackTarget(
  rawUrl: string,
): { ok: true; target: ParsedLoopbackTarget } | { ok: false; message: string } {
  const checked = validateLocalImUrl(rawUrl);
  if (!checked.ok) {
    return checked;
  }
  const parsed = new URL(checked.normalizedUrl);
  const rawHostname = parsed.hostname.toLowerCase();
  const port = Number(parsed.port);
  // Pin `localhost` directly to IPv4 loopback literal 127.0.0.1 to eliminate DNS/hosts lookup risk
  // while preserving the requested Host header for upstream Host allowlist matching.
  const connectHost =
    rawHostname === 'localhost' ? '127.0.0.1' : rawHostname.replace(/^\[|\]$/g, '');
  const hostHeader = `${rawHostname}:${port}`;
  return {
    ok: true,
    target: {
      normalizedOrigin: checked.normalizedUrl,
      connectHost,
      hostHeader,
      port,
    },
  };
}

export function extractFilenameFromDisposition(headerValue: string | undefined): string {
  if (!headerValue) {
    return 'attachment';
  }
  const utf8Match = /filename\*\s*=\s*UTF-8''([^;\r\n]+)/i.exec(headerValue);
  if (utf8Match?.[1]) {
    try {
      return decodeURIComponent(utf8Match[1]).replace(/[/\\\0\r\n]/g, '_') || 'attachment';
    } catch {
      // Fallback below
    }
  }
  const quotedMatch = /filename\s*=\s*"([^"\r\n]+)"/i.exec(headerValue);
  if (quotedMatch?.[1]) {
    return quotedMatch[1].replace(/[/\\\0\r\n]/g, '_') || 'attachment';
  }
  const plainMatch = /filename\s*=\s*([^;\r\n]+)/i.exec(headerValue);
  if (plainMatch?.[1]) {
    return plainMatch[1].trim().replace(/[/\\\0\r\n]/g, '_') || 'attachment';
  }
  return 'attachment';
}

export function extractErrorInfo(
  bodyText: string,
  statusCode: number,
): { readonly message: string; readonly errorCode?: string } {
  let errorCode: string | undefined;
  try {
    const parsed: unknown = JSON.parse(bodyText);
    if (typeof parsed === 'object' && parsed !== null) {
      const rec = parsed as Record<string, unknown>;
      if (typeof rec.code === 'string' && rec.code.trim().length > 0) {
        errorCode = rec.code.trim();
      }
      if (typeof rec.message === 'string' && rec.message.trim().length > 0) {
        return { message: rec.message.trim(), ...(errorCode ? { errorCode } : {}) };
      }
      if (typeof rec.error === 'string' && rec.error.trim().length > 0) {
        return { message: rec.error.trim(), ...(errorCode ? { errorCode } : {}) };
      }
    }
  } catch {
    // Non-JSON error body
  }
  if (statusCode === 401 || statusCode === 403) {
    return {
      message: 'Agent IM 认证失败，请检查设置中的访问令牌（Token）',
      ...(errorCode ? { errorCode } : {}),
    };
  }
  if (statusCode === 404) {
    return {
      message: '请求的 Agent IM 资源不存在',
      ...(errorCode ? { errorCode } : {}),
    };
  }
  if (statusCode === 413) {
    return {
      message: '上传内容超过 16 MiB 大小限制',
      ...(errorCode ? { errorCode } : {}),
    };
  }
  return {
    message: `Agent IM 请求失败 (HTTP ${statusCode})`,
    ...(errorCode ? { errorCode } : {}),
  };
}

export function redactBearerSecret(text: string, token: string | null): string {
  if (!token || token.length < 4) {
    return text;
  }
  return text.split(token).join('[REDACTED]');
}

export interface LocalImTransportContext {
  readonly enabled: boolean;
  readonly url: string;
  readonly token: string | null;
}

export interface LocalImHttpTransportOptions {
  readonly getContext: () => LocalImTransportContext;
  readonly ensureTokenLoaded: () => Promise<void>;
  readonly requestTimeoutMs?: number;
  readonly uploadTimeoutMs?: number;
}

/**
 * Strict loopback-only HTTP transport for `/api/im/v1/*`.
 * Handles JSON requests, raw binary attachment uploads, buffered and streaming attachment
 * downloads, Bearer token injection with error redaction, and safe stream error handling.
 */
export class LocalImHttpTransport {
  private readonly getContext: () => LocalImTransportContext;
  private readonly ensureTokenLoaded: () => Promise<void>;
  private readonly requestTimeoutMs: number;
  private readonly uploadTimeoutMs: number;
  private readonly activeRequests = new Set<ClientRequest>();

  constructor(options: LocalImHttpTransportOptions) {
    this.getContext = options.getContext;
    this.ensureTokenLoaded = options.ensureTokenLoaded;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.uploadTimeoutMs = options.uploadTimeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS;
  }

  abortAll(): void {
    for (const req of Array.from(this.activeRequests)) {
      if (!req.destroyed) {
        req.destroy();
      }
    }
    this.activeRequests.clear();
  }

  async requestJson<T>(
    method: HttpMethod,
    path: string,
    schema: z.ZodType<T, z.ZodTypeDef, unknown>,
    body?: unknown,
    timeoutMs: number = this.requestTimeoutMs,
    signal?: AbortSignal,
  ): Promise<
    | { ok: true; data: T }
    | { ok: false; message: string; statusCode?: number; errorCode?: string }
  > {
    const bodyBuffer =
      body !== undefined ? Buffer.from(JSON.stringify(body), 'utf8') : undefined;
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    if (bodyBuffer !== undefined) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
    }
    const raw = await this.requestRaw({
      method,
      path,
      headers,
      body: bodyBuffer,
      timeoutMs,
      maxResponseBytes: MAX_JSON_RESPONSE_BYTES,
      signal,
    });
    if (!raw.ok) {
      return raw;
    }
    let rawJson: unknown;
    try {
      const text = raw.bytes.toString('utf8').trim();
      rawJson = text.length > 0 ? JSON.parse(text) : {};
    } catch {
      return { ok: false, message: 'Agent IM 返回了无效的 JSON 响应', statusCode: 502 };
    }
    const parsed = schema.safeParse(rawJson);
    if (!parsed.success) {
      return {
        ok: false,
        message: 'Agent IM 响应结构校验失败，请确认服务端版本一致',
        statusCode: 502,
      };
    }
    return { ok: true, data: parsed.data };
  }

  /**
   * Streams a POST JSON request returning either NDJSON lines (`application/x-ndjson` /
   * `application/ndjson` / `text/plain`) or a single JSON object, invoking `onLine` for each
   * parsed JSON record while enforcing loopback origin, Bearer auth, redaction, timeout, and AbortSignal.
   */
  async requestNdjsonStream(options: {
    readonly path: string;
    readonly body: unknown;
    readonly timeoutMs?: number;
    readonly signal?: AbortSignal;
    readonly onLine: (parsedJson: unknown) => void;
  }): Promise<
    | { ok: true }
    | { ok: false; message: string; statusCode?: number; errorCode?: string }
  > {
    if (options.signal?.aborted) {
      return { ok: false, message: 'Agent IM 请求已取消', statusCode: 499 };
    }
    await this.ensureTokenLoaded();
    if (options.signal?.aborted) {
      return { ok: false, message: 'Agent IM 请求已取消', statusCode: 499 };
    }
    const ctx = this.getContext();
    if (!ctx.enabled) {
      return { ok: false, message: 'Agent IM 连接已在设置中停用', statusCode: 503 };
    }
    const parsedTarget = parseLoopbackTarget(ctx.url);
    if (!parsedTarget.ok) {
      return { ok: false, message: parsedTarget.message, statusCode: 400 };
    }
    if (!options.path.startsWith('/api/im/v1/')) {
      return { ok: false, message: '非法的 Agent IM 请求路径', statusCode: 400 };
    }

    const bodyBuffer = Buffer.from(JSON.stringify(options.body), 'utf8');
    const reqHeaders: Record<string, string | number> = {
      Host: parsedTarget.target.hostHeader,
      Accept: 'application/x-ndjson, application/json',
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': bodyBuffer.length,
    };
    if (ctx.token) {
      reqHeaders.Authorization = `Bearer ${ctx.token}`;
    }

    const timeoutMs = options.timeoutMs ?? DEFAULT_CHANNEL_ACTION_TIMEOUT_MS;
    const redact = (text: string): string => redactBearerSecret(text, this.getContext().token);

    return new Promise((resolve) => {
      let settled = false;
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      let req: ClientRequest | null = null;
      let activeRes: IncomingMessage | null = null;

      const finish = (
        result:
          | { ok: true }
          | { ok: false; message: string; statusCode?: number; errorCode?: string },
      ): void => {
        if (settled) return;
        settled = true;
        if (timeoutHandle !== null) {
          clearTimeout(timeoutHandle);
          timeoutHandle = null;
        }
        if (options.signal) {
          options.signal.removeEventListener('abort', onExternalAbort);
        }
        if (req) {
          this.activeRequests.delete(req);
        }
        resolve(result);
      };

      const onExternalAbort = (): void => {
        if (activeRes && !activeRes.destroyed) {
          activeRes.destroy();
        }
        if (req && !req.destroyed) {
          req.destroy();
        }
        finish({ ok: false, message: 'Agent IM 请求已取消', statusCode: 499 });
      };

      if (options.signal) {
        if (options.signal.aborted) {
          finish({ ok: false, message: 'Agent IM 请求已取消', statusCode: 499 });
          return;
        }
        options.signal.addEventListener('abort', onExternalAbort, { once: true });
      }

      req = http.request(
        {
          protocol: 'http:',
          hostname: parsedTarget.target.connectHost,
          port: parsedTarget.target.port,
          method: 'POST',
          path: options.path,
          headers: reqHeaders,
        },
        (res) => {
          activeRes = res;

          // Always attach persistent error listener immediately ([node/stream-error-listener])
          res.on('error', (err: Error) => {
            finish({
              ok: false,
              message: redact(err.message || '读取 Agent IM 流式响应失败'),
              statusCode: 502,
            });
          });

          const statusCode = res.statusCode ?? 0;
          if (statusCode < 200 || statusCode >= 300) {
            const errChunks: Buffer[] = [];
            let errLen = 0;
            res.on('data', (chunk: Buffer | string) => {
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
              if (errLen < 16_384) {
                errChunks.push(buf);
                errLen += buf.length;
              }
            });
            const settleError = (): void => {
              const errInfo = extractErrorInfo(
                Buffer.concat(errChunks).toString('utf8'),
                statusCode,
              );
              finish({
                ok: false,
                message: redact(errInfo.message),
                statusCode: statusCode || 502,
                ...(errInfo.errorCode ? { errorCode: redact(errInfo.errorCode) } : {}),
              });
            };
            res.once('end', settleError);
            res.once('close', settleError);
            return;
          }

          const contentTypeHeader = res.headers['content-type'];
          const baseContentType =
            typeof contentTypeHeader === 'string'
              ? (contentTypeHeader.split(';')[0]?.trim().toLowerCase() ?? '')
              : '';
          const isSingleJsonResponse = baseContentType === 'application/json';

          if (isSingleJsonResponse) {
            const chunks: Buffer[] = [];
            let totalBytes = 0;
            res.on('data', (chunk: Buffer | string) => {
              if (settled) return;
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
              totalBytes += buf.length;
              if (totalBytes > MAX_JSON_RESPONSE_BYTES) {
                res.destroy();
                finish({
                  ok: false,
                  message: 'Agent IM 响应体积超出上限',
                  statusCode: 413,
                });
                return;
              }
              chunks.push(buf);
            });
            res.once('end', () => {
              if (settled) return;
              const text = Buffer.concat(chunks).toString('utf8').trim();
              if (text.length > 0) {
                try {
                  options.onLine(JSON.parse(text));
                } catch {
                  finish({
                    ok: false,
                    message: 'Agent IM 返回了无效的 JSON 响应',
                    statusCode: 502,
                  });
                  return;
                }
              }
              finish({ ok: true });
            });
            res.once('close', () => {
              if (!settled && !res.complete) {
                finish({ ok: false, message: 'Agent IM 流式连接意外中断', statusCode: 502 });
              }
            });
            return;
          }

          const decoder = new StringDecoder('utf8');
          let lineBuffer = '';
          let totalBytes = 0;

          const emitRawLine = (rawLine: string): void => {
            const clean = rawLine.trim();
            if (clean.length === 0) return;
            const jsonText = clean.startsWith('data:') ? clean.slice(5).trim() : clean;
            if (jsonText.length === 0 || jsonText === '[DONE]') return;
            try {
              const parsedJson: unknown = JSON.parse(jsonText);
              options.onLine(parsedJson);
            } catch {
              // Ignore malformed/non-JSON keepalive lines
            }
          };

          res.on('data', (chunk: Buffer | string) => {
            if (settled) return;
            const chunkBytes = Buffer.isBuffer(chunk)
              ? chunk.length
              : Buffer.byteLength(chunk, 'utf8');
            totalBytes += chunkBytes;
            if (totalBytes > MAX_JSON_RESPONSE_BYTES) {
              res.destroy();
              finish({
                ok: false,
                message: 'Agent IM 流式响应体积超出上限',
                statusCode: 413,
              });
              return;
            }
            const text = Buffer.isBuffer(chunk) ? decoder.write(chunk) : chunk;
            lineBuffer += text;
            let nl = lineBuffer.indexOf('\n');
            while (nl !== -1) {
              const line = lineBuffer.slice(0, nl);
              lineBuffer = lineBuffer.slice(nl + 1);
              emitRawLine(line);
              nl = lineBuffer.indexOf('\n');
            }
          });

          res.once('end', () => {
            if (settled) return;
            const tail = decoder.end();
            if (tail.length > 0) {
              lineBuffer += tail;
            }
            if (lineBuffer.trim().length > 0) {
              emitRawLine(lineBuffer);
              lineBuffer = '';
            }
            finish({ ok: true });
          });

          res.once('close', () => {
            if (!settled && !res.complete) {
              finish({ ok: false, message: 'Agent IM 流式连接意外中断', statusCode: 502 });
            }
          });
        },
      );

      this.activeRequests.add(req);

      req.on('error', (err: Error) => {
        finish({
          ok: false,
          message: redact(
            err.message && err.message.length > 0
              ? `连接 Agent IM 失败: ${err.message}`
              : '连接 Agent IM 失败',
          ),
          statusCode: 503,
        });
      });

      timeoutHandle = setTimeout(() => {
        if (activeRes && !activeRes.destroyed) {
          activeRes.destroy();
        }
        if (req && !req.destroyed) {
          req.destroy();
        }
        finish({
          ok: false,
          message: 'Agent IM AI 辅助响应超时，请重试',
          statusCode: 504,
        });
      }, timeoutMs);
      timeoutHandle.unref();

      req.write(bodyBuffer);
      req.end();
    });
  }

  async uploadAttachmentBuffer(input: {
    readonly name: string;
    readonly mimeType: string;
    readonly buffer: Buffer;
    readonly signal?: AbortSignal;
  }): Promise<LocalImResult<LocalImUploadAttachmentData>> {
    const cleanName = input.name.trim();
    if (cleanName.length === 0 || cleanName.length > 256 || /[\0\r\n/\\]/.test(cleanName)) {
      return { ok: false, message: '附件文件名无效', statusCode: 400 };
    }
    if (input.buffer.length === 0) {
      return { ok: false, message: '附件内容不能为空', statusCode: 400 };
    }
    if (input.buffer.length > LOCAL_IM_MAX_ATTACHMENT_BYTES) {
      return { ok: false, message: '附件大小超过 16 MiB 上限', statusCode: 413 };
    }
    const cleanMime =
      input.mimeType.trim().replace(/[\0\r\n]/g, '') || 'application/octet-stream';

    const raw = await this.requestRaw({
      method: 'POST',
      path: '/api/im/v1/attachments',
      headers: {
        'Content-Type': cleanMime,
        'X-Filename': encodeURIComponent(cleanName),
        Accept: 'application/json',
      },
      body: input.buffer,
      timeoutMs: this.uploadTimeoutMs,
      maxResponseBytes: MAX_JSON_RESPONSE_BYTES,
      signal: input.signal,
    });
    if (!raw.ok) {
      return raw;
    }
    try {
      const rawJson: unknown = JSON.parse(raw.bytes.toString('utf8'));
      const validated = LocalImUploadAttachmentDataSchema.safeParse(rawJson);
      if (!validated.success) {
        return { ok: false, message: 'Agent IM 返回了无效的附件响应', statusCode: 502 };
      }
      return { ok: true, ...validated.data };
    } catch {
      return { ok: false, message: '无法解析 Agent IM 附件响应', statusCode: 502 };
    }
  }

  async downloadAttachment(attachmentId: string): Promise<LocalImAttachmentDownloadResult> {
    const parsedId = LocalImIdSchema.safeParse(attachmentId);
    if (!parsedId.success) {
      return { ok: false, message: '附件 ID 无效', statusCode: 400 };
    }
    const raw = await this.requestRaw({
      method: 'GET',
      path: `/api/im/v1/attachments/${encodeURIComponent(parsedId.data)}`,
      headers: {
        Accept: '*/*',
      },
      timeoutMs: this.uploadTimeoutMs,
      maxResponseBytes: LOCAL_IM_MAX_ATTACHMENT_BYTES,
    });
    if (!raw.ok) {
      return raw;
    }
    const contentTypeHeader = raw.headers['content-type'];
    const mimeType =
      (typeof contentTypeHeader === 'string'
        ? contentTypeHeader.split(';')[0]?.trim()
        : undefined) || 'application/octet-stream';
    const disposition =
      typeof raw.headers['content-disposition'] === 'string'
        ? raw.headers['content-disposition']
        : undefined;
    const name = extractFilenameFromDisposition(disposition);

    return {
      ok: true,
      bytes: raw.bytes,
      mimeType,
      name,
      sizeBytes: raw.bytes.length,
    };
  }

  /**
   * Opens a streaming HTTP download for an attachment (or `?thumb=1` thumbnail) without buffering
   * the full payload in RAM. Caller MUST consume or call `abort()` on the returned stream.
   */
  async openAttachmentStream(
    attachmentId: string,
    options?: { readonly thumb?: boolean; readonly signal?: AbortSignal },
  ): Promise<LocalImAttachmentStreamResult> {
    const parsedId = LocalImIdSchema.safeParse(attachmentId);
    if (!parsedId.success) {
      return { ok: false, message: '附件 ID 无效', statusCode: 400 };
    }
    const qs = options?.thumb ? '?thumb=1' : '';
    const path = `/api/im/v1/attachments/${encodeURIComponent(parsedId.data)}${qs}`;
    return this.openBinaryStreamPath(path, options?.signal, '附件');
  }

  async openIntelCoverStream(
    topicId: string,
    itemHash: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<LocalImAttachmentStreamResult> {
    const parsedTopicId = LocalImIdSchema.safeParse(topicId);
    const parsedHash = LocalImIdSchema.safeParse(itemHash);
    if (!parsedTopicId.success || !parsedHash.success) {
      return { ok: false, message: '情报封面标识无效', statusCode: 400 };
    }
    const path = `/api/im/v1/intel/covers/${encodeURIComponent(parsedTopicId.data)}/${encodeURIComponent(parsedHash.data)}`;
    return this.openBinaryStreamPath(path, options?.signal, '情报封面');
  }

  private async openBinaryStreamPath(
    path: string,
    signal: AbortSignal | undefined,
    resourceLabel: string,
  ): Promise<LocalImAttachmentStreamResult> {
    await this.ensureTokenLoaded();
    const ctx = this.getContext();
    if (!ctx.enabled) {
      return { ok: false, message: 'Agent IM 连接已在设置中停用', statusCode: 503 };
    }
    if (signal?.aborted) {
      return { ok: false, message: `${resourceLabel}请求已取消`, statusCode: 499 };
    }
    const parsedTarget = parseLoopbackTarget(ctx.url);
    if (!parsedTarget.ok) {
      return { ok: false, message: parsedTarget.message, statusCode: 400 };
    }

    const reqHeaders: Record<string, string> = {
      Host: parsedTarget.target.hostHeader,
      Accept: '*/*',
    };
    if (ctx.token) {
      reqHeaders.Authorization = `Bearer ${ctx.token}`;
    }

    const redact = (text: string): string => redactBearerSecret(text, this.getContext().token);

    return new Promise<LocalImAttachmentStreamResult>((resolve) => {
      let settled = false;
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      let req: ClientRequest | null = null;
      let activeRes: IncomingMessage | null = null;

      const clearHeaderTimeout = (): void => {
        if (timeoutHandle !== null) {
          clearTimeout(timeoutHandle);
          timeoutHandle = null;
        }
      };

      const cleanupTracking = (): void => {
        clearHeaderTimeout();
        if (signal) {
          signal.removeEventListener('abort', onExternalAbort);
        }
        if (req) {
          this.activeRequests.delete(req);
        }
      };

      const abortStream = (): void => {
        cleanupTracking();
        if (activeRes && !activeRes.destroyed) {
          activeRes.destroy();
        }
        if (req && !req.destroyed) {
          req.destroy();
        }
      };

      const finish = (result: LocalImAttachmentStreamResult): void => {
        if (settled) return;
        settled = true;
        clearHeaderTimeout();
        if (!result.ok) {
          cleanupTracking();
        }
        resolve(result);
      };

      const onExternalAbort = (): void => {
        abortStream();
        finish({ ok: false, message: `${resourceLabel}请求已取消`, statusCode: 499 });
      };

      if (signal) {
        if (signal.aborted) {
          finish({ ok: false, message: `${resourceLabel}请求已取消`, statusCode: 499 });
          return;
        }
        signal.addEventListener('abort', onExternalAbort, { once: true });
      }

      req = http.request(
        {
          protocol: 'http:',
          hostname: parsedTarget.target.connectHost,
          port: parsedTarget.target.port,
          method: 'GET',
          path,
          headers: reqHeaders,
        },
        (res) => {
          activeRes = res;
          clearHeaderTimeout();

          // Always attach persistent error listener immediately ([node/stream-error-listener])
          res.on('error', (err: Error) => {
            if (!settled) {
              finish({
                ok: false,
                message: redact(err.message || '读取附件响应失败'),
                statusCode: 502,
              });
            }
          });

          const statusCode = res.statusCode ?? 0;
          if (statusCode < 200 || statusCode >= 300) {
            const errChunks: Buffer[] = [];
            let errLen = 0;
            res.on('data', (chunk: Buffer | string) => {
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
              if (errLen < 4096) {
                errChunks.push(buf);
                errLen += buf.length;
              }
            });
            const settleErrorBody = (): void => {
              const errInfo = extractErrorInfo(
                Buffer.concat(errChunks).toString('utf8'),
                statusCode,
              );
              finish({
                ok: false,
                message: redact(errInfo.message),
                statusCode: statusCode || 502,
                ...(errInfo.errorCode ? { errorCode: redact(errInfo.errorCode) } : {}),
              });
            };
            res.once('end', settleErrorBody);
            res.once('close', settleErrorBody);
            return;
          }

          const rawLengthHeader = res.headers['content-length'];
          let contentLength: number | undefined;
          if (typeof rawLengthHeader === 'string' && /^\d+$/.test(rawLengthHeader.trim())) {
            const parsedLength = Number(rawLengthHeader.trim());
            if (Number.isSafeInteger(parsedLength) && parsedLength >= 0) {
              if (parsedLength > LOCAL_IM_MAX_ATTACHMENT_BYTES) {
                abortStream();
                finish({
                  ok: false,
                  message: '附件大小超过 16 MiB 上限',
                  statusCode: 413,
                });
                return;
              }
              contentLength = parsedLength;
            }
          }

          const contentTypeHeader = res.headers['content-type'];
          const mimeType =
            (typeof contentTypeHeader === 'string'
              ? contentTypeHeader.split(';')[0]?.trim()
              : undefined) || 'application/octet-stream';
          const disposition =
            typeof res.headers['content-disposition'] === 'string'
              ? res.headers['content-disposition']
              : undefined;
          const name = extractFilenameFromDisposition(disposition);

          // Clean up activeRequests & abort listener when stream finishes or closes
          // (neither 'end' nor 'close' switches the Readable into flowing mode).
          res.once('end', cleanupTracking);
          res.once('close', cleanupTracking);
          res.setTimeout(this.uploadTimeoutMs, () => {
            abortStream();
          });

          finish({
            ok: true,
            stream: res,
            mimeType,
            name,
            ...(contentLength !== undefined ? { contentLength } : {}),
            abort: abortStream,
          });
        },
      );

      this.activeRequests.add(req);

      // Always attach error listener immediately ([node/stream-error-listener])
      req.on('error', (err: Error) => {
        finish({
          ok: false,
          message: redact(
            err.message && err.message.length > 0
              ? `连接 Agent IM 失败: ${err.message}`
              : '连接 Agent IM 失败',
          ),
          statusCode: 503,
        });
      });

      timeoutHandle = setTimeout(() => {
        abortStream();
        finish({
          ok: false,
          message: '连接 Agent IM 超时，请确认本地服务是否运行',
          statusCode: 504,
        });
      }, this.uploadTimeoutMs);
      timeoutHandle.unref();

      req.end();
    });
  }

  async downloadSlackFilePreview(
    todoId: number,
    fileId: string,
    signal?: AbortSignal,
  ): Promise<
    | { ok: true; bytes: Buffer; mimetype: string; name: string; size: number }
    | { ok: false; message: string; statusCode?: number }
  > {
    const query = `todoId=${encodeURIComponent(String(todoId))}&fileId=${encodeURIComponent(fileId)}`;
    const raw = await this.requestRaw({
      method: 'GET',
      path: `/api/im/v1/slack/files/preview?${query}`,
      headers: { Accept: 'image/*' },
      timeoutMs: this.uploadTimeoutMs,
      maxResponseBytes: 4 * 1024 * 1024 + 4096,
      signal,
    });
    if (!raw.ok) {
      return { ok: false, message: raw.message, statusCode: raw.statusCode };
    }
    const contentType =
      typeof raw.headers['content-type'] === 'string'
        ? raw.headers['content-type'].split(';')[0]?.trim().toLowerCase() ?? ''
        : '';
    if (!isSafeMediaProtocolImageMime(contentType)) {
      return { ok: false, message: `不支持的预览图片类型: ${contentType || 'unknown'}` };
    }
    const encodedName =
      typeof raw.headers['x-slack-file-name'] === 'string'
        ? raw.headers['x-slack-file-name']
        : '';
    let name = 'attachment';
    if (encodedName) {
      try {
        name = decodeURIComponent(encodedName) || 'attachment';
      } catch {
        name = encodedName;
      }
    }
    const sizeHeader =
      typeof raw.headers['x-slack-file-size'] === 'string'
        ? Number(raw.headers['x-slack-file-size'])
        : NaN;
    const size = Number.isFinite(sizeHeader) && sizeHeader >= 0 ? sizeHeader : raw.bytes.byteLength;
    return {
      ok: true,
      bytes: raw.bytes,
      mimetype: contentType,
      name,
      size,
    };
  }

  private async requestRaw(options: {
    readonly method: HttpMethod;
    readonly path: string;
    readonly headers: Record<string, string>;
    readonly body?: Buffer;
    readonly timeoutMs: number;
    readonly maxResponseBytes: number;
    readonly signal?: AbortSignal;
  }): Promise<
    | { ok: true; bytes: Buffer; headers: http.IncomingHttpHeaders; statusCode: number }
    | { ok: false; message: string; statusCode?: number; errorCode?: string }
  > {
    if (options.signal?.aborted) {
      return { ok: false, message: 'Agent IM 请求已取消', statusCode: 499 };
    }
    await this.ensureTokenLoaded();
    if (options.signal?.aborted) {
      return { ok: false, message: 'Agent IM 请求已取消', statusCode: 499 };
    }
    const ctx = this.getContext();
    if (!ctx.enabled) {
      return { ok: false, message: 'Agent IM 连接已在设置中停用', statusCode: 503 };
    }
    const parsedTarget = parseLoopbackTarget(ctx.url);
    if (!parsedTarget.ok) {
      return { ok: false, message: parsedTarget.message, statusCode: 400 };
    }
    if (!options.path.startsWith('/api/im/v1/')) {
      return { ok: false, message: '非法的 Agent IM 请求路径', statusCode: 400 };
    }

    const reqHeaders: Record<string, string | number> = {
      Host: parsedTarget.target.hostHeader,
      ...options.headers,
    };
    if (ctx.token) {
      reqHeaders.Authorization = `Bearer ${ctx.token}`;
    }
    if (options.body !== undefined) {
      reqHeaders['Content-Length'] = options.body.length;
    }

    const redact = (text: string): string => redactBearerSecret(text, this.getContext().token);

    return new Promise((resolve) => {
      let settled = false;
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      let req: ClientRequest | null = null;
      let activeRes: IncomingMessage | null = null;

      const onExternalAbort = (): void => {
        if (activeRes && !activeRes.destroyed) {
          activeRes.destroy();
        }
        if (req && !req.destroyed) {
          req.destroy();
        }
        finish({ ok: false, message: 'Agent IM 请求已取消', statusCode: 499 });
      };

      const finish = (
        result:
          | { ok: true; bytes: Buffer; headers: http.IncomingHttpHeaders; statusCode: number }
          | { ok: false; message: string; statusCode?: number; errorCode?: string },
      ): void => {
        if (settled) return;
        settled = true;
        if (timeoutHandle !== null) {
          clearTimeout(timeoutHandle);
          timeoutHandle = null;
        }
        if (options.signal) {
          options.signal.removeEventListener('abort', onExternalAbort);
        }
        if (req) {
          this.activeRequests.delete(req);
        }
        resolve(result);
      };

      if (options.signal) {
        if (options.signal.aborted) {
          finish({ ok: false, message: 'Agent IM 请求已取消', statusCode: 499 });
          return;
        }
        options.signal.addEventListener('abort', onExternalAbort, { once: true });
      }

      req = http.request(
        {
          protocol: 'http:',
          hostname: parsedTarget.target.connectHost,
          port: parsedTarget.target.port,
          method: options.method,
          path: options.path,
          headers: reqHeaders,
        },
        (res) => {
          activeRes = res;
          const chunks: Buffer[] = [];
          let totalBytes = 0;

          // Always attach persistent error listener immediately ([node/stream-error-listener])
          res.on('error', (err: Error) => {
            finish({
              ok: false,
              message: redact(err.message || '读取 Agent IM 响应失败'),
              statusCode: 502,
            });
          });

          res.on('data', (chunk: Buffer | string) => {
            if (settled) return;
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
            totalBytes += buf.length;
            if (totalBytes > options.maxResponseBytes) {
              res.destroy();
              finish({
                ok: false,
                message: 'Agent IM 响应体积超出上限',
                statusCode: 413,
              });
              return;
            }
            chunks.push(buf);
          });

          res.on('end', () => {
            if (req && !req.writableFinished && !req.destroyed) {
              req.destroy();
            }
            const statusCode = res.statusCode ?? 0;
            const bodyBuf = Buffer.concat(chunks);
            if (statusCode >= 200 && statusCode < 300) {
              finish({
                ok: true,
                bytes: bodyBuf,
                headers: res.headers,
                statusCode,
              });
              return;
            }
            const errInfo = extractErrorInfo(bodyBuf.toString('utf8'), statusCode);
            finish({
              ok: false,
              message: redact(errInfo.message),
              statusCode: statusCode || 502,
              ...(errInfo.errorCode ? { errorCode: redact(errInfo.errorCode) } : {}),
            });
          });
        },
      );

      this.activeRequests.add(req);

      // Always attach error listener immediately ([node/stream-error-listener])
      req.on('error', (err: Error) => {
        finish({
          ok: false,
          message: redact(
            err.message && err.message.length > 0
              ? `连接 Agent IM 失败: ${err.message}`
              : '连接 Agent IM 失败',
          ),
          statusCode: 503,
        });
      });

      timeoutHandle = setTimeout(() => {
        if (req && !req.destroyed) {
          req.destroy();
        }
        finish({
          ok: false,
          message: '连接 Agent IM 超时，请确认本地服务是否运行',
          statusCode: 504,
        });
      }, options.timeoutMs);
      timeoutHandle.unref();

      if (options.body !== undefined && options.body.length > 0) {
        req.write(options.body);
      }
      req.end();
    });
  }
}
