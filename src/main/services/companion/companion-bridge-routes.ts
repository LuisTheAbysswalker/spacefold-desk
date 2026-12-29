import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  MobileDropFileActionSchema,
  createEmptySlackCounts,
  type AgyEffortLevel,
  type MacActiveApp,
  type MobileBridgePushEvent,
  type MobileClipboardState,
  type MobileDropFileAction,
  type MobileDropItem,
  type MobileDropTextAction,
  type SlackSyncHours,
  type SlackTodoCounts,
} from '../../../shared/types';
import { isUnsafeInlineAttachmentMime } from '../local-im-bridge';
import type { MacFsBrowserLike } from '../mac-fs-browser';
import type { MacPowerControlLike } from '../mac-power-control';
import type { MacWindowControlLike } from '../mac-window-control';
import {
  MAX_DROP_TEXT_BYTES,
  buildContentDisposition,
  type MobileDropStore,
} from '../mobile-drop-store';
import { readLatestMobileUpdate } from '../mobile-update-store';
import { validateExternalUrl } from '../net-validation';
import { firstHeaderString, normalizeHeaderMime } from '../service-utils';
import {
  ALLOWED_CLIPBOARD_IMAGE_MIMES,
  BridgeClipboardTextBodySchema,
  BridgeCreateTextDropBodySchema,
  BridgeKeepAwakeBodySchema,
  BridgeWindowFocusBodySchema,
  MAX_CLIPBOARD_IMAGE_BYTES,
  MAX_CLIPBOARD_TEXT_BYTES,
  PayloadTooLargeError,
  parseNonNegativeIntQuery,
  readJsonBodyOrRespond,
  readRawBodyWithLimit,
  sendJson,
  streamFileWithRange,
  type BridgeClipboardAdapter,
  type MobileCompanionSlackServiceLike,
} from './companion-types';

export interface CompanionBridgeRoutesDeps {
  readonly getMacName: () => string;
  readonly macNameReady: Promise<void>;
  readonly mobileUpdatesDir: string;
  readonly slackInboxService: MobileCompanionSlackServiceLike;
  readonly getAgyConfig: () => { model: string; effort: AgyEffortLevel };
  readonly getSyncHours: () => SlackSyncHours;
  readonly getCounts: () => SlackTodoCounts | null;
  readonly clipboardAdapter: BridgeClipboardAdapter;
  readonly syncClipboardFromAdapter: (emitIfChanged: boolean) => {
    readonly state: MobileClipboardState;
    readonly pngBytes?: Buffer;
    readonly changed: boolean;
  };
  readonly writeClipboardTextFromMobile: (
    text: string,
    restorePreviousAfterMs?: number,
  ) => {
    readonly rev: number;
    readonly updatedAt: number;
    readonly restoreScheduled: boolean;
  };
  readonly writeClipboardImageFromMobile: (
    rawBytes: Buffer,
  ) =>
    | {
        readonly ok: true;
        readonly rev: number;
        readonly bytes: number;
        readonly width: number;
        readonly height: number;
      }
    | { readonly ok: false; readonly message: string };
  readonly macWindowControl: MacWindowControlLike;
  readonly getActiveAppState?: () => Promise<MacActiveApp | null>;
  readonly notifyWindowFocused?: () => void;
  readonly macPowerControl: MacPowerControlLike;
  readonly macFsBrowser?: MacFsBrowserLike;
  readonly dropStore: MobileDropStore;
  readonly openExternalUrlFn: (url: string) => Promise<void>;
  readonly onMobileDropReceived?: (
    item: MobileDropItem,
    action: MobileDropTextAction | MobileDropFileAction,
  ) => void;
  readonly notifyDesktopBridgeEvent: (event: MobileBridgePushEvent) => void;
  readonly broadcastBridgeEvent: (event: MobileBridgePushEvent) => void;
}

/**
 * Handles authenticated health, mobile APK update, clipboard, window control, system/power/wake,
 * bidirectional Mobile Drop, and Mac FS browser endpoints.
 */
export async function handleCompanionBridgeRoutes(
  deps: CompanionBridgeRoutesDeps,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  pathname: string,
  parsedUrl: URL,
): Promise<boolean> {
  if (pathname === '/api/v1/health' && method === 'GET') {
    const listenerState = deps.slackInboxService.getListenerState();
    const agyConfig = deps.getAgyConfig();
    const syncHours = deps.getSyncHours();
    const counts = deps.getCounts() ?? createEmptySlackCounts();
    sendJson(res, 200, {
      ok: true,
      macName: deps.getMacName(),
      listenerState,
      agyConfig,
      syncHours,
      counts,
    });
    return true;
  }

  if (pathname === '/api/v1/mobile-update/latest' && method === 'GET') {
    const latest = await readLatestMobileUpdate(deps.mobileUpdatesDir);
    if (!latest.ok) {
      sendJson(res, latest.status, {
        ok: false,
        error: latest.error,
        message: latest.message,
      });
      return true;
    }
    if (!latest.available) {
      sendJson(res, 200, {
        ok: true,
        available: false,
        macName: deps.getMacName(),
      });
      return true;
    }
    sendJson(res, 200, {
      ok: true,
      available: true,
      macName: deps.getMacName(),
      update: latest.manifest,
    });
    return true;
  }

  if (pathname === '/api/v1/mobile-update/apk' && (method === 'GET' || method === 'HEAD')) {
    const latest = await readLatestMobileUpdate(deps.mobileUpdatesDir);
    if (!latest.ok) {
      sendJson(res, latest.status, {
        ok: false,
        error: latest.error,
        message: latest.message,
      });
      return true;
    }
    if (!latest.available) {
      sendJson(res, 404, {
        ok: false,
        error: 'not_found',
        message: '暂无可用的移动端安装包',
      });
      return true;
    }

    const expectedSha = (parsedUrl.searchParams.get('sha256') ?? '').trim().toLowerCase();
    if (expectedSha.length > 0 && expectedSha !== latest.manifest.sha256) {
      sendJson(res, 409, {
        ok: false,
        error: 'version_changed',
        message: 'Mac 端安装包已更新，请重新检查更新后再下载',
      });
      return true;
    }

    const baseHeaders: Record<string, string | number> = {
      'Content-Type': 'application/vnd.android.package-archive',
      'Content-Disposition': `attachment; filename="${latest.manifest.fileName}"`,
      'X-Spacefold-Sha256': latest.manifest.sha256,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    };
    streamFileWithRange(req, res, method, latest.apkPath, latest.manifest.size, baseHeaders);
    return true;
  }

  // -----------------------------------------------------------------------
  // Bridge Endpoints: Clipboard, Mac Windows, System/Power, Bidirectional Drop
  // -----------------------------------------------------------------------

  if (pathname === '/api/v1/bridge/clipboard' && method === 'GET') {
    const { state } = deps.syncClipboardFromAdapter(false);
    sendJson(res, 200, state);
    return true;
  }

  if (pathname === '/api/v1/bridge/clipboard/image' && method === 'GET') {
    const { state, pngBytes } = deps.syncClipboardFromAdapter(false);
    let effectiveBytes = pngBytes && pngBytes.length > 0 ? pngBytes : null;
    if (!effectiveBytes && state.kind !== 'image') {
      try {
        const fallbackImg = deps.clipboardAdapter.readImage();
        if (fallbackImg && fallbackImg.pngBytes.length > 0) {
          effectiveBytes = fallbackImg.pngBytes;
        }
      } catch {
        effectiveBytes = null;
      }
    }
    if (!effectiveBytes || effectiveBytes.length === 0) {
      sendJson(res, 404, {
        ok: false,
        error: 'no_clipboard_image',
        message: '当前 Mac 剪贴板中没有图片',
      });
      return true;
    }
    res.writeHead(200, {
      'Content-Type': 'image/png',
      'Content-Length': effectiveBytes.length,
      'X-Clipboard-Rev': String(state.rev),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    });
    res.end(effectiveBytes);
    return true;
  }

  if (pathname === '/api/v1/bridge/clipboard/text' && method === 'POST') {
    const body = await readJsonBodyOrRespond(req, res, false, 512 * 1024);
    if (body === undefined) return true;
    const parsed = BridgeClipboardTextBodySchema.safeParse(body);
    if (!parsed.success) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: '剪贴板文本参数无效',
      });
      return true;
    }
    if (Buffer.byteLength(parsed.data.text, 'utf8') > MAX_CLIPBOARD_TEXT_BYTES) {
      sendJson(res, 413, {
        ok: false,
        error: 'payload_too_large',
        message: '剪贴板文本超过 256 KB 上限',
      });
      return true;
    }
    const result = deps.writeClipboardTextFromMobile(
      parsed.data.text,
      parsed.data.restorePreviousAfterMs,
    );
    sendJson(res, 200, {
      ok: true,
      rev: result.rev,
      updatedAt: result.updatedAt,
      ...(result.restoreScheduled ? { restoreScheduled: true } : {}),
    });
    return true;
  }

  if (pathname === '/api/v1/bridge/clipboard/image' && method === 'POST') {
    const contentType = normalizeHeaderMime(req.headers['content-type']);
    if (contentType.length > 0 && !ALLOWED_CLIPBOARD_IMAGE_MIMES.has(contentType)) {
      req.resume();
      sendJson(res, 415, {
        ok: false,
        error: 'unsupported_media_type',
        message: '仅支持 PNG / JPEG / WebP 图片格式',
      });
      return true;
    }

    let rawBytes: Buffer;
    try {
      rawBytes = await readRawBodyWithLimit(
        req,
        MAX_CLIPBOARD_IMAGE_BYTES,
        '图片大小超过 16 MB 上限',
      );
    } catch (err: unknown) {
      if (err instanceof PayloadTooLargeError) {
        sendJson(res, 413, {
          ok: false,
          error: 'payload_too_large',
          message: err.message,
        });
        return true;
      }
      sendJson(res, 400, {
        ok: false,
        error: 'bad_request',
        message: '读取图片数据失败',
      });
      return true;
    }

    if (rawBytes.length === 0) {
      sendJson(res, 400, {
        ok: false,
        error: 'empty_image',
        message: '图片内容不能为空',
      });
      return true;
    }

    const written = deps.writeClipboardImageFromMobile(rawBytes);
    if (!written.ok) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_image',
        message: written.message,
      });
      return true;
    }

    sendJson(res, 200, written);
    return true;
  }

  if (pathname === '/api/v1/bridge/windows' && method === 'GET') {
    const result = await deps.macWindowControl.listWindows();
    sendJson(res, 200, result);
    return true;
  }

  if (pathname === '/api/v1/bridge/active-app' && method === 'GET') {
    const app = deps.getActiveAppState
      ? await deps.getActiveAppState()
      : deps.macWindowControl.getActiveApp
        ? await deps.macWindowControl.getActiveApp()
        : null;
    sendJson(res, 200, { ok: true, app });
    return true;
  }

  if (pathname === '/api/v1/bridge/windows/focus' && method === 'POST') {
    const body = await readJsonBodyOrRespond(req, res, false);
    if (body === undefined) return true;
    const parsed = BridgeWindowFocusBodySchema.safeParse(body);
    if (!parsed.success) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: `窗口切换参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      });
      return true;
    }
    const result = await deps.macWindowControl.focusWindow(parsed.data);
    if (result.ok && result.focused) {
      deps.notifyWindowFocused?.();
    }
    sendJson(res, 200, result);
    return true;
  }

  if (pathname === '/api/v1/bridge/system' && method === 'GET') {
    await deps.macNameReady;
    const result = await deps.macPowerControl.getSystemStatus(deps.getMacName());
    sendJson(res, result.ok ? 200 : 500, result);
    return true;
  }

  if (pathname === '/api/v1/bridge/system/keep-awake' && method === 'POST') {
    const body = await readJsonBodyOrRespond(req, res, false);
    if (body === undefined) return true;
    const parsed = BridgeKeepAwakeBodySchema.safeParse(body);
    if (!parsed.success) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: `防休眠参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      });
      return true;
    }
    await deps.macNameReady;
    const result = await deps.macPowerControl.setKeepAwake(parsed.data, deps.getMacName());
    if (result.ok) {
      deps.notifyDesktopBridgeEvent({ type: 'preferences_updated' });
    }
    sendJson(res, result.ok ? 200 : 500, result);
    return true;
  }

  if (pathname === '/api/v1/bridge/system/wake-display' && method === 'POST') {
    const body = await readJsonBodyOrRespond(req, res, true);
    if (body === undefined) return true;
    const result = await deps.macPowerControl.wakeDisplay();
    sendJson(res, 200, result);
    return true;
  }

  if (pathname === '/api/v1/bridge/drops' && method === 'GET') {
    sendJson(res, 200, {
      items: deps.dropStore.listItems(),
    });
    return true;
  }

  if (pathname === '/api/v1/bridge/drops' && method === 'POST') {
    const body = await readJsonBodyOrRespond(req, res, false, 512 * 1024);
    if (body === undefined) return true;
    const parsed = BridgeCreateTextDropBodySchema.safeParse(body);
    if (!parsed.success) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: `随手传参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      });
      return true;
    }
    if (Buffer.byteLength(parsed.data.text, 'utf8') > MAX_DROP_TEXT_BYTES) {
      sendJson(res, 413, {
        ok: false,
        error: 'payload_too_large',
        message: '文本内容超过 256 KB 上限',
      });
      return true;
    }

    const action = parsed.data.action;
    if (action === 'open_url') {
      const validated = validateExternalUrl(parsed.data.text);
      if (!validated.ok) {
        sendJson(res, 400, {
          ok: false,
          error: 'invalid_url',
          message: validated.message,
        });
        return true;
      }
    }

    const created = await deps.dropStore.createTextDrop({
      direction: 'mobile_to_mac',
      kind: parsed.data.kind,
      text: parsed.data.text,
    });
    if (!created.ok) {
      sendJson(res, created.status, {
        ok: false,
        error: created.error,
        message: created.message,
      });
      return true;
    }

    const item = created.item;
    if (action === 'clipboard' && item.text) {
      deps.writeClipboardTextFromMobile(item.text);
    } else if (action === 'open_url' && item.text) {
      const validated = validateExternalUrl(item.text);
      if (validated.ok) {
        void deps.openExternalUrlFn(validated.url).catch(() => undefined);
      }
    }

    try {
      deps.onMobileDropReceived?.(item, action);
    } catch {
      // Isolate desktop notification errors from HTTP response
    }

    deps.broadcastBridgeEvent({ type: 'drop_created', item });
    sendJson(res, 200, { ok: true, item });
    return true;
  }

  if (pathname === '/api/v1/bridge/drops/file' && method === 'POST') {
    const rawAction = firstHeaderString(req.headers['x-drop-action'])?.trim();
    let action: MobileDropFileAction = 'save';
    if (rawAction && rawAction.length > 0) {
      const parsedAction = MobileDropFileActionSchema.safeParse(rawAction);
      if (!parsedAction.success) {
        req.resume();
        sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: 'X-Drop-Action 参数无效（仅支持 save 或 clipboard）',
        });
        return true;
      }
      action = parsedAction.data;
    }

    const rawFileName = firstHeaderString(req.headers['x-file-name']);
    const contentType = firstHeaderString(req.headers['content-type']);
    const rawLength = firstHeaderString(req.headers['content-length']);
    const declaredLength =
      rawLength !== undefined && rawLength.trim().length > 0 ? Number(rawLength) : undefined;

    const saved = await deps.dropStore.saveInboundMobileFileStream(req, {
      rawFileName,
      contentType,
      declaredLength,
    });
    if (!saved.ok) {
      req.resume();
      sendJson(res, saved.status, {
        ok: false,
        error: saved.error,
        message: saved.message,
      });
      return true;
    }

    const item = saved.item;
    let clipboardWritten = false;
    if (
      action === 'clipboard' &&
      item.kind === 'image' &&
      item.savedPath &&
      (item.size ?? 0) <= MAX_CLIPBOARD_IMAGE_BYTES
    ) {
      try {
        const imgBytes = await readFile(item.savedPath);
        const clipResult = deps.writeClipboardImageFromMobile(imgBytes);
        clipboardWritten = clipResult.ok;
      } catch {
        clipboardWritten = false;
      }
    }

    const effectiveAction: MobileDropFileAction = clipboardWritten ? 'clipboard' : 'save';

    try {
      deps.onMobileDropReceived?.(item, effectiveAction);
    } catch {
      // Isolate desktop notification errors from HTTP response
    }

    deps.broadcastBridgeEvent({ type: 'drop_created', item });
    sendJson(res, 200, {
      ok: true,
      item,
      ...(action === 'clipboard' ? { clipboardWritten } : {}),
    });
    return true;
  }

  const dropFileMatch = /^\/api\/v1\/bridge\/drops\/([^/]+)\/file$/.exec(pathname);
  if (dropFileMatch && (method === 'GET' || method === 'HEAD')) {
    const dropId = dropFileMatch[1] ?? '';
    const resolved = await deps.dropStore.resolveFileForDownload(dropId);
    if (!resolved.ok) {
      sendJson(res, resolved.status, {
        ok: false,
        error: resolved.error,
        message: resolved.message,
      });
      return true;
    }

    const safeContentType = isUnsafeInlineAttachmentMime(resolved.mime)
      ? 'application/octet-stream'
      : resolved.mime || 'application/octet-stream';
    const baseHeaders: Record<string, string | number> = {
      'Content-Type': safeContentType,
      'Content-Disposition': buildContentDisposition(resolved.fileName),
      'Content-Security-Policy': "sandbox; default-src 'none'",
      'X-File-Sha256': resolved.item.sha256 ?? '',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    };
    streamFileWithRange(req, res, method, resolved.filePath, resolved.size, baseHeaders);
    return true;
  }

  const dropDeleteMatch = /^\/api\/v1\/bridge\/drops\/([^/]+)$/.exec(pathname);
  if (dropDeleteMatch && method === 'DELETE') {
    req.resume();
    const dropId = dropDeleteMatch[1] ?? '';
    const { deleted } = await deps.dropStore.deleteDrop(dropId);
    if (!deleted) {
      sendJson(res, 404, {
        ok: false,
        error: 'not_found',
        message: '随手传记录不存在',
      });
      return true;
    }
    deps.broadcastBridgeEvent({ type: 'drop_deleted', id: dropId });
    sendJson(res, 200, { ok: true, id: dropId });
    return true;
  }

  // -----------------------------------------------------------------------
  // Mac FS Browser Endpoints (`/api/v1/fs/*` + legacy `/api/v1/agy/fs/*` aliases)
  // -----------------------------------------------------------------------
  if (pathname.startsWith('/api/v1/fs/') || pathname.startsWith('/api/v1/agy/fs/')) {
    return handleMacFsRequest(deps.macFsBrowser, res, method, pathname, parsedUrl);
  }

  return false;
}

async function handleMacFsRequest(
  macFsBrowser: MacFsBrowserLike | undefined,
  res: ServerResponse,
  method: string,
  pathname: string,
  parsedUrl: URL,
): Promise<boolean> {
  const isDirsRoute = pathname === '/api/v1/fs/dirs' || pathname === '/api/v1/agy/fs/dirs';
  const isFileRoute = pathname === '/api/v1/fs/file' || pathname === '/api/v1/agy/fs/file';

  if (isDirsRoute && method === 'GET') {
    if (!macFsBrowser) {
      sendJson(res, 503, {
        ok: false,
        error: 'fs_unavailable',
        message: 'Mac 文件浏览服务未启用',
      });
      return true;
    }
    const rawPath = parsedUrl.searchParams.get('path') ?? undefined;
    const result = await macFsBrowser.listDirectories(rawPath);
    if (!result.ok) {
      sendJson(res, result.status, {
        ok: false,
        error: result.error,
        message: result.message,
      });
      return true;
    }
    sendJson(res, 200, { ok: true, ...result.listing });
    return true;
  }

  if (isFileRoute && method === 'GET') {
    if (!macFsBrowser) {
      sendJson(res, 503, {
        ok: false,
        error: 'fs_unavailable',
        message: 'Mac 文件浏览服务未启用',
      });
      return true;
    }
    const rawPath = (parsedUrl.searchParams.get('path') ?? '').trim();
    const rawStart = parseNonNegativeIntQuery(parsedUrl.searchParams.get('startLine'));
    const rawEnd = parseNonNegativeIntQuery(parsedUrl.searchParams.get('endLine'));
    if (rawStart === 'invalid' || rawEnd === 'invalid') {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: '行号参数 startLine / endLine 无效',
      });
      return true;
    }
    const result = await macFsBrowser.readFilePreview(rawPath, {
      ...(rawStart !== null && rawStart >= 1 ? { startLine: rawStart } : {}),
      ...(rawEnd !== null && rawEnd >= 1 ? { endLine: rawEnd } : {}),
    });
    if (!result.ok) {
      sendJson(res, result.status, {
        ok: false,
        error: result.error,
        message: result.message,
      });
      return true;
    }
    sendJson(res, 200, { ok: true, ...result.file });
    return true;
  }

  return false;
}
