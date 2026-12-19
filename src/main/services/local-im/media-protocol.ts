import { LOCAL_IM_MAX_ATTACHMENT_BYTES } from '../../../shared/local-im-types';
import {
  isSafeMediaProtocolImageMime,
  type LocalImAttachmentStreamResult,
} from './http-transport';

export const LOCAL_IM_MEDIA_PROTOCOL_SCHEME = 'spacefold-im-media';

const SAFE_MEDIA_ATTACHMENT_ID_RE = /^[a-zA-Z0-9._-]+$/;

export interface LocalImAttachmentStreamProvider {
  openAttachmentStream(
    attachmentId: string,
    options?: { readonly thumb?: boolean; readonly signal?: AbortSignal },
  ): Promise<LocalImAttachmentStreamResult>;
  openIntelCoverStream?(
    topicId: string,
    itemHash: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<LocalImAttachmentStreamResult>;
}

function isSafeSegmentId(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 128 &&
    value !== '.' &&
    value !== '..' &&
    !value.includes('..') &&
    SAFE_MEDIA_ATTACHMENT_ID_RE.test(value)
  );
}

/**
 * Creates the Electron `protocol.handle('spacefold-im-media', ...)` handler.
 * Accepts ONLY:
 * - `GET spacefold-im-media://attachment/<id>(?thumb=1&retry=N)`
 * - `GET spacefold-im-media://intel-cover/<topicId>/<itemHash>(?retry=N)`
 * streaming directly from the authenticated loopback `LocalImBridgeService` without
 * ever exposing Bearer tokens to the Renderer or weakening Electron's image CSP.
 */
export function createLocalImMediaProtocolHandler(
  getBridge: () => LocalImAttachmentStreamProvider | null,
): (request: Request) => Promise<Response> {
  const emptyErrorResponse = (status: number): Response =>
    new Response(null, {
      status,
      headers: {
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      },
    });

  return async (request: Request): Promise<Response> => {
    if (request.method.toUpperCase() !== 'GET') {
      return emptyErrorResponse(405);
    }

    let parsed: URL;
    try {
      parsed = new URL(request.url);
    } catch {
      return emptyErrorResponse(400);
    }

    if (
      parsed.protocol !== `${LOCAL_IM_MEDIA_PROTOCOL_SCHEME}:` ||
      parsed.username !== '' ||
      parsed.password !== '' ||
      parsed.port !== '' ||
      parsed.hash !== ''
    ) {
      return emptyErrorResponse(400);
    }

    const host = parsed.hostname.toLowerCase();
    if (host !== 'attachment' && host !== 'intel-cover') {
      return emptyErrorResponse(403);
    }

    const bridge = getBridge();
    if (!bridge) {
      return emptyErrorResponse(503);
    }

    let opened: LocalImAttachmentStreamResult;
    if (host === 'attachment') {
      const segmentMatch = /^\/([^/]+)$/.exec(parsed.pathname);
      if (!segmentMatch?.[1]) {
        return emptyErrorResponse(400);
      }

      let attachmentId: string;
      try {
        attachmentId = decodeURIComponent(segmentMatch[1]);
      } catch {
        return emptyErrorResponse(400);
      }

      if (!isSafeSegmentId(attachmentId)) {
        return emptyErrorResponse(400);
      }

      let thumb = false;
      for (const [key, value] of parsed.searchParams.entries()) {
        if (key === 'thumb' && (value === '1' || value === '0')) {
          thumb = value === '1';
        } else if (key === 'retry' && /^\d{1,6}$/.test(value)) {
          // Cache-busting retry counter allowed for renderer image reloads
        } else {
          return emptyErrorResponse(400);
        }
      }

      opened = await bridge.openAttachmentStream(attachmentId, {
        thumb,
        signal: request.signal,
      });
    } else {
      const coverMatch = /^\/([^/]+)\/([^/]+)$/.exec(parsed.pathname);
      if (!coverMatch?.[1] || !coverMatch?.[2]) {
        return emptyErrorResponse(400);
      }
      let topicId: string;
      let itemHash: string;
      try {
        topicId = decodeURIComponent(coverMatch[1]);
        itemHash = decodeURIComponent(coverMatch[2]);
      } catch {
        return emptyErrorResponse(400);
      }
      if (!isSafeSegmentId(topicId) || !isSafeSegmentId(itemHash)) {
        return emptyErrorResponse(400);
      }
      for (const [key, value] of parsed.searchParams.entries()) {
        if (key === 'retry' && /^\d{1,6}$/.test(value)) {
          // Cache-busting retry counter allowed for renderer image reloads
        } else {
          return emptyErrorResponse(400);
        }
      }
      if (!bridge.openIntelCoverStream) {
        return emptyErrorResponse(503);
      }
      opened = await bridge.openIntelCoverStream(topicId, itemHash, {
        signal: request.signal,
      });
    }
    if (!opened.ok) {
      const status =
        opened.statusCode && opened.statusCode >= 400 && opened.statusCode <= 599
          ? opened.statusCode
          : 502;
      return emptyErrorResponse(status);
    }

    const baseMime = opened.mimeType.split(';')[0]?.trim().toLowerCase() ?? '';
    if (!isSafeMediaProtocolImageMime(baseMime)) {
      opened.abort();
      return emptyErrorResponse(415);
    }

    let closed = false;
    let totalBytes = 0;
    const webStream = new ReadableStream<Uint8Array>({
      start(controller) {
        opened.stream.on('data', (chunk: Buffer | string) => {
          if (closed) return;
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
          totalBytes += buf.length;
          if (totalBytes > LOCAL_IM_MAX_ATTACHMENT_BYTES) {
            closed = true;
            opened.abort();
            try {
              controller.error(new Error('Attachment exceeded 16 MiB limit'));
            } catch {
              // Already closed/errored
            }
            return;
          }
          try {
            controller.enqueue(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
            if ((controller.desiredSize ?? 1) <= 0) {
              opened.stream.pause();
            }
          } catch {
            closed = true;
            opened.abort();
          }
        });

        opened.stream.once('end', () => {
          if (closed) return;
          closed = true;
          try {
            controller.close();
          } catch {
            // Already closed/errored
          }
        });

        opened.stream.once('error', (err: Error) => {
          if (closed) return;
          closed = true;
          try {
            controller.error(err);
          } catch {
            // Already closed/errored
          }
        });

        opened.stream.once('close', () => {
          if (closed) return;
          closed = true;
          try {
            controller.error(new Error('Upstream attachment stream closed prematurely'));
          } catch {
            // Already closed/errored
          }
        });
      },
      pull() {
        if (!closed && opened.stream.isPaused()) {
          opened.stream.resume();
        }
      },
      cancel() {
        closed = true;
        opened.abort();
      },
    });

    const headers: Record<string, string> = {
      'Content-Type': baseMime,
      'Content-Security-Policy': 'sandbox',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=3600',
    };
    if (opened.contentLength !== undefined) {
      headers['Content-Length'] = String(opened.contentLength);
    }

    return new Response(webStream, {
      status: 200,
      headers,
    });
  };
}
