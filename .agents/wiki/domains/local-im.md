# Agent IM（Telegram 风格本地对话与伴侣代理）域词条

> 本文档为 Spacefold Desk Agent IM 业务域的架构事实卡片（与 `SYSTEM_PATTERNS.md` 互补，原位更新、不记流水账）。

## 1. 三层协同拓扑与职责边界

- **本地核心引擎（跨仓 `local-im-agent`，默认回环 `http://127.0.0.1:3890`）**：
  - 复用 `AgentOrchestrator` 与 Node 22 原生 `node:sqlite`（WAL + FTS5 + 全局单调 `pts` 事件日志 `im.db`），通过 `LocalImStore` + `LocalImAdapter`（`platform: "localim"`）+ `LocalImRoutes` 暴露 `/api/im/v1/*` REST 与 `/api/im/v1/events` SSE。
  - 幂等初始化受保护会话：`assistant:main`（`dm`）与 4 个主动推送频道 `channel:{alerts,briefing,cron,intel}`（`DELETE` 返回 `403 PROTECTED_CHAT`），无感镜像 `AlertEngine` / `BriefingHub` / `CronScheduler` / `IntelHub` 推送；支持多 DM 与 Forum 专题群（`1 Topic = 1 sessionKey` 独立上下文）。
- **Spacefold Desk 主进程桥接、受管拉起器与伴侣代理（`src/main/` + `src/shared/local-im/*`）**：
  - `LocalImBridgeService`（`src/main/services/local-im-bridge.ts`）与 `LocalImLauncherService`（`src/main/services/local-im-launcher.ts`）：受 `MainServiceContainer` 托管，底层按职责拆分为 `src/main/services/local-im/` 下的 7 个子模块——`http-transport.ts`（回环 `node:http` 客户端与 MIME 安全守卫）、`sse-client.ts`（弹性 SSE 消费、10s 连接 / 45s 静默超时与指数退避 + jitter 自愈）、`notification-filter.ts`（静音缓存与 200 条通知去重）、`media-protocol.ts`（Electron `spacefold-im-media://attachment/<id>[?thumb=1]` 鉴权图片直出协议）、`node-resolver.ts`（Node >= 22 解析）、`project-validator.ts`（本地引擎仓库目录校验）与 `process-manager.ts`（受管 PID `local-im-managed.json` 与 2 MiB 有界日志 `desk-launched.log`）；同时对接 `powerMonitor` -> `handleSystemResume` 唤醒恢复与 300ms 防抖 `refreshStatus()`。
  - 表驱动 IPC 与本地文件安全子模块（`src/main/ipc/local-im.ts` + `src/main/ipc/local-im-files.ts`）：经 `handleTrustedIpc()` 注册全部 33 个 `IPC_CHANNELS.IM_*` 通道（32 invoke + `IM_EVENT`；桥接与拉起器动作通过 `registerBridgeIpc` / `registerLauncherActionIpc` 表驱动注册，选图上传与 `readLocalFilePreview` / `revealLocalFile` 隔离在 `local-im-files.ts`），由 `src/preload/index.ts` 挂载到 `window.spacefoldDesk.im`（`onEvent` 单例多路分发）。
  - `mobile-companion-im-proxy.ts`（由 `MobileCompanionServer` 挂载）：在既有 Tailnet `100.64.0.0/10` + SHA-256 设备 Bearer 鉴权下暴露显式白名单 `/api/v1/im/*` 代理端点，并将 `im_pts` / `im_stream` / `im_status` 多路复用到单条 `/api/v1/bridge/events` SSE 通道（**不**下发至 `/api/v1/slack/events`，**不**转发仅限桌面的 `im_navigate`）。
- **Spacefold Desk 渲染层模块化工作区（`src/renderer/features/im/*` + `channels/*` + `App.tsx` + `GeneralSettingsSection.tsx`）**：
  - `App.tsx` 顶栏提供 `Agent IM`（`⌘4`）一级导航（`系统设置` 顺延至 `⌘5`），`LocalImView` 按需懒加载并常驻保活，同步展示全局未读徽标与响应 macOS 通知点击的 `im_navigate` 直达定位；`GeneralSettingsSection.tsx` 提供紧凑单色 Agent IM 连接配置卡（启用开关、回环地址、脱敏 Token 设置/清空、实时状态与重连）。

## 2. 共享契约与纵深安全防线

- **唯一契约桶与强校验（`src/shared/local-im-types.ts` 汇聚 `src/shared/local-im/{protocol-core,channel-feeds,ipc-contracts}.ts`，由 `src/shared/types.ts` 再导出）**：
  - `protocol-core.ts` 集中定义 `DEFAULT_LOCAL_IM_URL`（`http://127.0.0.1:3890`）、`LOCAL_IM_MAX_ATTACHMENT_BYTES`（`16 MiB`）、`validateLocalImUrl` / `LocalImUrlSchema`、实体 Schema 及权威 8 事件枚举 `LocalImPtsEventTypeSchema`（`chat_upserted | chat_deleted | topic_upserted | message_created | message_updated | message_reaction | read_updated | draft_updated`）；`channel-feeds.ts` 定义 4 个托管频道的结构化 Feed/Action 契约；`ipc-contracts.ts` 定义 IPC 入参/返回 Schema、`LocalImPushEvent` 与 `SpacefoldDeskImApi`。
  - `http-transport.ts` 对全部上游 JSON 响应执行共享 Zod Schema 校验与 `MAX_JSON_RESPONSE_BYTES = 4 MiB` 上限，非法结构返回 `502` fail-closed；所有路径参数强制经 `LocalImIdSchema` + `encodeURIComponent` 校验。
- **回环限定与反隧道穿透**：
  - 桌面端 `validateLocalImUrl` 仅允许纯回环 `http://127.0.0.1:<port>`、`http://[::1]:<port>` 或 `http://localhost:<port>`（拒绝非 HTTP、凭据、路径/查询串与非回环/歧义 IP）；当配置为 `localhost` 时，底层 `node:http` 直接拨号 IP 字面量 `127.0.0.1` 并发送 `Host: localhost:<port>`，规避 DNS/hosts 劫持。
  - 引擎端 `/api/im/v1/*` 强制 `remoteAddress` 非空且为回环地址、校验 `Host`、`Origin`/`Sec-Fetch-Site`/`Referer`（覆盖 GET/SSE 全方法）、拒绝携带任意反代/隧道转发头（`x-forwarded-for`/`forwarded`/`x-real-ip`/`cf-connecting-ip`/`x-forwarded-host`/`tailscale-*` 等，返回 `403 PROXY_FORBIDDEN`），并以 SHA-256 + `timingSafeEqual` 校验 Bearer Token（合法 Token 优先通过不被本机失败限流误锁）。
- **凭据隔离与本地文件防线**：
  - `PreferencesStore`（`src/main/services/preferences.ts`）持久化 `localImEnabled`（默认 `true`）与 `localImUrl`；Token 独立加密存于 `0o600` 原子侧文件 `local-im-token.enc`（依托 Electron `safeStorage`；注入 `safeStorage` 但 `!isEncryptionAvailable()` 时**强制 fail-closed 抛错**，严禁静默退化明文），明文 Token 永不写入 `spacefold-desk.json` 或传给渲染层（仅暴露 `hasToken: boolean`）。
  - `readLocalFilePreview` / `revealLocalFile`（`src/main/ipc/local-im-files.ts`）强制校验路径位于用户家目录内且排除敏感目录/凭据文件（`SENSITIVE_DIR_SEGMENTS` / `SENSITIVE_FILE_RE`），并将 `open()`/`read()` 包裹 `try/catch` 返回结构化 `{ ok: false, message }`；`spacefold-im-media://`（`src/main/services/local-im/media-protocol.ts`）仅放行 `GET spacefold-im-media://attachment/<id>[?thumb=1]` 与安全图片 MIME 白名单。
- **伴侣代理 `/api/v1/im/*` 隔离规则（`src/main/services/mobile-companion-im-proxy.ts`）**：
  - 覆盖显式白名单路由：`GET /status`、`GET /sync`、`GET|POST /chats`、`PATCH|DELETE /chats/:chatId`、`GET|POST /chats/:chatId/topics`、`PATCH /chats/:chatId/topics/:topicId`、`GET /chats/:chatId/session`、`GET|POST /chats/:chatId/messages`、`POST /chats/:chatId/actions`、`PUT /chats/:chatId/read`、`PUT /chats/:chatId/draft`、`POST /attachments`（16 MiB 上限）、`GET /attachments/:attachmentId`、`GET /search`。
  - **上游鉴权隔离**：上游引擎返回 `401`/`403` 时一律映射为 `502` `{ ok: false, error: 'im_upstream_auth_failed' }`，绝不向移动端透传 `401`（防止触发设备吊销重配对）。
  - **附件下载加固**：代理下载强制附加 `X-Content-Type-Options: nosniff` + `Content-Security-Policy: sandbox`，并将 HTML/SVG/JS/XML 等不安全内联 MIME 降级为 `application/octet-stream`。

## 3. 实时协议、`pts` 增量同步、增量流式与关键帧恢复机制

- **三类 SSE 事件与模块化状态同步（`useLocalImStore.ts` + `im-pts-reducer.ts` + `useImRealtimeSync.ts` + `im-ui-utils.ts`）**：
  - `im_ready`（握手携带 `latestPts`，与本地游标不等即触发补拉，覆盖引擎 DB 重置后游标回退场景）、`im_pts`（权威持久事件，由 `im-pts-reducer.ts` 纯函数归约 + 严格穷尽 `switch` / `assertNever` + Zod 解析）、`im_stream`（40ms 内存节流流式帧，**永不**落盘 `im_events_log`，仅用于实时预览并由终态 canonical 消息原子替换）。
  - **增量 `textDelta` 脱敏与关键帧恢复**：服务端对累计原文执行密钥脱敏并对跨 flush 边界的半截敏感模式实施尾部暂扣（tail holdback），并按帧数与时间双阈值周期性发送全量快照关键帧；客户端 `applyStreamFrameToMessages`（`im-ui-utils.ts`）对 `textDelta` / `traceStepOp` 增量帧严格门控 `frame.seq === prev._streamSeq + 1`，遇到序号缺口（`seq > prev._streamSeq + 1`）或冷启动首帧即增量时标记 `_streamNeedsSnapshot: true` 并忽略后续增量直至关键帧快照无损恢复。
  - **游标、单飞与内存有界**：`latestPtsRef` 仅在真实应用事件、增量同步或全量 `listChats` 快照水合后推进（HTTP 写/查响应绝不盲目推进游标）；丢弃 `pts <= latestPtsRef` 重复事件；`useImRealtimeSync.ts` 的 `syncIncremental` 实施单飞互斥（`syncInFlightRef`）并在同步期间缓存并发 `im_pts`（上限 `MAX_BUFFERED_PTS_EVENTS = 500`）按序排空；收到 `fullResyncRequired` 时将游标**直接重置**为 `res.latestPts`（禁止 `Math.max`）；`im-pts-reducer.ts` 对 `messagesByScope` 执行纯 LRU 裁剪（`pruneInactiveMessageScopes`，保留当前/流式作用域及至多 `12` 个非活跃作用域）并限制 `seenMessageIds`（`5000`）与 `pendingReactions`（`64`）。
  - **流式占位与乱序对齐**：`im_stream` 创建的临时占位行标记 `_isStreamPlaceholder: true`；`reconcileCanonicalMessage` 将活跃占位行 `_sortSeq` 顺延至 `incoming.seq + 0.6` 以防 SSE 先于 HTTP 200 引发 `[Assistant, User]` 倒置；未读计数判定 `alreadySeen` 严格忽略 `_isStreamPlaceholder` / `_optimistic` 行，确保非当前会话流式回复在落库时正确递增未读。
  - **竞态与分页保护**：快速切会话/专题由 `useImScopeLoader.ts` 在每次 `await` 后校验单调 `selectionTokenRef`；`loadMessagesForScope` 采用合并策略保留并发到达的 SSE 消息与已加载的历史页，并按 `(chatId, topicId)` 独立追踪 `streamingScopesRef` 维护准确的 `isRunning` 状态。
- **稀疏 PATCH 与引擎写序**：
  - 引擎端 `PATCH /chats/:chatId` 仅对请求体中实际出现的默认字段构造稀疏 `defaultsPatch`（未传字段保持 `undefined`，绝不转 `null`），pin/mute/rename 等元数据更新直接跳过会话同步以避免覆盖 `/cd`、`/m`、`/l`、`/persona` 设定的运行态；DM 默认项修改先经 `AgentOrchestrator` 校验同步成功后再写 `im_chats`；`DELETE /chats/:chatId` 先中止活跃运行并关闭流再删库，`resolveTarget` 对未知/已删目标 fail-closed 丢弃不回退 `assistant:main`。

## 4. 渲染层模块化工作区架构（`src/renderer/features/im/*`）

- **协调器与职责 Hooks 分层**：
  - `useLocalImStore.ts` 作为顶层状态协调器，组合 `im-pts-reducer.ts`（纯状态归约与 LRU 裁剪）、`useImScopeLoader.ts`（会话/专题切换与消息分页加载）、`useImRealtimeSync.ts`（SSE 事件监听、单飞 `syncIncremental` 与退避重试）、`useImMutations.ts`（发消息/动作/审批/草稿/增删改会话专题）、`useImServiceLifecycle.ts`（引擎连通态与受管本地服务启停重启）、`useImSearch.ts`（防抖 FTS5 全局检索）、`useImViewActions.ts`（视图交互回调封装）与 `useSmoothStreamText.ts`（减动效感知的平滑字符释放）。
- **工作区骨架与四态完备**：
  - `LocalImView.tsx` 编排左栏 `ImChatList`（内嵌 `全部 / 对话 / 专题 / 推送` 文件夹筛选与未读/待审批角标、本地即时过滤 + FTS5 全局检索、置顶/静音/草稿 `[草稿]` 预览/运行态点、Forum 专题下钻与快捷管理）+ 主内容区（`ImRecoveryBanner` 断连恢复横幅；离线或未配置时展示 `ImOfflineWorkspace` 支持一键启动受管引擎/重连/进设置；主动推送频道展示 `ImChannelPane`；普通对话与专题展示 `ImContextHeader` + `ImMessageStream` + `ImComposer`），严格遵循液态黑曜/瓷白单色令牌（零紫色、零 `animate-spin`/`animate-pulse`、零嵌套 `backdrop-blur`）。
- **托管频道视图（`ImChannelPane.tsx` + `channels/*`）**：
  - `ImChannelPane` 借助 `channels/useChannelFeed.ts` 与 `channels/ImChannelHeader.tsx`（复用 `ImChatHeaderActions`），按频道类型分派 `ImAlertsChannel`、`ImBriefingChannel`、`ImCronChannel` 与 `ImIntelChannel`，提供结构化卡片操作、定时任务管理、情报专题切换与一键转问主助手。
- **核心共享与交互组件**：
  - `ImContextHeader` + `ImChatHeaderActions`：实时会话上下文胶囊（`Backend · Model · Effort` 内联 `.sf-popover` 切换，切换 Backend 标签仅浏览模型不误触发切换）、可点击工作区路径切换（`cdAllowedRoots` + 自定义路径）、Persona 徽标、`⏹ 停止` 及跨对话/频道复用的置顶与静音按钮。
  - `ImMessageStream` / `ImMessageBubble` / `im-markdown.tsx`：`React.memo` 稳定回调气泡；`im-markdown.tsx` 采用分块冻结流式渲染（`splitRawMarkdownBlocks` + `React.memo` `ImMarkdownBlockSegment` / `ImCodeBlock`，60fps 流式期间已定稿区块保持引用相等不重解析，零 `dangerouslySetInnerHTML`，支持代码一键复制、表格/任务列表、安全 HTTP 外链与可点击 `file:///` 芯片）；拆出独立可复用 `ImTraceAccordion`（`compact | default` 思考与工具轨迹手风琴）、`ImInteractiveCards`（`ImApprovalCardView` 高对比度写权限审批卡 + `ImPickerCardView` 内联模型/档位选择卡）与 `ImAttachmentGallery`（`MAX_IM_IMAGE_CACHE_ENTRIES = 48` 且 `MAX_IM_IMAGE_CACHE_BYTES = 48 MiB` 字节有界真 LRU 缓存，优先直连 `spacefold-im-media://attachment/<id>`，兼容 IPC dataUrl 回退）；支持 5 态回执与引用跳转高亮。
  - `ImComposer` / `ImSlashPalette` / `ImAttachMenu` / `im-slash-commands.ts`：引用回复条、`ImAttachMenu` 文件与菜单触发器、剪贴板粘贴传图、`ImSlashPalette` `/` 命令补全浮层（`/m`, `/l`, `/b`, `/cd`, `/compact`, `/new`, `/stop`, `/remember`, `/notes`, `/persona`, `/status`）、父级 `ref` 托管的统一 `sendingScopes` 发送互斥锁（覆盖输入框与快捷提示词）及防抖跨端草稿同步（切换/卸载自动 `flushPendingImDraft`，发送中继续输入的增量文本自动剥离已发送前缀保留）。
  - `ImCreateModal` / `ImFilePreviewModal` / `ImAvatar`：基于 `SpacefoldModal` 复用新建助手 DM / Forum / Topic 弹窗、应用内 `file:///` 代码与 Markdown 预览弹窗及 `ImImageLightboxModal` 图片灯箱。
- **跨端 Phase 2 交接备注**：
  - 引擎序列化附件 `url`/`thumbUrl` 当前为 `/api/im/v1/attachments/<id>`；移动端 Phase 2 接入 `MobileCompanionServer` 时需映射至 `/api/v1/im/attachments/<id>`。
