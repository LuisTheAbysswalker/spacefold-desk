import { dialog, shell } from 'electron';
import { execFile } from 'node:child_process';
import { readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, isAbsolute, resolve } from 'node:path';
import { promisify } from 'node:util';
import { IPC_CHANNELS } from '../../shared/ipc-channels';
import {
  MaintenanceBatchPatchItemsInputSchema,
  MaintenanceCarryoverInputSchema,
  MaintenanceCreateItemInputSchema,
  MaintenanceCreateProjectInputSchema,
  MaintenanceExportJsonInputSchema,
  MaintenanceHandoffAcpInputSchema,
  MaintenanceIdSchema,
  MaintenanceImportJsonFileInputSchema,
  MaintenanceImportJsonInputSchema,
  MaintenanceListSyncRunsInputSchema,
  MaintenanceOpenRepoFileInputSchema,
  MaintenancePatchItemInputSchema,
  MaintenanceReorderTodayInputSchema,
  MaintenanceSetLinearKeyInputSchema,
  MaintenanceSetOpenApiEnabledInputSchema,
  MaintenanceSnapshotInputSchema,
  MaintenanceStandupInputSchema,
  MaintenanceSyncAntigravityMcpInputSchema,
  MaintenanceTriggerSyncInputSchema,
  MaintenanceUpdateProjectInputSchema,
  type ActionResult,
  type MaintenanceBatchPatchResult,
  type MaintenanceCarryoverResult,
  type MaintenanceExportJsonResult,
  type MaintenanceHandoffAcpResult,
  type MaintenanceImportResult,
  type MaintenanceItemResult,
  type MaintenanceLinearAuthResult,
  type MaintenanceLinearKeyStatusResult,
  type MaintenanceLinearTeamsResult,
  type MaintenanceOpenApiStatusResult,
  type MaintenancePickRepoResult,
  type MaintenanceProjectResult,
  type MaintenanceSnapshotResult,
  type MaintenanceStandupResult,
  type MaintenanceSyncProgressResult,
  type MaintenanceSyncRunsResult,
  type MaintenanceTrackerType,
  type MaintenanceTriggerSyncResult,
  type ProjectSummary,
} from '../../shared/types';
import type { MainServiceContainer } from '../bootstrap';
import { buildEnrichedEnv } from '../services/env-utils';
import { isPathInsideRoot } from '../services/safe-file-preview';
import { handleTrustedIpc } from './origin-guard';

const execFileAsync = promisify(execFile);

const GIT_DETECT_TIMEOUT_MS = 5_000;
const MAX_IMPORT_JSON_FILE_BYTES = 5 * 1024 * 1024;
const DELETE_SYNC_DRAIN_TIMEOUT_MS = 2_000;
const POTENTIALLY_EXECUTABLE_EXTENSIONS = new Set([
  '.command',
  '.tool',
  '.scpt',
  '.workflow',
  '.terminal',
  '.dmg',
  '.pkg',
  '.sh',
]);

export function isPotentiallyExecutableRepoFile(filePath: string, mode: number): boolean {
  if ((mode & 0o111) !== 0) {
    return true;
  }
  return POTENTIALLY_EXECUTABLE_EXTENSIONS.has(extname(filePath).toLowerCase());
}

async function waitBounded(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, Math.max(0, timeoutMs));
    timer.unref();
  });
  try {
    await Promise.race([promise.catch(() => undefined), deadline]);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
    }
  }
}

function stripLineFragment(rawFilePath: string): string {
  let cleaned = rawFilePath.trim();
  const hashIdx = cleaned.indexOf('#');
  if (hashIdx !== -1) {
    cleaned = cleaned.slice(0, hashIdx);
  }
  cleaned = cleaned.replace(/:\d+(?::\d+)?$/, '');
  return cleaned.trim();
}

/**
 * Resolves and validates a target file strictly inside `repoPath` using `realpath` containment
 * and `stat.isFile()` so symlink escapes and `..` directory traversals fail closed.
 */
export async function resolveRepoFileForOpen(
  repoPath: string,
  rawFilePath: string,
): Promise<
  | {
      readonly ok: true;
      readonly targetReal: string;
      readonly isPotentiallyExecutable: boolean;
    }
  | { readonly ok: false; readonly message: string }
> {
  if (/[\0\r\n]/.test(rawFilePath)) {
    return { ok: false, message: '文件路径包含非法控制字符' };
  }
  const cleaned = stripLineFragment(rawFilePath);
  if (cleaned.length === 0) {
    return { ok: false, message: '文件路径不能为空' };
  }

  let repoReal: string;
  try {
    repoReal = await realpath(repoPath);
  } catch {
    return { ok: false, message: '仓库根目录不存在或无法访问' };
  }

  const repoResolved = resolve(repoPath);
  const candidate = isAbsolute(cleaned) ? resolve(cleaned) : resolve(repoReal, cleaned);
  if (!isPathInsideRoot(candidate, repoReal) && !isPathInsideRoot(candidate, repoResolved)) {
    return { ok: false, message: '文件路径超出当前项目仓库范围' };
  }

  let targetReal: string;
  try {
    targetReal = await realpath(candidate);
  } catch {
    return { ok: false, message: '文件不存在或无法访问' };
  }

  if (!isPathInsideRoot(targetReal, repoReal)) {
    return { ok: false, message: '拒绝打开指向仓库外部的符号链接文件' };
  }

  let info;
  try {
    info = await stat(targetReal);
  } catch {
    return { ok: false, message: '无法读取目标文件信息' };
  }
  if (!info.isFile()) {
    return { ok: false, message: '目标不是常规文件' };
  }

  return {
    ok: true,
    targetReal,
    isPotentiallyExecutable: isPotentiallyExecutableRepoFile(targetReal, info.mode),
  };
}

async function runGitDetect(repoPath: string, args: readonly string[]): Promise<string | null> {
  try {
    const res = await execFileAsync('git', ['-C', repoPath, ...args], {
      env: buildEnrichedEnv(homedir(), {
        stripSecrets: true,
        preserveKeys: [],
        extra: { GIT_TERMINAL_PROMPT: '0' },
      }),
      timeout: GIT_DETECT_TIMEOUT_MS,
      maxBuffer: 256 * 1024,
      encoding: 'utf8',
    });
    const out = (res.stdout ?? '').trim();
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

export async function detectGitRepoMetadata(repoPath: string): Promise<{
  readonly repoPath: string;
  readonly name: string;
  readonly defaultBranch: string;
  readonly remoteUrl: string | null;
  readonly suggestedTrackerType: MaintenanceTrackerType;
  readonly isGitRepo: boolean;
}> {
  const inside = await runGitDetect(repoPath, ['rev-parse', '--is-inside-work-tree']);
  const isGitRepo = inside === 'true';
  const name = basename(repoPath) || 'repository';

  if (!isGitRepo) {
    return {
      repoPath,
      name,
      defaultBranch: 'main',
      remoteUrl: null,
      suggestedTrackerType: 'none',
      isGitRepo: false,
    };
  }

  const remoteUrl = await runGitDetect(repoPath, ['remote', 'get-url', 'origin']);
  const originHead = await runGitDetect(repoPath, [
    'symbolic-ref',
    '--short',
    'refs/remotes/origin/HEAD',
  ]);
  let defaultBranch = originHead?.replace(/^origin\//, '') ?? '';
  if (defaultBranch.length === 0) {
    const currentHead = await runGitDetect(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
    if (currentHead && currentHead !== 'HEAD') {
      defaultBranch = currentHead;
    }
  }
  if (defaultBranch.length === 0) {
    defaultBranch = 'main';
  }

  const suggestedTrackerType: MaintenanceTrackerType =
    remoteUrl && /github\.com/i.test(remoteUrl) ? 'github' : 'none';

  return {
    repoPath,
    name,
    defaultBranch,
    remoteUrl,
    suggestedTrackerType,
    isGitRepo: true,
  };
}

export function registerMaintenanceIpc(container: MainServiceContainer): void {
  const getStore = () => container.maintenanceStore;
  const getSync = () => container.maintenanceSyncService;
  const getSecrets = () => container.maintenanceSecretStore;
  const getLinearOAuth = () => container.maintenanceLinearOAuth;
  const getOpenApi = () => container.maintenanceOpenApiServer;

  handleTrustedIpc(
    IPC_CHANNELS.MAINTENANCE_GET_SNAPSHOT,
    async (_ev, rawInput?: unknown): Promise<MaintenanceSnapshotResult> => {
      const store = getStore();
      if (!store) {
        return { ok: false, message: '维护看板存储服务尚未初始化' };
      }
      const parsed = MaintenanceSnapshotInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: parsed.error.issues[0]?.message ?? '快照查询参数无效',
        };
      }
      const linearAuthStatus = getLinearOAuth()
        ? await getLinearOAuth()!.getAuthStatus()
        : undefined;
      const hasLinearApiKey =
        linearAuthStatus?.connected ?? (await getSecrets()?.hasLinearApiKey()) ?? false;
      const snapshot = store.getBoardSnapshot({
        projectId: parsed.data?.projectId ?? null,
        todayDate: parsed.data?.todayDate,
        syncActiveProjectIds: getSync()?.getActiveSyncProjectIds() ?? [],
        hasLinearApiKey,
      });
      return {
        ok: true,
        ...snapshot,
        ...(linearAuthStatus ? { linearAuthStatus } : {}),
      };
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MAINTENANCE_LIST_PROJECTS,
    async (): Promise<ProjectSummary[]> => {
      const store = getStore();
      return store ? store.listProjects() : [];
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MAINTENANCE_CREATE_PROJECT,
    async (_ev, rawInput: unknown): Promise<MaintenanceProjectResult> => {
      const store = getStore();
      if (!store) {
        return { ok: false, message: '维护看板存储服务尚未初始化' };
      }
      const parsed = MaintenanceCreateProjectInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: parsed.error.issues[0]?.message ?? '创建项目参数无效',
        };
      }

      const dirInfo = await stat(parsed.data.repoPath).catch(() => null);
      if (!dirInfo || !dirInfo.isDirectory()) {
        return { ok: false, message: '指定的本地仓库路径不存在或不是目录' };
      }
      const canonicalRepoPath = await realpath(parsed.data.repoPath).catch(() => null);
      if (!canonicalRepoPath) {
        return { ok: false, message: '指定的本地仓库路径不存在或无法访问' };
      }

      try {
        const project = store.createProject({ ...parsed.data, repoPath: canonicalRepoPath });
        container.emitMaintenanceEvent({
          kind: 'projects_changed',
          projectId: project.id,
          updatedAt: Date.now(),
        });
        return { ok: true, project };
      } catch (err: unknown) {
        const rawMsg = err instanceof Error ? err.message : String(err);
        if (/UNIQUE constraint failed: maintenance_projects\.repo_path/i.test(rawMsg)) {
          return { ok: false, message: '该仓库路径已添加到维护看板，无需重复创建' };
        }
        return { ok: false, message: `创建项目失败：${rawMsg}` };
      }
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MAINTENANCE_UPDATE_PROJECT,
    async (_ev, rawInput: unknown): Promise<MaintenanceProjectResult> => {
      const store = getStore();
      if (!store) {
        return { ok: false, message: '维护看板存储服务尚未初始化' };
      }
      const parsed = MaintenanceUpdateProjectInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: parsed.error.issues[0]?.message ?? '更新项目参数无效',
        };
      }
      let canonicalRepoPath: string | undefined;
      if (parsed.data.repoPath !== undefined) {
        const dirInfo = await stat(parsed.data.repoPath).catch(() => null);
        if (!dirInfo || !dirInfo.isDirectory()) {
          return { ok: false, message: '指定的本地仓库路径不存在或不是目录' };
        }
        const resolved = await realpath(parsed.data.repoPath).catch(() => null);
        if (!resolved) {
          return { ok: false, message: '指定的本地仓库路径不存在或无法访问' };
        }
        canonicalRepoPath = resolved;
      }

      try {
        const project = store.updateProject(
          canonicalRepoPath !== undefined
            ? { ...parsed.data, repoPath: canonicalRepoPath }
            : parsed.data,
        );
        if (!project) {
          return { ok: false, message: '项目不存在' };
        }
        container.emitMaintenanceEvent({
          kind: 'projects_changed',
          projectId: project.id,
          updatedAt: Date.now(),
        });
        return { ok: true, project };
      } catch (err: unknown) {
        const rawMsg = err instanceof Error ? err.message : String(err);
        if (/UNIQUE constraint failed: maintenance_projects\.repo_path/i.test(rawMsg)) {
          return { ok: false, message: '该仓库路径已被其他项目占用' };
        }
        return { ok: false, message: `更新项目失败：${rawMsg}` };
      }
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MAINTENANCE_DELETE_PROJECT,
    async (_ev, rawProjectId: unknown): Promise<ActionResult> => {
      const store = getStore();
      if (!store) {
        return { ok: false, message: '维护看板存储服务尚未初始化' };
      }
      const parsed = MaintenanceIdSchema.safeParse(rawProjectId);
      if (!parsed.success) {
        return { ok: false, message: '项目 ID 无效' };
      }
      const sync = getSync();
      if (sync) {
        sync.cancelSync(parsed.data);
        await waitBounded(sync.waitForSync(parsed.data), DELETE_SYNC_DRAIN_TIMEOUT_MS);
      }
      const deleted = store.deleteProject(parsed.data);
      if (!deleted) {
        return { ok: false, message: '项目不存在或已被删除' };
      }
      container.emitMaintenanceEvent({
        kind: 'projects_changed',
        projectId: null,
        updatedAt: Date.now(),
      });
      return { ok: true };
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MAINTENANCE_PICK_REPO_DIR,
    async (): Promise<MaintenancePickRepoResult> => {
      const dialogOptions: Electron.OpenDialogOptions = {
        title: '选择本地 Git 仓库目录',
        buttonLabel: '选择仓库',
        properties: ['openDirectory'],
      };
      const mainWindow = container.windowTray.getMainWindow();
      const picked = mainWindow
        ? await dialog.showOpenDialog(mainWindow, dialogOptions)
        : await dialog.showOpenDialog(dialogOptions);
      if (picked.canceled || picked.filePaths.length === 0) {
        return { canceled: true };
      }
      const chosenPath = picked.filePaths[0]?.trim() ?? '';
      if (chosenPath.length === 0) {
        return { canceled: true };
      }
      const metadata = await detectGitRepoMetadata(chosenPath);
      return {
        canceled: false,
        ...metadata,
      };
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MAINTENANCE_IMPORT_JSON_FILE,
    async (_ev, rawInput: unknown): Promise<MaintenanceImportResult> => {
      const store = getStore();
      if (!store) {
        return { ok: false, message: '维护看板存储服务尚未初始化' };
      }
      const parsed = MaintenanceImportJsonFileInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return { ok: false, message: '项目 ID 或导入参数无效' };
      }
      const dialogOptions: Electron.OpenDialogOptions = {
        title: '导入维护任务清单 JSON',
        buttonLabel: '导入清单',
        properties: ['openFile'],
        filters: [{ name: 'JSON 清单', extensions: ['json'] }],
      };
      const mainWindow = container.windowTray.getMainWindow();
      const picked = mainWindow
        ? await dialog.showOpenDialog(mainWindow, dialogOptions)
        : await dialog.showOpenDialog(dialogOptions);
      if (picked.canceled || picked.filePaths.length === 0) {
        return { ok: false, canceled: true, message: '已取消导入' };
      }
      const filePath = picked.filePaths[0]?.trim() ?? '';
      if (filePath.length === 0) {
        return { ok: false, canceled: true, message: '已取消导入' };
      }
      const info = await stat(filePath).catch(() => null);
      if (!info || !info.isFile()) {
        return { ok: false, message: '所选文件不可读取或非常规文件' };
      }
      if (info.size > MAX_IMPORT_JSON_FILE_BYTES) {
        return { ok: false, message: 'JSON 文件超过 5 MB 大小上限' };
      }
      let rawJson: string;
      try {
        rawJson = await readFile(filePath, 'utf8');
      } catch {
        return { ok: false, message: '读取 JSON 文件失败' };
      }
      const result = store.importJsonItems(parsed.data.projectId, rawJson, {
        dedupMode: 'dedupMode' in parsed.data ? parsed.data.dedupMode : undefined,
        addToToday: 'addToToday' in parsed.data ? parsed.data.addToToday : undefined,
        defaultSourceKind: ('sourceKind' in parsed.data ? parsed.data.sourceKind : undefined) ?? 'seed',
      });
      if (result.ok && result.added + result.updated > 0) {
        container.emitMaintenanceEvent({
          kind: 'items_changed',
          projectId: parsed.data.projectId,
          updatedAt: Date.now(),
        });
      }
      return result;
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MAINTENANCE_IMPORT_JSON_TEXT,
    async (_ev, rawInput: unknown): Promise<MaintenanceImportResult> => {
      const store = getStore();
      if (!store) {
        return { ok: false, message: '维护看板存储服务尚未初始化' };
      }
      const parsed = MaintenanceImportJsonInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: parsed.error.issues[0]?.message ?? '导入 JSON 参数无效',
        };
      }
      const result = store.importJsonItems(parsed.data.projectId, parsed.data.rawJson, {
        dedupMode: parsed.data.dedupMode,
        dryRun: parsed.data.dryRun,
        addToToday: parsed.data.addToToday,
        defaultSourceKind: parsed.data.sourceKind ?? 'seed',
      });
      if (result.ok && !result.dryRun && result.added + result.updated > 0) {
        container.emitMaintenanceEvent({
          kind: 'items_changed',
          projectId: parsed.data.projectId,
          updatedAt: Date.now(),
        });
      }
      return result;
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MAINTENANCE_EXPORT_JSON,
    async (_ev, rawInput: unknown): Promise<MaintenanceExportJsonResult> => {
      const store = getStore();
      if (!store) {
        return { ok: false, message: '维护看板存储服务尚未初始化' };
      }
      const parsed = MaintenanceExportJsonInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: parsed.error.issues[0]?.message ?? '导出 JSON 参数无效',
        };
      }
      return store.exportProjectItemsJson(parsed.data.projectId, parsed.data.includeClosed);
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MAINTENANCE_CREATE_ITEM,
    async (_ev, rawInput: unknown): Promise<MaintenanceItemResult> => {
      const store = getStore();
      if (!store) {
        return { ok: false, message: '维护看板存储服务尚未初始化' };
      }
      const parsed = MaintenanceCreateItemInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: parsed.error.issues[0]?.message ?? '创建任务参数无效',
        };
      }
      try {
        const item = store.createItem(parsed.data);
        container.emitMaintenanceEvent({
          kind: 'items_changed',
          projectId: item.projectId,
          updatedAt: Date.now(),
        });
        return { ok: true, item };
      } catch (err: unknown) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : '创建任务失败',
        };
      }
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MAINTENANCE_PATCH_ITEM,
    async (_ev, rawInput: unknown): Promise<MaintenanceItemResult> => {
      const store = getStore();
      if (!store) {
        return { ok: false, message: '维护看板存储服务尚未初始化' };
      }
      const parsed = MaintenancePatchItemInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: parsed.error.issues[0]?.message ?? '更新任务参数无效',
        };
      }
      const item = store.patchItem(parsed.data);
      if (!item) {
        return { ok: false, message: '任务不存在' };
      }
      container.emitMaintenanceEvent({
        kind: 'items_changed',
        projectId: item.projectId,
        updatedAt: Date.now(),
      });
      return { ok: true, item };
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MAINTENANCE_BATCH_PATCH_ITEMS,
    async (_ev, rawInput: unknown): Promise<MaintenanceBatchPatchResult> => {
      const store = getStore();
      if (!store) {
        return { ok: false, message: '维护看板存储服务尚未初始化' };
      }
      const parsed = MaintenanceBatchPatchItemsInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: parsed.error.issues[0]?.message ?? '批量更新任务参数无效',
        };
      }
      const result = store.batchPatchItems(parsed.data.itemIds, parsed.data.patch);
      if (result.updatedCount > 0) {
        const projectIds = Array.from(new Set(result.items.map((item) => item.projectId)));
        const nowMs = Date.now();
        for (const projectId of projectIds) {
          container.emitMaintenanceEvent({
            kind: 'items_changed',
            projectId,
            updatedAt: nowMs,
          });
        }
      }
      return { ok: true, updatedCount: result.updatedCount, items: result.items };
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MAINTENANCE_DELETE_ITEM,
    async (_ev, rawItemId: unknown): Promise<ActionResult> => {
      const store = getStore();
      if (!store) {
        return { ok: false, message: '维护看板存储服务尚未初始化' };
      }
      const parsed = MaintenanceIdSchema.safeParse(rawItemId);
      if (!parsed.success) {
        return { ok: false, message: '任务 ID 无效' };
      }
      const res = store.deleteItem(parsed.data);
      if (!res.deleted) {
        return { ok: false, message: '任务不存在或已被删除' };
      }
      container.emitMaintenanceEvent({
        kind: 'items_changed',
        projectId: res.projectId,
        updatedAt: Date.now(),
      });
      return { ok: true };
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MAINTENANCE_REORDER_TODAY,
    async (_ev, rawInput: unknown): Promise<ActionResult> => {
      const store = getStore();
      if (!store) {
        return { ok: false, message: '维护看板存储服务尚未初始化' };
      }
      const parsed = MaintenanceReorderTodayInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: parsed.error.issues[0]?.message ?? '今日排序参数无效',
        };
      }
      store.reorderTodayItems(parsed.data);
      container.emitMaintenanceEvent({
        kind: 'items_changed',
        projectId: parsed.data.projectId ?? null,
        updatedAt: Date.now(),
      });
      return { ok: true };
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MAINTENANCE_CARRYOVER_ITEMS,
    async (_ev, rawInput: unknown): Promise<MaintenanceCarryoverResult> => {
      const store = getStore();
      if (!store) {
        return { ok: false, message: '维护看板存储服务尚未初始化' };
      }
      const parsed = MaintenanceCarryoverInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: parsed.error.issues[0]?.message ?? '昨日顺延参数无效',
        };
      }
      const affectedCount = store.applyCarryover(parsed.data);
      if (affectedCount > 0) {
        container.emitMaintenanceEvent({
          kind: 'items_changed',
          projectId: parsed.data.projectId ?? null,
          updatedAt: Date.now(),
        });
      }
      return { ok: true, affectedCount };
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MAINTENANCE_GET_STANDUP_TEXT,
    async (_ev, rawInput?: unknown): Promise<MaintenanceStandupResult> => {
      const store = getStore();
      if (!store) {
        return { ok: false, message: '维护看板存储服务尚未初始化' };
      }
      const parsed = MaintenanceStandupInputSchema.safeParse(rawInput ?? {});
      if (!parsed.success) {
        return {
          ok: false,
          message: parsed.error.issues[0]?.message ?? '早会文本参数无效',
        };
      }
      const result = store.formatStandupText(parsed.data);
      return { ok: true, ...result };
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MAINTENANCE_TRIGGER_SYNC,
    async (_ev, rawInput: unknown): Promise<MaintenanceTriggerSyncResult> => {
      const sync = getSync();
      if (!sync) {
        return { ok: false, message: '维护看板同步服务尚未初始化' };
      }
      const parsed = MaintenanceTriggerSyncInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: parsed.error.issues[0]?.message ?? '同步参数无效',
        };
      }
      return sync.triggerSync(parsed.data.projectId, parsed.data.mode, {
        focusOverride: parsed.data.focusOverride,
        auditLens: parsed.data.auditLens,
        continueFromRunId: parsed.data.continueFromRunId,
      });
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MAINTENANCE_CANCEL_SYNC,
    async (_ev, rawProjectId: unknown): Promise<ActionResult> => {
      const sync = getSync();
      if (!sync) {
        return { ok: false, message: '维护看板同步服务尚未初始化' };
      }
      const parsed = MaintenanceIdSchema.safeParse(rawProjectId);
      if (!parsed.success) {
        return { ok: false, message: '项目 ID 无效' };
      }
      const canceled = sync.cancelSync(parsed.data);
      if (!canceled) {
        return { ok: false, message: '该项目当前没有进行中的同步任务' };
      }
      return { ok: true };
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MAINTENANCE_LIST_SYNC_RUNS,
    async (_ev, rawInput: unknown): Promise<MaintenanceSyncRunsResult> => {
      const store = getStore();
      if (!store) {
        return { ok: false, message: '维护看板存储服务尚未初始化' };
      }
      const parsed = MaintenanceListSyncRunsInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: parsed.error.issues[0]?.message ?? '查询同步日志参数无效',
        };
      }
      return {
        ok: true,
        runs: store.listSyncRuns(parsed.data.projectId, parsed.data.limit),
      };
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MAINTENANCE_GET_SYNC_PROGRESS,
    async (_ev, rawProjectId: unknown): Promise<MaintenanceSyncProgressResult> => {
      const sync = getSync();
      if (!sync) {
        return { ok: false, message: '维护看板同步服务尚未初始化' };
      }
      const parsed = MaintenanceIdSchema.safeParse(rawProjectId);
      if (!parsed.success) {
        return { ok: false, message: '项目 ID 无效' };
      }
      return {
        ok: true,
        progress: sync.getSyncProgress(parsed.data),
      };
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MAINTENANCE_GET_OPEN_API_STATUS,
    async (): Promise<MaintenanceOpenApiStatusResult> => {
      const openApi = getOpenApi();
      if (!openApi) {
        return { ok: false, message: '本地开放接口服务尚未初始化' };
      }
      return { ok: true, status: openApi.getStatus() };
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MAINTENANCE_SET_OPEN_API_ENABLED,
    async (_ev, rawInput: unknown): Promise<MaintenanceOpenApiStatusResult> => {
      const openApi = getOpenApi();
      if (!openApi) {
        return { ok: false, message: '本地开放接口服务尚未初始化' };
      }
      const parsed = MaintenanceSetOpenApiEnabledInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return { ok: false, message: '开关参数无效' };
      }
      try {
        const status = await openApi.setEnabled(parsed.data.enabled);
        return { ok: true, status };
      } catch (err: unknown) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : '切换本地开放接口状态失败',
        };
      }
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MAINTENANCE_ROTATE_OPEN_API_TOKEN,
    async (): Promise<MaintenanceOpenApiStatusResult> => {
      const openApi = getOpenApi();
      if (!openApi) {
        return { ok: false, message: '本地开放接口服务尚未初始化' };
      }
      try {
        const status = await openApi.rotateToken();
        return { ok: true, status };
      } catch (err: unknown) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : '重置开放接口 Token 失败',
        };
      }
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MAINTENANCE_SYNC_ANTIGRAVITY_MCP,
    async (_ev, rawInput: unknown): Promise<MaintenanceOpenApiStatusResult> => {
      const openApi = getOpenApi();
      if (!openApi) {
        return { ok: false, message: '本地开放接口服务尚未初始化' };
      }
      const parsed = MaintenanceSyncAntigravityMcpInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return { ok: false, message: 'Antigravity MCP 同步操作参数无效' };
      }
      try {
        const status = await openApi.syncAntigravityMcp(parsed.data.action);
        return { ok: true, status };
      } catch (err: unknown) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : '写入 Antigravity MCP 配置失败',
        };
      }
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MAINTENANCE_GET_LINEAR_KEY_STATUS,
    async (): Promise<MaintenanceLinearKeyStatusResult> => {
      const oauth = getLinearOAuth();
      if (oauth) {
        const status = await oauth.getAuthStatus();
        return { ok: true, hasLinearApiKey: status.connected, status };
      }
      const secrets = getSecrets();
      if (!secrets) {
        return { ok: false, message: '密钥存储服务尚未初始化' };
      }
      const hasLinearApiKey = await secrets.hasLinearApiKey();
      return { ok: true, hasLinearApiKey };
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MAINTENANCE_SET_LINEAR_KEY,
    async (_ev, rawInput: unknown): Promise<MaintenanceLinearKeyStatusResult> => {
      const secrets = getSecrets();
      if (!secrets) {
        return { ok: false, message: '密钥存储服务尚未初始化' };
      }
      const parsed = MaintenanceSetLinearKeyInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: parsed.error.issues[0]?.message ?? 'Linear API Key 参数无效',
        };
      }
      try {
        const oauth = getLinearOAuth();
        if (parsed.data.apiKey === null) {
          if (oauth) {
            const status = await oauth.disconnect();
            container.emitMaintenanceEvent({
              kind: 'projects_changed',
              projectId: null,
              updatedAt: Date.now(),
            });
            return { ok: true, hasLinearApiKey: status.connected, status };
          }
          const hasLinearApiKey = await secrets.setLinearApiKey(null);
          container.emitMaintenanceEvent({
            kind: 'projects_changed',
            projectId: null,
            updatedAt: Date.now(),
          });
          return { ok: true, hasLinearApiKey };
        }
        // Persist the new API key first so a storage failure never destroys an existing OAuth session
        const hasLinearApiKey = await secrets.setLinearApiKey(parsed.data.apiKey);
        if (oauth) {
          await oauth.clearOAuthTokenOnly();
        }
        const status = oauth ? await oauth.getAuthStatus() : undefined;
        container.emitMaintenanceEvent({
          kind: 'projects_changed',
          projectId: null,
          updatedAt: Date.now(),
        });
        return { ok: true, hasLinearApiKey: status?.connected ?? hasLinearApiKey, status };
      } catch (err: unknown) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : '保存 Linear API Key 失败',
        };
      }
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MAINTENANCE_LINEAR_AUTH_STATUS,
    async (): Promise<MaintenanceLinearAuthResult> => {
      const oauth = getLinearOAuth();
      if (!oauth) {
        return { ok: false, message: 'Linear 授权服务尚未初始化' };
      }
      const status = await oauth.getAuthStatus();
      return { ok: true, status };
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MAINTENANCE_LINEAR_OAUTH_START,
    async (): Promise<MaintenanceLinearAuthResult> => {
      const oauth = getLinearOAuth();
      if (!oauth) {
        return { ok: false, message: 'Linear 授权服务尚未初始化' };
      }
      const result = await oauth.startOAuthLogin();
      if (result.ok) {
        container.emitMaintenanceEvent({
          kind: 'projects_changed',
          projectId: null,
          updatedAt: Date.now(),
        });
      }
      return result;
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MAINTENANCE_LINEAR_OAUTH_CANCEL,
    async (): Promise<ActionResult> => {
      const oauth = getLinearOAuth();
      if (!oauth) {
        return { ok: false, message: 'Linear 授权服务尚未初始化' };
      }
      oauth.cancelPendingOAuth();
      return { ok: true };
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MAINTENANCE_LINEAR_DISCONNECT,
    async (): Promise<MaintenanceLinearAuthResult> => {
      const oauth = getLinearOAuth();
      if (!oauth) {
        return { ok: false, message: 'Linear 授权服务尚未初始化' };
      }
      try {
        const status = await oauth.disconnect();
        container.emitMaintenanceEvent({
          kind: 'projects_changed',
          projectId: null,
          updatedAt: Date.now(),
        });
        return { ok: true, status };
      } catch (err: unknown) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : '断开 Linear 授权失败',
        };
      }
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MAINTENANCE_LINEAR_LIST_TEAMS,
    async (): Promise<MaintenanceLinearTeamsResult> => {
      const oauth = getLinearOAuth();
      if (!oauth) {
        return { ok: false, message: 'Linear 授权服务尚未初始化' };
      }
      return oauth.listTeams();
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MAINTENANCE_OPEN_REPO_FILE,
    async (_ev, rawInput: unknown): Promise<ActionResult> => {
      const store = getStore();
      if (!store) {
        return { ok: false, message: '维护看板存储服务尚未初始化' };
      }
      const parsed = MaintenanceOpenRepoFileInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: parsed.error.issues[0]?.message ?? '打开文件参数无效',
        };
      }
      const project = store.getProjectById(parsed.data.projectId);
      if (!project) {
        return { ok: false, message: '项目不存在' };
      }
      const resolved = await resolveRepoFileForOpen(project.repoPath, parsed.data.filePath);
      if (!resolved.ok) {
        return resolved;
      }
      if (parsed.data.reveal || resolved.isPotentiallyExecutable) {
        shell.showItemInFolder(resolved.targetReal);
        return { ok: true };
      }
      const openErr = await shell.openPath(resolved.targetReal);
      if (openErr && openErr.trim().length > 0) {
        shell.showItemInFolder(resolved.targetReal);
      }
      return { ok: true };
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.MAINTENANCE_HANDOFF_ACP,
    async (_ev, rawInput: unknown): Promise<MaintenanceHandoffAcpResult> => {
      const store = getStore();
      const acp = container.agyAcpBridge;
      if (!store || !acp) {
        return { ok: false, message: 'AGY ACP 桥接服务尚未就绪' };
      }
      const parsed = MaintenanceHandoffAcpInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: parsed.error.issues[0]?.message ?? '派发 ACP 任务参数无效',
        };
      }
      const project = store.getProjectById(parsed.data.projectId);
      if (!project) {
        return { ok: false, message: '项目不存在' };
      }

      const created = await acp.createSession({
        cwd: project.repoPath,
        modelId: parsed.data.modelId,
        modeId: parsed.data.modeId,
      });
      if (!created.ok) {
        return { ok: false, message: created.message };
      }

      const promptRes = await acp.sendPrompt(created.session.sessionId, {
        text: parsed.data.prompt,
        images: [],
      });
      if (!promptRes.ok) {
        return {
          ok: false,
          message: promptRes.message || 'AGY ACP 会话已创建但发送任务提示词失败',
        };
      }
      return {
        ok: true,
        sessionId: created.session.sessionId,
        promptSent: true,
      };
    },
  );
}
