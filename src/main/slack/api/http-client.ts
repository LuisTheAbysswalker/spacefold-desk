import type { z } from 'zod';
import {
  buildSlackRichTextBlocks,
  normalizeToSlackMrkdwn,
} from '../../../shared/slack-rich-text';
import { redactSlackTokens } from '../env';
import {
  AuthTestResponseSchema,
  BaseSlackResponseSchema,
  classifyAllowedSlackFileUrl,
  ConnectionsOpenResponseSchema,
  DEFAULT_API_TIMEOUT_MS,
  PostMessageResponseSchema,
  resolveReplyThreadTs,
  SLACK_API_BASE,
  SlackRateLimitError,
  STRICT_PREVIEW_IMAGE_MIMES,
  type FetchLike,
  type SlackAuthIdentity,
  type SlackPostMessageInput,
} from './schemas';

export const MAX_PREVIEW_FILE_BYTES = 4 * 1024 * 1024; // 4 MB hard cap
export const MAX_PREVIEW_REDIRECTS = 3;

function detectImageMagicMime(bytes: Buffer): string | null {
  // PNG: 89 50 4E 47
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return 'image/png';
  }
  // JPEG: FF D8 FF
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  // GIF: 47 49 46 38 ("GIF8")
  if (
    bytes.length >= 4 &&
    bytes[0] === 0x47 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x38
  ) {
    return 'image/gif';
  }
  // WEBP: 52 49 46 46 .... 57 45 42 50 ("RIFF" .... "WEBP")
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

export interface SlackHttpClientOptions {
  userToken: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
}

export interface SlackRequestParams<T> {
  method: string;
  token?: string;
  httpMethod?: 'GET' | 'POST';
  query?: Record<string, string>;
  jsonBody?: Record<string, unknown>;
  schema: z.ZodType<T>;
  timeoutMs?: number;
}

export interface SlackRequestResult<T> {
  data: T;
  status: number;
  oauthScopes: string[];
  rateLimited: boolean;
}

export class SlackRequestTimeoutError extends Error {
  constructor(
    readonly method: string,
    readonly timeoutMs: number,
  ) {
    super(`Slack ${method} 请求超时 (${timeoutMs}ms)`);
    this.name = 'SlackRequestTimeoutError';
  }
}

function isAbortError(err: unknown): boolean {
  if (err instanceof Error && err.name === 'AbortError') {
    return true;
  }
  return typeof err === 'object' && err !== null && 'name' in err && err.name === 'AbortError';
}

export class SlackHttpClient {
  private readonly userToken: string;
  private readonly fetchImpl: FetchLike;
  private readonly timeoutMs: number;
  private cachedAuthUserId: string | null = null;

  constructor(options: SlackHttpClientOptions) {
    this.userToken = options.userToken;
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
    this.timeoutMs = options.timeoutMs ?? DEFAULT_API_TIMEOUT_MS;
  }

  getCachedAuthUserId(): string | null {
    return this.cachedAuthUserId;
  }

  async requestJson<T>(params: SlackRequestParams<T>): Promise<SlackRequestResult<T>> {
    const token = params.token ?? this.userToken;
    const httpMethod = params.httpMethod ?? 'POST';
    const urlObj = new URL(`${SLACK_API_BASE}/${params.method}`);
    if (params.query) {
      for (const [k, v] of Object.entries(params.query)) {
        urlObj.searchParams.set(k, v);
      }
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), params.timeoutMs ?? this.timeoutMs);

    try {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${token}`,
      };
      let body: string | undefined;
      if (httpMethod === 'POST' && params.jsonBody !== undefined) {
        headers['Content-Type'] = 'application/json; charset=utf-8';
        body = JSON.stringify(params.jsonBody);
      }

      const res = await this.fetchImpl(urlObj.toString(), {
        method: httpMethod,
        headers,
        body,
        signal: controller.signal,
      });

      const rawScopes = res.headers.get('x-oauth-scopes') ?? '';
      const oauthScopes = rawScopes
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s.length > 0);

      if (res.status === 429) {
        const retryHeader = res.headers.get('retry-after');
        const retrySec = retryHeader ? Number(retryHeader) : null;
        throw new SlackRateLimitError(
          retrySec !== null && Number.isFinite(retrySec) ? retrySec : null,
        );
      }

      const rawJson: unknown = await res.json();
      const base = BaseSlackResponseSchema.safeParse(rawJson);
      if (base.success && !base.data.ok && base.data.error === 'ratelimited') {
        throw new SlackRateLimitError(null);
      }

      const parsed = params.schema.safeParse(rawJson);
      if (!parsed.success) {
        throw new Error(`Slack ${params.method} 响应结构无效`);
      }

      return {
        data: parsed.data,
        status: res.status,
        oauthScopes,
        rateLimited: false,
      };
    } catch (err: unknown) {
      if (err instanceof SlackRateLimitError) {
        throw err;
      }
      if (isAbortError(err)) {
        throw new SlackRequestTimeoutError(params.method, params.timeoutMs ?? this.timeoutMs);
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(redactSlackTokens(msg));
    } finally {
      clearTimeout(timeout);
    }
  }

  async authTest(): Promise<
    { ok: true; identity: SlackAuthIdentity } | { ok: false; error: string }
  > {
    try {
      const { data, oauthScopes } = await this.requestJson({
        method: 'auth.test',
        httpMethod: 'POST',
        schema: AuthTestResponseSchema,
      });
      if (!data.ok || !data.user_id) {
        return { ok: false, error: redactSlackTokens(data.error ?? 'auth_test_failed') };
      }
      this.cachedAuthUserId = data.user_id;
      return {
        ok: true,
        identity: {
          userId: data.user_id,
          userLabel: data.user ?? data.user_id,
          team: data.team ?? '',
          teamId: data.team_id ?? '',
          workspaceUrl: data.url ?? '',
          scopes: oauthScopes,
        },
      };
    } catch (err: unknown) {
      return {
        ok: false,
        error: redactSlackTokens(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  async openSocketConnection(
    appToken: string,
  ): Promise<{ ok: true; url: string } | { ok: false; error: string }> {
    try {
      const { data } = await this.requestJson({
        method: 'apps.connections.open',
        token: appToken,
        httpMethod: 'POST',
        schema: ConnectionsOpenResponseSchema,
      });
      if (!data.ok || !data.url || !data.url.startsWith('wss://')) {
        return {
          ok: false,
          error: redactSlackTokens(data.error ?? 'connections_open_failed'),
        };
      }
      return { ok: true, url: data.url };
    } catch (err: unknown) {
      return {
        ok: false,
        error: redactSlackTokens(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  /**
   * Sends a Slack reply as the authenticated user (`xoxp-` only).
   * HARD SAFETY GUARANTEES:
   * - Requires `confirmed === true`
   * - Strictly `retries: 0` with 15s timeout (never auto-retries postMessage!)
   * - Routes 1v1 DM to main window unless original message was already in a thread;
   *   routes channel/group replies to thread (`threadTs || messageTs`) by default.
   */
  async postMessage(
    input: SlackPostMessageInput,
  ): Promise<{ ok: true; ts: string | null } | { ok: false; message: string }> {
    if (input.confirmed !== true) {
      return { ok: false, message: '安全拦截：发送 Slack 消息必须经过用户显式确认 (confirmed === true)' };
    }
    const trimmed = input.text.trim();
    if (trimmed.length === 0) {
      return { ok: false, message: '回复内容不能为空' };
    }

    const targetThreadTs = resolveReplyThreadTs({
      channelType: input.channelType,
      messageTs: input.messageTs,
      threadTs: input.threadTs,
      sendToMainChannel: input.sendToMainChannel,
    });

    const canonicalText = normalizeToSlackMrkdwn(trimmed, { stripFenceLanguage: true });
    const richTextBlocks = buildSlackRichTextBlocks(canonicalText);

    const payload: Record<string, unknown> = {
      channel: input.channelId,
      text: canonicalText,
    };
    if (richTextBlocks) {
      payload.blocks = richTextBlocks;
    }
    if (targetThreadTs !== undefined) {
      payload.thread_ts = targetThreadTs;
    }

    // retries: 0 — strictly single attempt with 15s timeout
    const postTimeoutMs = this.timeoutMs;
    try {
      const { data } = await this.requestJson({
        method: 'chat.postMessage',
        httpMethod: 'POST',
        jsonBody: payload,
        schema: PostMessageResponseSchema,
        timeoutMs: postTimeoutMs,
      });

      if (!data.ok) {
        return {
          ok: false,
          message: `发送 Slack 回复失败: ${redactSlackTokens(data.error ?? 'unknown')}`,
        };
      }
      return { ok: true, ts: data.ts ?? null };
    } catch (err: unknown) {
      if (err instanceof SlackRequestTimeoutError || isAbortError(err)) {
        const timeoutSec = Math.max(1, Math.round(postTimeoutMs / 1000));
        return {
          ok: false,
          message: `发送 Slack 回复超时（${timeoutSec}s），无法确认消息是否已在 Slack 远端落盘，请先去 Slack 核对后再决定是否重发（已禁止自动重试以防重复发送）`,
        };
      }
      return {
        ok: false,
        message: redactSlackTokens(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  /**
   * Fetches an authenticated Slack image attachment/thumbnail with strict SSRF, redirect,
   * token-stripping, MIME allowlist, magic-byte, and 4 MB hard-cap enforcement.
   */
  async fetchAuthenticatedFileBytes(
    rawUrl: string,
  ): Promise<
    { ok: true; bytes: Buffer; mimetype: string; size: number } | { ok: false; message: string }
  > {
    let classified = classifyAllowedSlackFileUrl(rawUrl);
    if (!classified) {
      return { ok: false, message: '附件地址不在允许的 Slack 安全域名范围内' };
    }

    for (let hop = 0; hop <= MAX_PREVIEW_REDIRECTS; hop += 1) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), this.timeoutMs);

      try {
        // Send Authorization ONLY to files.slack.com / *.slack.com; strip on *.slack-edge.com
        const headers: Record<string, string> = classified.sendAuth
          ? { Authorization: `Bearer ${this.userToken}` }
          : {};

        const res = await this.fetchImpl(classified.url, {
          method: 'GET',
          headers,
          redirect: 'manual',
          signal: controller.signal,
        });

        // Handle HTTP 3xx manually to prevent SSRF or token leakage across redirect hops
        if (res.status >= 300 && res.status < 400) {
          const location = res.headers.get('location')?.trim() ?? '';
          if (res.body && typeof res.body.cancel === 'function') {
            await res.body.cancel().catch(() => undefined);
          }
          if (location.length === 0) {
            return { ok: false, message: '附件重定向缺少目标地址，已拒绝加载' };
          }
          if (hop >= MAX_PREVIEW_REDIRECTS) {
            return { ok: false, message: '附件重定向次数超过上限（3 次），已拒绝加载' };
          }
          let resolvedNext: string;
          try {
            resolvedNext = new URL(location, classified.url).toString();
          } catch {
            return { ok: false, message: '附件重定向地址无效，已拒绝加载' };
          }
          const nextClassified = classifyAllowedSlackFileUrl(resolvedNext);
          if (!nextClassified) {
            return { ok: false, message: '附件重定向目标不在 Slack 安全白名单内，已拒绝加载' };
          }
          classified = nextClassified;
          continue;
        }

        if (!res.ok) {
          if (res.body && typeof res.body.cancel === 'function') {
            await res.body.cancel().catch(() => undefined);
          }
          return { ok: false, message: `拉取 Slack 附件失败 (HTTP ${res.status})` };
        }

        const rawContentType = res.headers.get('content-type') ?? '';
        const declaredMime = rawContentType.split(';')[0]?.trim().toLowerCase() ?? '';
        if (!STRICT_PREVIEW_IMAGE_MIMES.has(declaredMime)) {
          controller.abort();
          if (res.body && typeof res.body.cancel === 'function') {
            await res.body.cancel().catch(() => undefined);
          }
          return {
            ok: false,
            message: `不支持的预览图片类型: ${declaredMime || 'unknown'}`,
          };
        }

        const rawContentLength = res.headers.get('content-length');
        if (rawContentLength !== null) {
          const parsedLen = Number(rawContentLength);
          if (Number.isFinite(parsedLen) && parsedLen > MAX_PREVIEW_FILE_BYTES) {
            controller.abort();
            if (res.body && typeof res.body.cancel === 'function') {
              await res.body.cancel().catch(() => undefined);
            }
            return { ok: false, message: '图片体积超过 4 MB 预览上限' };
          }
        }

        let bytes: Buffer;
        if (res.body && typeof res.body.getReader === 'function') {
          const reader = res.body.getReader();
          const chunks: Uint8Array[] = [];
          let totalBytes = 0;
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) {
                break;
              }
              if (value && value.byteLength > 0) {
                totalBytes += value.byteLength;
                if (totalBytes > MAX_PREVIEW_FILE_BYTES) {
                  controller.abort();
                  await reader.cancel().catch(() => undefined);
                  return { ok: false, message: '图片体积超过 4 MB 预览上限' };
                }
                chunks.push(value);
              }
            }
          } finally {
            reader.releaseLock();
          }
          bytes = Buffer.concat(chunks, totalBytes);
        } else if (typeof res.arrayBuffer === 'function') {
          const ab = await res.arrayBuffer();
          bytes = Buffer.from(ab);
          if (bytes.byteLength > MAX_PREVIEW_FILE_BYTES) {
            return { ok: false, message: '图片体积超过 4 MB 预览上限' };
          }
        } else {
          return { ok: false, message: '无法读取附件二进制内容' };
        }

        const detectedMime = detectImageMagicMime(bytes);
        if (!detectedMime || detectedMime !== declaredMime) {
          return {
            ok: false,
            message: '附件二进制魔数校验失败，文件类型与内容不匹配',
          };
        }

        return {
          ok: true,
          bytes,
          mimetype: detectedMime,
          size: bytes.byteLength,
        };
      } catch (err: unknown) {
        if (isAbortError(err)) {
          return { ok: false, message: `拉取 Slack 附件超时 (${this.timeoutMs}ms)` };
        }
        return {
          ok: false,
          message: redactSlackTokens(err instanceof Error ? err.message : String(err)),
        };
      } finally {
        clearTimeout(timeout);
      }
    }

    return { ok: false, message: '附件重定向次数超过上限，已拒绝加载' };
  }
}
