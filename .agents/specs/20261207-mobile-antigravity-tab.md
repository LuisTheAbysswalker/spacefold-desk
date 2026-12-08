# 需求验收契约：移动端原生「AGY」Tab（远端 Antigravity 操控台）

## 1. 业务目标与合规红线
- 在 Spacefold 移动端新增第 3 个底部主 Tab（`设备` · `收件箱` · `AGY`），复用既有 Tailscale Companion Bridge（Bearer Auth + REST + 单条 `/api/v1/bridge/events` SSE 长连接），远程操控 Mac 本地官方 `agy acp --stdio` 引擎并只读浏览桌面端历史会话。
- **合规与数据安全红线**：仅调用未修改的官方 `agy acp --stdio`；严禁提取 OAuth Token、禁止透传 `--dangerously-skip-permissions`、禁止写操作触碰桌面端 `~/.gemini/antigravity/`（桌面端历史严格只读无锁快照，防锁库）。

## 2. 后端 REST & SSE 契约（`spacefold-desk`）
全部路由挂载在 `MobileCompanionServer`（复用 Bearer 鉴权，无新端口）：
- `GET /api/v1/agy/status` → `{ available, version, activeCount, waitingPermissionCount, workspaces: [{ path, name, source }] }`
- `GET /api/v1/agy/sessions?source=all|interactive|desktop&q=&limit=&offset=` → `{ interactive: AgySessionSummary[], desktop: AgyDesktopSessionSummary[], desktopTotal }`
- `POST /api/v1/agy/sessions` `{ cwd, modelId?, modeId? }` → 创建 ACP 会话并返回 `AgySessionDetail`
- `GET /api/v1/agy/sessions/:id` → 加载/返回互动会话详情（消息、工具调用、待审批请求、可用模型/模式、`alwaysAllowInSession`、`usage`）
- `POST /api/v1/agy/sessions/:id/prompt` `{ text, images?: [{ dataBase64, mimeType }] }` → 校验图片 MIME（PNG/JPEG/WebP）与大小（单图 ≤ 10MB、≤ 4 张），单会话防并发（运行中返回 409），调用 ACP `session/prompt`（仅此路由放宽 body 至 16MB）
- `POST /api/v1/agy/sessions/:id/cancel` → 发送 ACP `session/cancel` 并 fail-closed 清理该会话待审批请求
- `POST /api/v1/agy/sessions/:id/config` `{ modeId?, modelId?, alwaysAllowInSession? }` → 切换模式/模型/本会话始终允许
- `POST /api/v1/agy/sessions/:id/permissions/:permId` `{ decision: 'allow_once' | 'allow_session' | 'switch_auto' | 'deny' }` → 原样保留 JSON-RPC `id` 类型原子回包；`switch_auto` 批准当前项并切 `auto` 模式
- `GET /api/v1/agy/desktop/:id/messages?limit=40&beforeStep=` → 严格 UUID + `realpath` 校验，无锁分页解析 `transcript.jsonl`（清理 `<USER_REQUEST>`/`<ADDITIONAL_METADATA>` 包装标签，保留正文/折叠思考/工具摘要/错误）
- `POST /api/v1/agy/desktop/:id/fork` `{ prompt? }` → 提取桌面会话工作区与有界上下文摘要（≤ 6000 字符），新建独立 ACP 互动会话并返回 `AgySessionDetail`
- **SSE 事件**（复用 `/api/v1/bridge/events`）：`agy_session_updated`、`agy_message_delta`、`agy_tool_call`、`agy_permission_requested`、`agy_permission_resolved`、`agy_turn_finished`

## 3. 移动端交互与体验验收（`remotedesk`）
- **主入口**：`HomePage` 底部浮动胶囊扩展为 3 Tab：`设备` / `收件箱` / `AGY`（360dp 竖屏零挤压溢出），有待审批或运行中任务时在 `AGY` Tab 显示角标。
- **会话列表（`AgyHomeTab`）**：顶部两段切换 **「互动会话」** + **「桌面历史」**；完整覆盖未配对（引导配对页）/加载骨架/空态/断连错误重试/正常态；桌面历史支持搜索与工作区展示；互动会话右下角 `+ 新建会话` 弹窗可选 Mac 自动发现的项目目录 + 模型 + 模式。
- **对话体验（`AgyChatPage`）**：
  - 统一黑曜/瓷白极简主题（`AbyssPalette`/`AbyssColors`，严禁紫色）；助手回复采用全宽排版 + 自研纯 Dart `AgyMarkdownView`（标题/列表/引用/表格横滑/代码块横滑+一键复制）；
  - 思考过程与工具调用默认折叠胶囊，点击可展开详情；流式输出智能吸底（用户上滑阅读时不强抢滚动，浮现回到底部按钮）；
  - 顶栏可点开「模型 / 模式 / 本会话始终允许 / 上下文用量」底抽屉；底部输入支持多行自增长、相册/拍照发图（≤ 4 张）、发送/停止切换；
  - **原生权限审批卡**：收到待审批时醒目吸底弹出，展示工具类型与命令/目标，提供「允许本次」「拒绝」「本会话始终允许」「切到 Auto 模式」4 项明确操作；
  - **桌面只读镜像**：顶部明确提示只读不干扰电脑、支持加载更早消息、底部固定 CTA **「带上下文续聊」** 一键平滑转入可互动 ACP 会话。
- **Android 原生通知**：复用 `SlackNotificationChannel.kt` 新增 `agy_alerts` 高优先级通道（`showAgyNotification` / `getInitialAgySessionId` / `onAgyNotificationTap`）；当 App 在后台或未停留在对应会话页时，收到 `agy_permission_requested` 或 `agy_turn_finished` 立即弹系统通知，点击直达对应 AGY 会话页。
