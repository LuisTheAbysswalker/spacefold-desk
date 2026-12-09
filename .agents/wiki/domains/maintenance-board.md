# 通用工程维护看板与今日安排（Maintenance Board & Today）域词条

> 本文档为 Spacefold Desk 通用多仓库维护看板与移动端「今日」安排的架构事实卡片（与 `SYSTEM_PATTERNS.md` 互补，原位更新、不记流水账）。
> **开源普适约束**：所有仓库、默认分支、审阅关注点、AI CLI、外部工单源与早会预设均由用户动态配置，源码/测试/文档零个人路径、个人名或私有仓库代号。

## 1. 跨端分层拓扑与职责边界

- **共享唯一契约（`src/shared/maintenance-types.ts`，并经 `src/shared/types.ts` 再导出）**：
  - 定义枚举与严格 Zod 校验：`MaintenanceTrackerType`（`none | github | linear`）、`MaintenanceAiRunner`（`agy | codex | claude | none`）、`MaintenanceSyncMode`（`incremental | verify_only | deep`）、`MaintenanceCategory`（7 类）、`MaintenancePriority`（`P0 | P1 | P2`）、`MaintenanceEffort`（`S | M | L`）、`MaintenanceItemStatus`（`backlog | today | in_progress | done | ignored`）、`MaintenanceSourceKind`（`seed | incremental_sync | deep_audit | manual | external_api`）、`MaintenanceImportDedupMode`（`semantic | fingerprint | off`）、`MaintenanceResolutionHint`（`suspected_fixed | null`）、`MaintenanceStandupFormat`（`compact | detailed | markdown`）、`MaintenanceOpenApiStatus`、`MaintenanceIdSchema`/`MaintenanceBranchSchema`/`MaintenanceSafePathSchema`/`MaintenanceCronTimeSchema`/`MaintenanceIsoDateSchema`、稀疏补丁 `MaintenancePatchItemBodySchema`、`MaintenanceBatchPatchItemsInputSchema`、`MaintenancePushEvent` 与 `SpacefoldDeskMaintenanceApi`。
- **主进程持久化、单飞同步与本机开放接口/MCP（`src/main/services/maintenance/` + `src/main/bootstrap.ts`）**：
  - **`MaintenanceStore`（`store.ts`）**：独立本地 WAL SQLite（`maintenance-board.sqlite`，Node 22 `node:sqlite`，与 `local-im-agent` 完全解耦），包含 `maintenance_projects`、`maintenance_items`、`maintenance_sync_runs`、`maintenance_settings` 4 张表。
    - `initSchema()` 启动时自动回收异常崩溃/退出残留的孤儿运行态（将 `last_sync_status = 'syncing'` 重置为 `'idle'`，将 `maintenance_sync_runs.status = 'running'` 收口为 `'canceled'` 并补 `finished_at`）。
    - `patchItem` / `batchPatchItems` 在单事务内强制同项目同日仅保留 1 条 `in_progress`（自动将其他活跃项降回 `today`）；`importJsonItems` 支持自动剥离 Markdown 代码块、单对象/`findings`/`issues` 封装及常见 AI 同义字段归一，实施「精确指纹 + 语义去重（复用 `isSemanticDuplicate`）」、Dry-Run 预览与可选直入今日，且严禁覆盖 `done`/`ignored`/`today`/`in_progress` 与用户已润色的 `standupLine`；支持脱敏 JSON 导出（不含本地 `repoPath`）；`resolveProjectBySelector` 支持按 `projectId`/`projectSlug`/`repoPath`（含子目录最长前缀匹配）灵活定位仓库；双端共用 3 套早会文本生成器（`compact` / `detailed` / `markdown`）。
  - **`MaintenanceOpenApiServer`（`open-api-server.ts`）+ 零依赖 Stdio MCP 桥（`scripts/maintenance-mcp-bridge.mjs`）**：
    - 默认监听纯本机回环 `127.0.0.1:19489`（冲突自动顺延），强制执行 `remoteAddress` 回环校验、拒绝代理/隧道转发头（`X-Forwarded-*`/`Forwarded`/`CF-Connecting-IP`/`Tailscale-*`）与浏览器跨域头（`Origin`/`Sec-Fetch-Site`）、严格 `Host` 白名单及 `timingSafeEqual` Bearer Token 鉴权（Token 经 `safeStorage` 加密存于 `0o600` `maintenance-open-api-token.enc`，运行期间原子写入 `0o600` 发现文件 `~/.config/spacefold-desk/maintenance-api.json` 并在停用/退出时清理）。
    - 暴露 REST 开放接口（`/api/v1/open/maintenance/{health,schema,projects,items,items/:id,ingest,standup,sync}`）与原生 Streamable HTTP MCP 端点（`POST /mcp`，支持单条与 JSON-RPC Batch 数组，提供 `maintenance_list_projects` / `maintenance_list_items` / `maintenance_get_item` / `maintenance_ingest_issues` / `maintenance_update_item` / `maintenance_get_standup` / `maintenance_trigger_sync` 7 个工具），支持按 `repoPath`（含子目录与关联 Git Worktree `.git` 主仓反查）自动匹配项目并将 `verifyFiles` 路径规范化为相对路径；配套随 `.app` 打包的 `scripts/maintenance-mcp-bridge.mjs` 实现换 Token/改端口免重启自动热重载与 401 刷新重试，并支持在设置面板一键安全合并写入/移除 Antigravity `mcp_config.json`（使用探测到的绝对 `node` 路径，异常 JSON 严格 fail-closed）。
    - 任意外部写入自动扇出 `items_changed` 至桌面 IPC 与移动端伴侣 SSE，并触发 P0 风险通知。
  - **`MaintenanceSyncService`（`sync-service.ts`）**：按项目 `projectId` 单飞互斥（并发触发返回 `409 sync_busy`）、支持 `AbortController` 取消、`60s` 定时轮询调度（含 15 分钟补跑窗口）与 `dispose()` 优雅停机。
    - 管线：只读 `git -C <repoPath> fetch`（绝不切分支或修改工作区）→ 基于增量提交与改动文件比对生成 `suspected_fixed` 核销提示（必须人工确认，不静默删除）→ 可插拔工单冲突扫描 → 可选 AI 增量/深挖审阅（仅送新增 commit diff，上限 `48_000` 字符；`agy` 经 `stripAgyEffortSuffix` + `clampAgyEffortForModel` 拆分为 `--model <base> --effort <effort>`；支持 `codex`/`claude`/`none` 零 Token 模式）。
    - 全部 `git` / `gh` / AI CLI 均以参数数组执行（零 shell 拼接），子进程 `stdin` 创建瞬间挂载 `'error'` 监听并绑定超时与取消信号。
  - **可插拔工单适配器与加密凭据（`tracker-adapters.ts`）**：`IssueTrackerAdapter` 统一抽象 `NoopTrackerAdapter`、`GitHubGhTrackerAdapter`（零配置本地 `gh` CLI 探测开放 PR 冲突）与 `LinearGraphqlTrackerAdapter`（按自定义 Team Key 拉取活跃工单；上游 `401`/`403` 仅降级为同步告警，绝不污染伴侣鉴权）。Linear API Key 由 `MaintenanceSecretStore` 独立加密存于 `0o600` 原子侧文件 `maintenance-linear-key.enc`（遵循 `safeStorage` fail-closed，永不落明文、永不进日志或公共 DTO）。
- **IPC 安全边界与文件守卫（`src/main/ipc/maintenance.ts` + `src/preload/index.ts`）**：
  - 注册全部 **33 个** `handleTrustedIpc(IPC_CHANNELS.MAINTENANCE_*)` 处理器与 `MAINTENANCE_EVENT` 推送通道，由 `preload` 挂载到 `window.spacefoldDesk.maintenance`（`onEvent` 单例多路分发）。
  - `resolveRepoFileForOpen(repoPath, relativePath)` 强制经 `realpath` 校验文件严格位于对应仓库根目录内且 `stat.isFile()`，阻断路径穿越与符号链接逃逸；`detectGitRepoMetadata` 自动探测仓库名与 `origin/HEAD` 默认分支；`MAINTENANCE_HANDOFF_ACP` 在 `acp.sendPrompt` 返回 `!ok` 时严格返回 `{ ok: false }` 触发前端 Tier-3 兜底。
- **伴侣代理与单 SSE 复用（`src/main/services/mobile-companion-maintenance-proxy.ts` + `mobile-companion.ts`）**：
  - 复用 Tailnet `100.64.0.0/10` + SHA-256 设备 Bearer 鉴权暴露显式白名单 REST：`GET /api/v1/maintenance/snapshot`、`POST /api/v1/maintenance/items`、`PATCH /api/v1/maintenance/items/:id`（稀疏补丁支持显式 `conflictNote: null` 清空冲突标）、`POST /api/v1/maintenance/standup-text`、`POST /api/v1/maintenance/sync`（并发返回 `409 sync_busy`）。
  - `MainServiceContainer.emitMaintenanceEvent` 同步扇出至桌面 `MAINTENANCE_EVENT` IPC 与移动端单条 `/api/v1/bridge/events` SSE（精准线协议 `event: maintenance`，不污染 `/api/v1/slack/events`）。

## 2. 桌面端 `⌘5 维护看板` 与三级 AI 联动（`src/renderer/features/maintenance/` + `App.tsx`）

- **一级工作区与懒加载保活**：`PRIMARY_NAV_ITEMS` 新增 `id: 'maintenance'`（`⌘5`，`CosmicIcon` 线性图标 `maintenanceBoard`，`系统设置` 顺移 `⌘6`），`MaintenanceBoardView` 经 `React.lazy` 拆包并在 `App.tsx` 中保活。
- **模块化组件架构**：
  - `useMaintenanceStore.ts`：统一状态协调与乐观更新 + 失败回滚，托管跨切换存活的父级 `inFlightKeysRef` 并发提交锁，使用本地时区 `YYYY-MM-DD` 避免零点跨日错位，多仓库首屏严格按 `selectedProject.id` 隔离左右栏数据与操作入参，单事务 `toggleInProgress` 避免冗余二次 PATCH。
  - `MaintenanceTopBar.tsx`（单仓库隐藏冗余切换器，2+ 仓库显示胶囊切换 + 优先级/分类/状态/搜索筛选 + 同步/取消/导入清单/开放接口状态入口/项目设置）、`MaintenanceBacklogPane.tsx`（~62% 左栏发现池，支持优先级/最新排序、内联新建发现池任务、批量确认疑似已解决、展开详情内联编辑优先级/工作量/分类/标题/说明/关联文件/工单与 PR 链接、清除冲突标、标记已解决与重新打开已完成任务、外部接入徽标、`+ 加入今日` / `忽略` / `交给 AI 开干`）、`MaintenanceTodayPane.tsx`（~38% 右栏今日安排与历史安排双 Tab，日期与进度条、`一键复制早会` 3 档预设与实时早会预览、展开任务详情速览与文件一键打开、单色勾选、单条 `进行中` 高亮、上下排序、手写快添、昨日未完成批量与逐条 `顺延 / 退回`）、`MaintenanceModals.tsx`（`MaintenanceProjectModal`；双分页 `MaintenanceImportModal` 整合增量语义去重导入/Dry-Run 预览/清单导出 与 本机开放接口/MCP/Antigravity 一键接入面板；`MaintenanceDeepAuditModal`）与 `maintenance-ui-utils.ts`（含闭环 `buildMaintenanceHandoffPrompt` 注入任务 ID 与 MCP/开放接口结项回写提示）。
  - 严格遵守单色黑曜/瓷白设计门禁：`EmptyErrorState(variant="bare")` 零居中浮卡、零嵌套 `backdrop-blur`、零 `animate-pulse`、零对已含 alpha 的 `bg-sf-*` 令牌叠加 Tailwind `/\d+` 后缀。
- **桌面「交给 AI 开干」三级联动（`App.tsx` `handleMaintenanceHandoffToAi`）**：
  1. **Tier 1（首选）**：若本地 Agent IM（`⌘4`）已连接，携带 `workspacePath` 与完整任务 Prompt 自动切至 `LocalImView` 预填；
  2. **Tier 2（自动回退）**：若 Agent IM 未就绪，经 `MAINTENANCE_HANDOFF_ACP` 启动 `AgyAcpBridge` 互动会话并投递上下文；
  3. **Tier 3（兜底）**：若 ACP 也未就绪或发送失败，自动复制完整上下文 Prompt 至剪贴板并弹轻提示。

## 3. 移动端伴侣 `AGY` 3 段升级与「今日」工作台（`remotedesk/flutter/lib/agy_mobile/`）

- **零新增底部 Tab**：`AgyHomeTab` 顶部分段胶囊升级为 `AgyHomeSegment.{today, interactive, desktop}`（**`今日 | 会话 | 历史`**），保持底部 3 Tab 结构不变。
- **细粒度响应式状态（`maintenance_store.dart` + `maintenance_companion_client.dart` + `maintenance_models.dart`）**：
  - `MaintenanceStore` 暴露 6 个细粒度 `ValueListenable`（`snapshotListenable` / `loadingListenable` / `syncingListenable` / `errorListenable` / `unauthorizedMessageListenable` / `selectedProjectIdListenable`），仅局部重建今日视图，不触发 `HomePage` 整树重绘。
  - 订阅 `CompanionBridgeService` 单条 SSE 的 `event: maintenance` 实时刷新；`triggerSync` 遇 `409 sync_busy` 保持同步中态；`reorderTodayItem` 持久化所有 `todayOrder` 发生变化的条目防止刷新回弹；`MaintenanceItemPatch` 稀疏补丁完整支持 `conflictNote: null`。
- **移动端单色 UI 与生命周期防线（`agy_today_pane.dart`）**：
  - 顶部「今日焦点卡」（日期、进度条、`复制早会` 触觉反馈、`+` 底部弹窗从发现池挑活或手添）、今日卡片乐观勾选与上下排序、点击展开底部详情 Sheet 提供 **`在 AGY 中开干`** 直跳 `AgyChatPage`（带入 `repoPath` 与预填 Prompt）；
  - 全部弹窗自托管 `TextEditingController` 并在 `State.dispose()` 释放，仅回传稀疏增量补丁；全部 `SnackBar` 门控 `ModalRoute.of(context)?.isCurrent == true`；严禁 `BackdropFilter` 与裸 `InputBorder.none`，完整覆盖 5 态（未配对/加载/空/错/正常）及 360dp 窄屏 Dark & Light 1.15x 字号零溢出。
