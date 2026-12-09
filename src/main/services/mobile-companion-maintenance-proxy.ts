import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import {
  MaintenanceCreateItemInputSchema,
  MaintenanceIdSchema,
  MaintenanceIsoDateSchema,
  MaintenancePatchItemBodySchema,
  MaintenanceStandupInputSchema,
  MaintenanceTriggerSyncInputSchema,
  type MaintenanceBoardSnapshot,
  type MaintenanceCreateItemInput,
  type MaintenanceItem,
  type MaintenanceMobileSnapshot,
  type MaintenancePatchItemInput,
  type MaintenancePushEvent,
  type MaintenanceReorderTodayInput,
  type MaintenanceStandupFormat,
  type MaintenanceStandupInput,
  type MaintenanceSyncMode,
  type MaintenanceTriggerSyncResult,
} from '../../shared/maintenance-types';

const MobileMaintenanceReorderBodySchema = z
  .object({
    projectId: MaintenanceIdSchema.nullable().optional(),
    todayDate: MaintenanceIsoDateSchema.optional(),
    orderedIds: z.array(MaintenanceIdSchema).min(1).max(200).optional(),
    orderedItemIds: z.array(MaintenanceIdSchema).min(1).max(200).optional(),
  })
  .refine(
    (data) =>
      (data.orderedIds !== undefined && data.orderedIds.length > 0) ||
      (data.orderedItemIds !== undefined && data.orderedItemIds.length > 0),
    'orderedIds 不能为空',
  );

export interface MobileCompanionMaintenanceServiceLike {
  getSnapshot(projectId?: string | null): MaintenanceBoardSnapshot | Omit<MaintenanceMobileSnapshot, 'ok'>;
  getMobileSnapshot?(projectId?: string | null): Omit<MaintenanceMobileSnapshot, 'ok'>;
  createItem(input: MaintenanceCreateItemInput): MaintenanceItem;
  patchItem(input: MaintenancePatchItemInput): MaintenanceItem | null;
  reorderTodayItems?(input: MaintenanceReorderTodayInput): number;
  formatStandupText(input: MaintenanceStandupInput): {
    readonly format: MaintenanceStandupFormat;
    readonly text: string;
    readonly itemCount: number;
  };
  triggerSync(projectId: string, mode: MaintenanceSyncMode): MaintenanceTriggerSyncResult;
  onMutation?: (event: MaintenancePushEvent) => void;
}

export interface MobileCompanionMaintenanceProxyDeps {
  readonly getService: () => MobileCompanionMaintenanceServiceLike | null;
  readonly sendJson: (res: ServerResponse, statusCode: number, body: unknown) => void;
  readonly decodeRouteSegment: (raw: string) => string | null;
  readonly readJsonBodyOrRespond: (
    req: IncomingMessage,
    res: ServerResponse,
    allowEmpty: boolean,
    maxBytes?: number,
  ) => Promise<unknown>;
  readonly now?: () => number;
}

/**
 * Formats maintenance push events for multiplexing onto `/api/v1/bridge/events` SSE clients.
 * Uses exact SSE wire contract: `event: maintenance`.
 */
export function formatMaintenanceSseEventPayload(event: MaintenancePushEvent): string {
  return `event: maintenance\ndata: ${JSON.stringify(event)}\n\n`;
}

/**
 * Allowlisted `/api/v1/maintenance/*` router for MobileCompanionServer.
 * Exact wire contract shared with Flutter `remotedesk` companion client.
 */
export async function handleMobileCompanionMaintenanceRequest(
  deps: MobileCompanionMaintenanceProxyDeps,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  pathname: string,
  parsedUrl: URL,
): Promise<boolean> {
  const { sendJson } = deps;
  const nowMs = deps.now ?? (() => Date.now());

  const requireServiceOr503 = (): MobileCompanionMaintenanceServiceLike | null => {
    const svc = deps.getService();
    if (!svc) {
      req.resume();
      sendJson(res, 503, {
        ok: false,
        error: 'maintenance_unavailable',
        message: '维护看板服务尚未初始化',
      });
      return null;
    }
    return svc;
  };

  // GET /api/v1/maintenance/snapshot?projectId=<optional>
  if (pathname === '/api/v1/maintenance/snapshot' && method === 'GET') {
    const svc = requireServiceOr503();
    if (!svc) return true;
    const rawProjectId = parsedUrl.searchParams.get('projectId');
    let projectId: string | null = null;
    if (rawProjectId !== null && rawProjectId.trim().length > 0) {
      const checked = MaintenanceIdSchema.safeParse(rawProjectId);
      if (!checked.success) {
        sendJson(res, 400, {
          ok: false,
          error: 'invalid_project_id',
          message: 'projectId 参数无效',
        });
        return true;
      }
      projectId = checked.data;
    }

    try {
      const snap = svc.getMobileSnapshot
        ? svc.getMobileSnapshot(projectId)
        : svc.getSnapshot(projectId);
      sendJson(res, 200, {
        ok: true,
        todayDate: snap.todayDate,
        projects: snap.projects,
        selectedProjectId: snap.selectedProjectId,
        todayItems: snap.todayItems,
        carryoverItems: snap.carryoverItems,
        backlogPreview: snap.backlogPreview,
        syncActiveProjectIds: snap.syncActiveProjectIds,
      });
    } catch (err: unknown) {
      sendJson(res, 503, {
        ok: false,
        error: 'maintenance_unavailable',
        message: err instanceof Error ? err.message : '维护看板服务暂时不可用',
      });
    }
    return true;
  }

  // POST /api/v1/maintenance/items
  if (pathname === '/api/v1/maintenance/items' && method === 'POST') {
    const svc = requireServiceOr503();
    if (!svc) return true;
    const body = await deps.readJsonBodyOrRespond(req, res, false);
    if (body === undefined) return true;
    const parsed = MaintenanceCreateItemInputSchema.safeParse(body);
    if (!parsed.success) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: `创建任务参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      });
      return true;
    }

    try {
      const item = svc.createItem(parsed.data);
      svc.onMutation?.({
        kind: 'items_changed',
        projectId: item.projectId,
        updatedAt: nowMs(),
      });
      sendJson(res, 200, { ok: true, item });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : '创建任务失败';
      const status = msg.includes('不存在') ? 404 : 400;
      sendJson(res, status, {
        ok: false,
        error: status === 404 ? 'project_not_found' : 'create_failed',
        message: msg,
      });
    }
    return true;
  }

  // PATCH /api/v1/maintenance/items/:id
  const itemMatch = /^\/api\/v1\/maintenance\/items\/([^/]+)$/.exec(pathname);
  if (itemMatch && method === 'PATCH') {
    const svc = requireServiceOr503();
    if (!svc) return true;
    const rawId = deps.decodeRouteSegment(itemMatch[1] ?? '');
    const idParsed = rawId ? MaintenanceIdSchema.safeParse(rawId) : null;
    if (!idParsed || !idParsed.success) {
      req.resume();
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_item_id',
        message: '任务 ID 无效',
      });
      return true;
    }
    const body = await deps.readJsonBodyOrRespond(req, res, false);
    if (body === undefined) return true;
    const parsed = MaintenancePatchItemBodySchema.safeParse(body);
    if (!parsed.success) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: `更新任务参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      });
      return true;
    }
    try {
      const updated = svc.patchItem({ id: idParsed.data, ...parsed.data });
      if (!updated) {
        sendJson(res, 404, {
          ok: false,
          error: 'item_not_found',
          message: '任务不存在',
        });
        return true;
      }
      svc.onMutation?.({
        kind: 'items_changed',
        projectId: updated.projectId,
        updatedAt: nowMs(),
      });
      sendJson(res, 200, { ok: true, item: updated });
    } catch (err: unknown) {
      sendJson(res, 500, {
        ok: false,
        error: 'patch_failed',
        message: err instanceof Error ? err.message : '更新任务失败',
      });
    }
    return true;
  }

  // POST /api/v1/maintenance/reorder
  if (pathname === '/api/v1/maintenance/reorder' && method === 'POST') {
    const svc = requireServiceOr503();
    if (!svc) return true;
    if (!svc.reorderTodayItems) {
      req.resume();
      sendJson(res, 501, {
        ok: false,
        error: 'reorder_unsupported',
        message: '当前维护看板服务不支持重排接口',
      });
      return true;
    }
    const body = await deps.readJsonBodyOrRespond(req, res, false);
    if (body === undefined) return true;
    const parsed = MobileMaintenanceReorderBodySchema.safeParse(body);
    if (!parsed.success) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: `重排今日任务参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      });
      return true;
    }
    const orderedItemIds = parsed.data.orderedIds ?? parsed.data.orderedItemIds ?? [];
    try {
      const updatedCount = svc.reorderTodayItems({
        projectId: parsed.data.projectId ?? null,
        todayDate: parsed.data.todayDate,
        orderedItemIds,
      });
      svc.onMutation?.({
        kind: 'items_changed',
        projectId: parsed.data.projectId ?? null,
        updatedAt: nowMs(),
      });
      sendJson(res, 200, { ok: true, updatedCount });
    } catch (err: unknown) {
      sendJson(res, 500, {
        ok: false,
        error: 'reorder_failed',
        message: err instanceof Error ? err.message : '重排今日任务失败',
      });
    }
    return true;
  }

  // POST /api/v1/maintenance/standup-text
  if (pathname === '/api/v1/maintenance/standup-text' && method === 'POST') {
    const svc = requireServiceOr503();
    if (!svc) return true;
    const body = await deps.readJsonBodyOrRespond(req, res, true);
    if (body === undefined) return true;
    const parsed = MaintenanceStandupInputSchema.safeParse(body ?? {});
    if (!parsed.success) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: `生成早会文本参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      });
      return true;
    }
    const result = svc.formatStandupText(parsed.data);
    sendJson(res, 200, {
      ok: true,
      format: result.format,
      text: result.text,
      itemCount: result.itemCount,
    });
    return true;
  }

  // POST /api/v1/maintenance/sync
  if (pathname === '/api/v1/maintenance/sync' && method === 'POST') {
    const svc = requireServiceOr503();
    if (!svc) return true;
    const body = await deps.readJsonBodyOrRespond(req, res, false);
    if (body === undefined) return true;
    const parsed = MaintenanceTriggerSyncInputSchema.safeParse(body);
    if (!parsed.success) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: `触发同步参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
      });
      return true;
    }
    const result = svc.triggerSync(parsed.data.projectId, parsed.data.mode);
    if (!result.ok) {
      if (result.busy) {
        sendJson(res, 409, {
          ok: false,
          error: 'sync_busy',
          message: result.message,
        });
        return true;
      }
      const status = result.message.includes('不存在') ? 404 : 400;
      sendJson(res, status, {
        ok: false,
        error: status === 404 ? 'project_not_found' : 'sync_failed',
        message: result.message,
      });
      return true;
    }
    sendJson(res, 200, {
      ok: true,
      started: result.started,
      message: result.message,
    });
    return true;
  }

  return false;
}
