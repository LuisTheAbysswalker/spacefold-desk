import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  SlackAgyConfigInputSchema,
  SlackPreferencesPatchSchema,
  SlackTodoFilterSchema,
  createEmptySlackCounts,
  formatFirstZodIssue,
  type AgyEffortLevel,
  type MobileBridgePushEvent,
  type SlackAgyConfigInput,
  type SlackPreferencesPatch,
  type SlackReplyAssistResult,
  type SlackTodoCounts,
} from '../../../shared/types';
import { redactSlackTokens } from '../../utils/slack-redaction';
import {
  AssistBodySchema,
  BatchStatusBodySchema,
  ReactBodySchema,
  ReplyBodySchema,
  SaveDraftBodySchema,
  SyncBodySchema,
  TodoStatusBodySchema,
  classifyFilePreviewErrorStatus,
  createDefaultMobileSlackPreferences,
  createRequestAbortSignal,
  parseBooleanQueryFlag,
  parsePositiveTodoId,
  readJsonBodyOrRespond,
  sendJson,
  type MobileCompanionSlackPreferences,
  type MobileCompanionSlackServiceLike,
} from './companion-types';

export interface CompanionSlackRoutesDeps {
  readonly slackInboxService: MobileCompanionSlackServiceLike;
  readonly runTrackedSlackOp: <T>(operation: () => Promise<T>) => Promise<T>;
  readonly getCounts: () => SlackTodoCounts | null;
  readonly getSlackPrefs?: () => MobileCompanionSlackPreferences;
  readonly updateSlackPrefs?: (
    patch: SlackPreferencesPatch,
  ) => Promise<MobileCompanionSlackPreferences>;
  readonly updateAgyConfig: (
    input: SlackAgyConfigInput,
  ) => Promise<{ model: string; effort: AgyEffortLevel }>;
  readonly notifyDesktopBridgeEvent: (event: MobileBridgePushEvent) => void;
}

/**
 * Handles all authenticated `/api/v1/slack/*` REST endpoints (excluding `/api/v1/slack/events` SSE).
 * Returns `true` when a route matched and was handled.
 */
export async function handleCompanionSlackRoutes(
  deps: CompanionSlackRoutesDeps,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  pathname: string,
  parsedUrl: URL,
): Promise<boolean> {
  if (pathname === '/api/v1/slack/todos' && method === 'GET') {
    const statusParam = parsedUrl.searchParams.get('status') ?? 'pending';
    const parsedFilter = SlackTodoFilterSchema.safeParse(statusParam);
    if (!parsedFilter.success) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: '筛选状态参数无效',
      });
      return true;
    }
    const result = await deps.runTrackedSlackOp(() =>
      Promise.resolve(deps.slackInboxService.listTodos(parsedFilter.data)),
    );
    sendJson(res, 200, result);
    return true;
  }

  const singleTodoMatch = /^\/api\/v1\/slack\/todos\/([^/]+)$/.exec(pathname);
  if (singleTodoMatch && method === 'GET') {
    const todoId = parsePositiveTodoId(singleTodoMatch[1] ?? '');
    if (todoId === null) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: '待办 ID 无效',
      });
      return true;
    }
    const result = await deps.runTrackedSlackOp(async () => {
      if (typeof deps.slackInboxService.getTodoById === 'function') {
        return deps.slackInboxService.getTodoById(todoId);
      }
      const list = await deps.slackInboxService.listTodos('all');
      if (!list.ok) {
        return { ok: false as const, message: list.message };
      }
      const found = list.items.find((item) => item.id === todoId);
      if (!found) {
        return { ok: false as const, message: `未找到待办 #${todoId}` };
      }
      return { ok: true as const, todo: found, counts: list.counts };
    });
    if (!result.ok || !result.todo) {
      const notFound = result.ok || /未找到|不存在/.test(result.message);
      sendJson(res, notFound ? 404 : 500, {
        ok: false,
        error: notFound ? 'todo_not_found' : 'todo_lookup_failed',
        message: result.ok ? `未找到待办 #${todoId}` : result.message,
      });
      return true;
    }
    sendJson(res, 200, {
      ok: true,
      todo: result.todo,
      counts: result.counts ?? deps.getCounts() ?? createEmptySlackCounts(),
    });
    return true;
  }

  if (pathname === '/api/v1/slack/files/preview' && method === 'GET') {
    const todoId = parsePositiveTodoId(parsedUrl.searchParams.get('todoId') ?? '');
    const fileId = (parsedUrl.searchParams.get('fileId') ?? '').trim();
    if (todoId === null || fileId.length === 0 || fileId.length > 128) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: '文件预览参数无效',
      });
      return true;
    }
    const result = await deps.runTrackedSlackOp(() =>
      deps.slackInboxService.fetchFilePreviewBytes({ todoId, fileId }),
    );
    if (!result.ok) {
      sendJson(res, classifyFilePreviewErrorStatus(result.message), {
        ok: false,
        error: 'file_preview_failed',
        message: redactSlackTokens(result.message),
      });
      return true;
    }
    res.writeHead(200, {
      'Content-Type': result.mimetype,
      'Content-Length': result.bytes.length,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=300',
    });
    res.end(result.bytes);
    return true;
  }

  if (pathname === '/api/v1/slack/todos/batch-status' && method === 'POST') {
    const body = await readJsonBodyOrRespond(req, res, false);
    if (body === undefined) return true;
    const parsed = BatchStatusBodySchema.safeParse(body);
    if (!parsed.success) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: `批量状态更新参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      });
      return true;
    }
    const result = await deps.runTrackedSlackOp(() =>
      Promise.resolve(deps.slackInboxService.batchUpdateStatus(parsed.data)),
    );
    sendJson(res, 200, result);
    return true;
  }

  if (pathname === '/api/v1/slack/drafts' && method === 'GET') {
    const result = await deps.runTrackedSlackOp(() =>
      Promise.resolve(deps.slackInboxService.listDrafts()),
    );
    sendJson(res, 200, result);
    return true;
  }

  const draftMatch = /^\/api\/v1\/slack\/drafts\/([^/]+)$/.exec(pathname);
  if (draftMatch && (method === 'PUT' || method === 'DELETE')) {
    const todoId = parsePositiveTodoId(draftMatch[1] ?? '');
    if (todoId === null) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: '待办 ID 无效',
      });
      return true;
    }
    if (method === 'PUT') {
      const body = await readJsonBodyOrRespond(req, res, false);
      if (body === undefined) return true;
      const parsed = SaveDraftBodySchema.safeParse(body);
      if (!parsed.success) {
        sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: `草稿参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
        });
        return true;
      }
      const result = await deps.runTrackedSlackOp(() =>
        Promise.resolve(
          deps.slackInboxService.saveDraft({
            todoId,
            draftText: parsed.data.draftText,
            pickedMentions: parsed.data.pickedMentions,
          }),
        ),
      );
      sendJson(res, 200, result);
      return true;
    }
    req.resume();
    const result = await deps.runTrackedSlackOp(() =>
      Promise.resolve(deps.slackInboxService.deleteDraft(todoId)),
    );
    sendJson(res, 200, result);
    return true;
  }

  if (pathname === '/api/v1/slack/preferences' && method === 'GET') {
    const prefs = deps.getSlackPrefs ? deps.getSlackPrefs() : createDefaultMobileSlackPreferences();
    sendJson(res, 200, {
      ok: true,
      ...prefs,
      preferences: prefs,
    });
    return true;
  }

  if (pathname === '/api/v1/slack/preferences' && method === 'PATCH') {
    const body = await readJsonBodyOrRespond(req, res, false);
    if (body === undefined) return true;
    const parsed = SlackPreferencesPatchSchema.safeParse(body);
    if (!parsed.success) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: `Slack 偏好参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      });
      return true;
    }
    if (!deps.updateSlackPrefs) {
      sendJson(res, 501, {
        ok: false,
        error: 'not_supported',
        message: '当前服务未启用偏好更新',
      });
      return true;
    }
    const updated = await deps.updateSlackPrefs(parsed.data);
    deps.notifyDesktopBridgeEvent({ type: 'preferences_updated' });
    sendJson(res, 200, {
      ok: true,
      ...updated,
      preferences: updated,
    });
    return true;
  }

  const contextMatch = /^\/api\/v1\/slack\/todos\/([^/]+)\/context$/.exec(pathname);
  if (contextMatch && method === 'GET') {
    const todoId = parsePositiveTodoId(contextMatch[1] ?? '');
    if (todoId === null) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: '待办 ID 无效',
      });
      return true;
    }
    const result = await deps.runTrackedSlackOp(() => deps.slackInboxService.getTodoContext(todoId));
    sendJson(res, 200, result);
    return true;
  }

  const statusMatch = /^\/api\/v1\/slack\/todos\/([^/]+)\/status$/.exec(pathname);
  if (statusMatch && method === 'POST') {
    const todoId = parsePositiveTodoId(statusMatch[1] ?? '');
    if (todoId === null) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: '待办 ID 无效',
      });
      return true;
    }
    const body = await readJsonBodyOrRespond(req, res, false);
    if (body === undefined) return true;
    const parsed = TodoStatusBodySchema.safeParse(body);
    if (!parsed.success) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: `状态更新参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      });
      return true;
    }
    const result = await deps.runTrackedSlackOp(() =>
      Promise.resolve(
        deps.slackInboxService.updateTodoStatus({
          todoId,
          status: parsed.data.status,
          until: parsed.data.until,
          note: parsed.data.note,
        }),
      ),
    );
    sendJson(res, 200, result);
    return true;
  }

  if (pathname === '/api/v1/slack/sync' && method === 'POST') {
    const body = await readJsonBodyOrRespond(req, res, true);
    if (body === undefined) return true;
    const parsed = SyncBodySchema.safeParse(body);
    if (!parsed.success) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: '同步小时数参数无效',
      });
      return true;
    }
    const result = await deps.runTrackedSlackOp(() =>
      deps.slackInboxService.syncTodos(parsed.data.hours),
    );
    sendJson(res, 200, result);
    return true;
  }

  const replyMatch = /^\/api\/v1\/slack\/todos\/([^/]+)\/reply$/.exec(pathname);
  if (replyMatch && method === 'POST') {
    const todoId = parsePositiveTodoId(replyMatch[1] ?? '');
    if (todoId === null) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: '待办 ID 无效',
      });
      return true;
    }
    const body = await readJsonBodyOrRespond(req, res, false);
    if (body === undefined) return true;
    const parsed = ReplyBodySchema.safeParse(body);
    if (!parsed.success) {
      sendJson(res, 400, {
        ok: false,
        error: 'confirmation_required',
        message: `发送回复参数校验失败（必须显式确认 confirmed: true）: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      });
      return true;
    }
    const result = await deps.runTrackedSlackOp(() =>
      deps.slackInboxService.replyTodo({
        todoId,
        text: parsed.data.text,
        sendToMainChannel: parsed.data.sendToMainChannel,
        confirmed: parsed.data.confirmed,
      }),
    );
    sendJson(res, 200, result);
    return true;
  }

  const reactMatch = /^\/api\/v1\/slack\/todos\/([^/]+)\/react$/.exec(pathname);
  if (reactMatch && method === 'POST') {
    const todoId = parsePositiveTodoId(reactMatch[1] ?? '');
    if (todoId === null) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: '待办 ID 无效',
      });
      return true;
    }
    const body = await readJsonBodyOrRespond(req, res, false);
    if (body === undefined) return true;
    const parsed = ReactBodySchema.safeParse(body);
    if (!parsed.success) {
      sendJson(res, 400, {
        ok: false,
        error: 'confirmation_required',
        message: `表情回应参数校验失败（必须显式确认 confirmed: true）: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      });
      return true;
    }
    const result = await deps.runTrackedSlackOp(() =>
      deps.slackInboxService.reactTodo({
        todoId,
        emoji: parsed.data.emoji,
        markDone: parsed.data.markDone,
        remove: parsed.data.remove,
        ...(parsed.data.targetTs !== undefined ? { targetTs: parsed.data.targetTs } : {}),
        confirmed: parsed.data.confirmed,
      }),
    );
    sendJson(res, 200, result);
    return true;
  }

  if (pathname === '/api/v1/slack/reactions/frequent' && method === 'GET') {
    const forceRefresh = parseBooleanQueryFlag(parsedUrl.searchParams.get('forceRefresh'));
    const result = await deps.runTrackedSlackOp(() =>
      deps.slackInboxService.getFrequentReactions({ forceRefresh }),
    );
    sendJson(res, 200, result);
    return true;
  }

  if (pathname === '/api/v1/slack/mentions' && method === 'GET') {
    const forceRefresh = parseBooleanQueryFlag(parsedUrl.searchParams.get('forceRefresh'));
    const result = await deps.runTrackedSlackOp(() =>
      deps.slackInboxService.listMentionTargets({ forceRefresh }),
    );
    sendJson(res, 200, result);
    return true;
  }

  if (pathname === '/api/v1/slack/assist' && method === 'POST') {
    const body = await readJsonBodyOrRespond(req, res, false, 1024 * 1024);
    if (body === undefined) return true;
    const parsed = AssistBodySchema.safeParse(body);
    if (!parsed.success) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: `AI 助手参数无效: ${formatFirstZodIssue(parsed.error)}`,
      });
      return true;
    }
    const { signal, cleanup } = createRequestAbortSignal(res);
    let result: SlackReplyAssistResult;
    try {
      result = await deps.runTrackedSlackOp(() =>
        deps.slackInboxService.assistReply(parsed.data, { signal }),
      );
    } finally {
      cleanup();
    }
    if (!res.destroyed && !res.writableEnded) {
      sendJson(res, 200, result);
    }
    return true;
  }

  if (pathname === '/api/v1/slack/assist/cancel' && method === 'POST') {
    req.resume();
    const result = deps.slackInboxService.cancelAssist();
    sendJson(res, 200, result);
    return true;
  }

  if (pathname === '/api/v1/slack/agy-config' && method === 'POST') {
    const body = await readJsonBodyOrRespond(req, res, false);
    if (body === undefined) return true;
    const parsed = SlackAgyConfigInputSchema.safeParse(body);
    if (!parsed.success) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: `AGY 模型配置参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      });
      return true;
    }
    const updated = await deps.updateAgyConfig(parsed.data);
    deps.notifyDesktopBridgeEvent({ type: 'preferences_updated' });
    sendJson(res, 200, {
      ok: true,
      model: updated.model,
      effort: updated.effort,
    });
    return true;
  }

  return false;
}
