# Agent IM（Telegram 风格本地对话与伴侣代理）域词条

> 本文档为 Spacefold Desk Agent IM 业务域的架构事实卡片（与 `SYSTEM_PATTERNS.md` 互补，原位更新、不记流水账）。

## 1. 三层协同拓扑与职责边界

- **本地核心引擎（跨仓 `local-im-agent`，默认回环 `http://127.0.0.1:3890`）**：
  - 复用 `AgentOrchestrator` 与 Node 22 原生 `node:sqlite`（WAL + FTS5 + 全局单调 `pts` 事件日志 `im.db`），通过 `LocalImStore` + `LocalImAdapter`（`platform: "localim"`）+ `LocalImRoutes` 暴露 `/api/im/v1/*` REST 与 `/api/im/v1/events` SSE。
  - 幂等初始化受保护会话：`assistant:main`（`dm`）与 4 个主动推送频道 `channel:{alerts,briefing,cron,intel}`（`DELETE` 返回 `403 PROTECTED_CHAT`），无感镜像 `AlertEngine` / `BriefingHub` / `CronScheduler` / `IntelHub` 推送；支持多 DM 与 Forum 专题群（`1 Topic = 1 sessionKey` 独立上下文）。
- **Spacefold Desk 主进程桥接与伴侣代理（`src/main/` + `src/shared/local-im-types.ts`）**：
  - `LocalImBridgeService`（`src/main/services/local-im-bridge.ts`）：受 `MainServiceContainer` 托管，负责回环 `node:http` 客户端、弹性 SSE 消费与指数退避自愈、系统休眠唤醒恢复（`powerMonitor` -> `handleSystemResume`）、非静音未读/审批/告警原生通知与 300ms 防抖 `refreshStatus()`。
  - `src/main/ipc/local-im.ts`：经 `handleTrustedIpc()` 注册全部 24 个 `IPC_CHANNELS.IM_*` 通道（含 `readLocalFilePreview` / `revealLocalFile`），由 `src/preload/index.ts` 挂载到 `window.spacefoldDesk.im`（`onEvent` 单例多路分发）。
  - `MobileCompanionServer`（`src/main/services/mobile-companion.ts`）：在既有 Tailnet `100.64.0.0/10` + SHA-256 设备 Bearer 鉴权下暴露显式白名单 `/api/v1/im/*` 代理端点，并将 `im_pts` / `im_stream` / `im_status` 多路复用到单条 `/api/v1/bridge/events` SSE 通道（**不**下发至 `/api/v1/slack/events`，**不**转发仅限桌面的 `im_navigate`）。
- **Spacefold Desk 渲染层原生视图（`src/renderer/features/im/*` + `App.tsx` + `GeneralSettingsSection.tsx`）**：
  - `App.tsx` 顶栏新增 `Agent IM`（`⌘4`）一级导航（`系统设置` 顺延至 `⌘5`），`LocalImView` 按需懒加载并常驻保活，同步展示全局未读徽标与响应 macOS 通知点击的 `im_navigate` 直达定位；`GeneralSettingsSection.tsx` 提供紧凑单色 Agent IM 连接配置卡（启用开关、回环地址、脱敏 Token 设置/清空、实时状态与重连）。

## 2. 共享契约与纵深安全防线

- **唯一契约与强校验（`src/shared/local-im-types.ts`，由 `src/shared/types.ts` 再导出）**：
  - 集中导出 `DEFAULT_LOCAL_IM_URL`（`http://127.0.0.1:3890`）、`LOCAL_IM_MAX_ATTACHMENT_BYTES`（`16 MiB`）、`validateLocalImUrl` / `LocalImUrlSchema`、实体与请求/响应 Zod Schema（含权威 8 事件枚举 `LocalImPtsEventTypeSchema`：`chat_upserted | chat_deleted | topic_upserted | message_created | message_updated | message_reaction | read_updated | draft_updated`）及 `LocalImPushEvent` / `SpacefoldDeskImApi`。
  - `LocalImBridgeService` 对全部上游 JSON 响应执行共享 Zod Schema 校验，非法结构返回 `502` fail-closed；所有路径参数强制经 `LocalImIdSchema` + `encodeURIComponent` 校验。
- **回环限定与反隧道穿透**：
  - 桌面端 `validateLocalImUrl` 仅允许纯回环 `http://127.0.0.1:<port>`、`http://[::1]:<port>` 或 `http://localhost:<port>`（拒绝非 HTTP、凭据、路径/查询串与非回环/歧义 IP）；当配置为 `localhost` 时，底层 `node:http` 直接拨号 IP 字面量 `127.0.0.1` 并发送 `Host: localhost:<port>`，规避 DNS/hosts 劫持。
  - 引擎端 `/api/im/v1/*` 强制 `remoteAddress` 非空且为回环地址、校验 `Host`、`Origin`/`Sec-Fetch-Site`/`Referer`（覆盖 GET/SSE 全方法）、拒绝携带任意反代/隧道转发头（`x-forwarded-for`/`forwarded`/`x-real-ip`/`cf-connecting-ip`/`x-forwarded-host`/`tailscale-*` 等，返回 `403 PROXY_FORBIDDEN`），并以 SHA-256 + `timingSafeEqual` 校验 Bearer Token（合法 Token 优先通过不被本机失败限流误锁）。
- **凭据隔离与本地文件防线**：
  - `PreferencesStore`（`src/main/services/preferences.ts`）持久化 `localImEnabled`（默认 `true`）与 `localImUrl`；Token 独立加密存于 `0o600` 原子侧文件 `local-im-token.enc`（依托 Electron `safeStorage`；注入 `safeStorage` 但 `!isEncryptionAvailable()` 时**强制 fail-closed 抛错**，严禁静默退化明文），明文 Token 永不写入 `spacefold-desk.json` 或传给渲染层（仅暴露 `hasToken: boolean`）。
  - `readLocalFilePreview` / `revealLocalFile`（`src/main/ipc/local-im.ts`）强制校验路径位于用户家目录内且排除敏感凭据文件，并将 `open()`/`read()` 包裹 `try/catch` 返回结构化 `{ ok: false, message }`。
- **伴侣代理 `/api/v1/im/*` 隔离规则（`src/main/services/mobile-companion.ts`）**：
  - 覆盖显式白名单路由：`GET /status`、`GET /sync`、`GET|POST /chats`、`PATCH|DELETE /chats/:chatId`、`GET|POST /chats/:chatId/topics`、`PATCH /chats/:chatId/topics/:topicId`、`GET /chats/:chatId/session`、`GET|POST /chats/:chatId/messages`、`POST /chats/:chatId/actions`、`PUT /chats/:chatId/read`、`PUT /chats/:chatId/draft`、`POST /attachments`（16 MiB 上限）、`GET /attachments/:attachmentId`、`GET /search`。
  - **上游鉴权隔离**：上游引擎返回 `401`/`403` 时一律映射为 `502` `{ ok: false, error: 'im_upstream_auth_failed' }`，绝不向移动端透传 `401`（防止触发设备吊销重配对）。
  - **附件下载加固**：代理下载强制附加 `X-Content-Type-Options: nosniff` + `Content-Security-Policy: sandbox`，并将 HTML/SVG/JS/XML 等不安全内联 MIME 降级为 `application/octet-stream`。

## 3. 实时协议、`pts` 增量同步与流式渲染机制

- **三类 SSE 事件与状态一致性（`useLocalImStore.ts` + `im-ui-utils.ts`）**：
  - `im_ready`（握手携带 `latestPts`，与本地游标不等即触发补拉，覆盖引擎 DB 重置后游标回退场景）、`im_pts`（权威持久事件，严格穷尽 `switch` + `assertNever` + Zod 解析）、`im_stream`（40ms 内存节流流式帧，**永不**落盘 `im_events_log`，仅用于实时预览并由终态 canonical 消息原子替换）。
  - **游标与去重铁律**：`latestPtsRef` 仅在真实应用事件、增量同步或全量 `listChats` 快照水合后推进（HTTP 写/查响应绝不盲目推进游标）；丢弃 `pts <= latestPtsRef` 重复事件；`syncIncremental` 实施单飞互斥（`syncInFlightRef`）并在同步期间缓存并发 `im_pts` 按序排空；收到 `fullResyncRequired` 时将游标**直接重置**为 `res.latestPts`（禁止 `Math.max`）并清理非当前会话旧缓存。
  - **流式占位与乱序对齐**：`im_stream` 创建的临时占位行标记 `_isStreamPlaceholder: true`；`reconcileCanonicalMessage` 将活跃占位行 `_sortSeq` 顺延至 `incoming.seq + 0.6` 以防 SSE 先于 HTTP 200 引发 `[Assistant, User]` 倒置；未读计数判定 `alreadySeen` 严格忽略 `_isStreamPlaceholder` / `_optimistic` 行，确保非当前会话流式回复在落库时正确递增未读。
  - **竞态与分页保护**：快速切会话/专题在每次 `await` 后校验单调 `selectionTokenRef`；`loadMessagesForScope` 采用合并策略保留并发到达的 SSE 消息与已加载的历史页，并按 `(chatId, topicId)` 独立追踪 `streamingScopesRef` 维护准确的 `isRunning` 状态。
- **稀疏 PATCH 与引擎写序**：
  - 引擎端 `PATCH /chats/:chatId` 仅对请求体中实际出现的默认字段构造稀疏 `defaultsPatch`（未传字段保持 `undefined`，绝不转 `null`），pin/mute/rename 等元数据更新直接跳过会话同步以避免覆盖 `/cd`、`/m`、`/l`、`/persona` 设定的运行态；DM 默认项修改先经 `AgentOrchestrator` 校验同步成功后再写 `im_chats`；`DELETE /chats/:chatId` 先中止活跃运行并关闭流再删库，`resolveTarget` 对未知/已删目标 fail-closed 丢弃不回退 `assistant:main`。

## 4. 渲染层三栏交互架构（`src/renderer/features/im/*`）

- **三栏骨架与四态完备**：
  - `ImFolderRail`（窄分类栏：`全部 / 对话 / 专题 / 推送`，未读与待审批角标、连接指示点、新建与设置直达）+ `ImChatList`（本地即时过滤 + 防抖 FTS5 全局检索、置顶/静音/草稿 `[草稿]` 预览/运行态 `animate-ping` 点、Forum 专题下钻与快捷管理）+ 主对话区（`ImContextHeader` + `ImMessageStream` + `ImComposer`）。
  - 覆盖加载态、离线/未连接态（含 `status === null` 兜底，提供一键重连与设置跳转）、空态与错误横幅重拉，遵循液态黑曜/瓷白单色令牌（零紫色、零 `animate-spin`/`animate-pulse`、零嵌套 `backdrop-blur`）。
- **核心交互组件**：
  - `ImContextHeader`：实时会话上下文胶囊（`Backend · Model · Effort` 内联 `.sf-popover` 切换，切换 Backend 标签仅浏览模型不误触发切换）、可点击工作区路径切换（`cdAllowedRoots` + 自定义路径）、Persona 徽标与 `⏹ 停止`。
  - `ImMessageStream` / `ImMessageBubble` / `im-markdown.tsx`：`React.memo` 稳定回调气泡、安全 Markdown 渲染（零 `dangerouslySetInnerHTML`、代码一键复制、表格/任务列表、安全 HTTP 外链、可点击 `file:///` 芯片）、可折叠思考与工具轨迹手风琴、高对比度写权限审批卡（`批准执行`/`拒绝`）、内联选择卡与重试、有界图片缩略图缓存、5 态回执（`⏱`/`✓`/`🫡`/`👀`/`✓✓`/`!`）与引用跳转高亮。
  - `ImComposer` / `im-slash-commands.ts`：引用回复条、文件选择与剪贴板粘贴传图、`/` Slash Command 补全浮层（`/m`, `/l`, `/b`, `/cd`, `/compact`, `/new`, `/stop`, `/remember`, `/notes`, `/persona`, `/status`）、父级 `ref` 托管的统一 `sendingScopes` 发送互斥锁（覆盖输入框与快捷提示词）及防抖跨端草稿同步（切换/卸载自动 `flushPendingImDraft`，发送中继续输入的增量文本自动剥离已发送前缀保留）。
  - `ImCreateModal` / `ImFilePreviewModal`：基于 `SpacefoldModal` 复用新建助手 DM / Forum / Topic 弹窗、应用内 `file:///` 代码与 Markdown 预览弹窗及 `ImImageLightboxModal` 图片灯箱。
- **跨端 Phase 2 交接备注**：
  - 引擎序列化附件 `url`/`thumbUrl` 当前为 `/api/im/v1/attachments/<id>`；移动端 Phase 2 接入 `MobileCompanionServer` 时需映射至 `/api/v1/im/attachments/<id>`。
