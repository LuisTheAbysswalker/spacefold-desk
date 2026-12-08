# Slack 全链路、AGY 流式辅助与移动端伴侣域词条

> 本文档为 Slack 收件箱业务域的架构事实卡片（与 `SYSTEM_PATTERNS.md` 互补，原位更新、不记流水账）。

## 1. 安全图片与附件代理（零 Token 泄露）

- **元数据分离（`src/main/slack/files.ts` + `src/main/slack/store.ts`）**：
  - 入库与上下文拉取经 `extractSlackFilesFromRaw`（Zod `RawSlackFileEntrySchema.safeParse`）提取最多 20 个附件，服务端私有字段（`thumbUrl` 优先 `thumb_720`/`thumb_480`/`thumb_360`、`urlPrivate`）仅存 SQLite `todos.files_json` 与 `SlackInboxService.contextFileCache`。
  - 经 `toPublicSlackFileAttachment()` 暴露给渲染层与移动端的 `SlackFileAttachment` 仅含 `{ id, name, mimetype, size, isImage }`，严禁泄露私有 URL 或 Token。
- **SSRF / 令牌剥离 / MIME 魔数防线（`src/main/slack/api/http-client.ts` + `inbox-service.ts`）**：
  - 桌面端经 `SLACK_FETCH_FILE_PREVIEW` IPC 返回 base64 `dataUrl`，移动端经 Bearer 鉴权 `GET /api/v1/slack/files/preview?todoId=&fileId=` 返回二进制流；两端均**只接受 `{ todoId, fileId }` 并由服务端查库/`contextFileCache` 解析目标 URL**，绝不接受客户端透传 URL。
  - `classifyAllowedSlackFileUrl` 强制 `https:` + 标准端口 + 严格主机白名单（`files.slack.com` / `*.slack.com` 携带认证，`*.slack-edge.com` 强制剥离 `Authorization`）；`fetchAuthenticatedFileBytes` 采用 `redirect: 'manual'` 最多 3 跳，跳出白名单 fail-closed 拒绝。
  - 仅允许 `image/png`、`image/jpeg`、`image/gif`、`image/webp` 且逐字节校验文件头魔数，单图硬上限 `MAX_PREVIEW_FILE_BYTES = 4 MB`，服务端内置有界 LRU 缓存（`MAX_FILE_PREVIEW_CACHE_ENTRIES = 32`、`MAX_FILE_PREVIEW_CACHE_BYTES = 24 MB`）。
- **渲染组件**：桌面端由 `src/renderer/features/slack/SlackAttachments.tsx` 渲染内联缩略图、全屏 Lightbox 模态框与可点击打开原消息的非图片附件芯片（文件名 + 体积），移动端在 `SlackTodoDetailPage` 对等实现（非图片附件支持打开原链接或复制文件名）。

## 2. 表情切换、本地检索、批量清理与跨端草稿同步

- **表情回应添加与取消切换（`src/main/slack/api/reactions.ts` + `inbox-service.ts` + `SlackReactionBar.tsx` / `SlackMessageThread.tsx`）**：
  - 同步与上下文拉取提取并持久化已有 `reactions_json`（`emoji`/`count`/`reactedByMe`/`imageUrl`）。
  - `SlackReactionInputSchema` 保留 `confirmed: z.literal(true)` 并扩展 `remove?: boolean` 与 `targetTs?: string`：`remove: true` 调用 `reactions.remove`（`retries: 0`，`no_reaction` 视作幂等成功）且不触发自动标完成；点击已回应药丸切换取消，点击未回应药丸添加。
- **本地即时检索、来源筛选与频道批量清理（`SlackTodoSidebar.tsx` + `SlackInboxView.tsx` + `store.ts`）**：
  - 侧边栏支持 `960px` 响应式宽度与折叠、紧凑搜索框（桌面 `⌘F`/`/` 聚焦，匹配发送者/频道/正文）与来源筛选药丸（`全部 / 私信 / @我`，见 `SOURCE_FILTER_OPTIONS`）；`SlackInboxView` 全局 `j/k` 键盘监听通过渲染期同步 `ref`（`selectAdjacentTodoRef` / `activePopoverRef`）保鲜闭包防异步列表首帧失效。
  - 频道分组头暴露批量 `整组完成` / `忽略`，经 `SpacefoldModal` 确认后调用 `SLACK_BATCH_UPDATE_STATUS` / `POST /api/v1/slack/todos/batch-status`（SQLite `BEGIN IMMEDIATE` 事务批量更新），并通过带「撤销」动作的 Toast 恢复原状态。
  - 单条待办按 ID 直查暴露 `GET /api/v1/slack/todos/:id`（未命中统一返回 `404` + `error: 'todo_not_found'`，移动端据此区分「待办不存在」与旧版服务端缺路由，避免误回退全量 `status=all` 轮询）。
- **跨端持久化草稿（`store.ts` `todo_drafts` + `useSlackComposer.ts` + `mobile-companion.ts`）**：
  - SQLite 维护 `todo_drafts (todo_id PRIMARY KEY, draft_text, picked_mentions_json, updated_at)`；空文本且无 `@mention` 自动删除。
  - 暴露 IPC（`SLACK_LIST_DRAFTS` / `SLACK_SAVE_DRAFT`）与 Companion REST（`GET /api/v1/slack/drafts`、`PUT/DELETE /api/v1/slack/drafts/:todoId`），变更通过 `draft_updated` 事件实时推送；`replyTodo` 成功后原子清除 `todo_drafts` 并广播 `draft_updated: null`。

## 3. AGY 流式输出、只读 3 点摘要、语气预设与风格记忆

- **流式协议（`src/main/services/agy-assist.ts`）**：
  - 以 `spawn` 运行 `agy --disable-slash-commands --sandbox --model <m> --effort <e> --print-timeout <t>s --input-format text --output-format stream-json`（Prompt 经 `stdin` 输入），逐行解析 `step_update`（`step_type === 'agent_response'` 的 `text_delta`）与 `result`，经 `SLACK_EVENT` / SSE `assist_stream` 增量广播（兼容旧单行 JSON Mock）。
- **只读摘要与回复控制**：
  - `action: 'summarize'` 无需非空草稿，产出 3 条极简中文要点（争论点/现状/需拍板项）展示于上下文折叠卡，绝不覆写回复草稿箱；与草稿/翻译/润色共用主进程单实例 `activeController`，桌面端由 `SlackInboxView` 汇总 `isAnyAgyBusy` 实施双向互斥与准备期 `requestId` 取消保护。
  - 回复区内置 5 档语气预设（`default` / `concise` / `polite_decline` / `ask_details` / `pro_en`）；偏好字段 `slackAgyStylePrompt`（上限 1000 字）以被动指令安全包裹于 `<user_style_preference>` 注入 Prompt。

## 4. 消息生命周期、静音降噪、弹性 Snooze 与伴侣打磨

- **实时编辑与撤回同步（`listener.ts` + `store.ts` + `inbox-service.ts`）**：
  - `message_changed` 与 `message_deleted` 先经 `hasTodoByDedupKey` 过滤无关频道消息，命中后分别原地更新 `text`/`display_text`/`files_json`/`edited_at` 或置位 `is_deleted = 1` 并广播 `todos_updated`；`lastEventAt` 广播按 30s 节流，`reactTodo` 在事务内重读更新避免并发覆盖。
  - 服务端 `SlackInboxService` 对已撤回待办的 `replyTodo` 及指向主消息的 `reactTodo` 强制 fail-closed 拒绝，桌面与移动端同步渲染「原消息已在 Slack 中撤回」横幅并禁用交互；`listener.stopAndDrain()` 在应用退出时配合 2s 有界排空关闭。
- **静音、Bot 白名单与免打扰通知（`preferences.ts` + `filter.ts` + `window-tray.ts` + `SlackSettingsSection.tsx`）**：
  - 持久化 `slackMutedChannelIds`、`slackMutedChannelNames`、`slackMutedBotIds`、`slackAllowedBotIds`、`slackNotifyDmOnly`、`slackDndStart`、`slackDndEnd`（同时经 Companion `GET/PATCH /api/v1/slack/preferences` 与移动端互通；移动端静音操作严格 fail-closed 禁止吞错）。
  - `evaluateSlackMessage` 统一在实时监听与手动补拉过滤静音/屏蔽项；`WindowTrayController.showSlackNotification` 校验仅私信模式与支持跨午夜的 `isWithinDndWindow(start, end)`；消息头提供快捷「静音此频道」/「屏蔽此 Bot」入口。
- **弹性 Snooze、单通道 SSE 与伴侣打磨（`store.ts` + `mobile-companion.ts` + `MobileCompanionSettingsSection.tsx`）**：
  - `parseSnoozeUntil` 扩展 `today_18`（距今不足 5 分钟自动推至次日 18:00）与 `tomorrow_0930`，配合自定义时间选择与单定时器主动唤醒到期提醒。
  - 伴侣服务经 `resolveMacComputerName`（`scutil --get ComputerName`，1500ms 超时异步缓存，回退 `os.hostname()`）返回本地化 Mac 名称；移动端 Slack 收件箱/详情页生产态统一复用 `CompanionBridgeService.instance.slackEvents`（单条 `/api/v1/bridge/events` SSE 通道，不再另开 `/api/v1/slack/events`）；伴侣开关、QR 配对与单设备/全量吊销独立收拢至 `MobileCompanionSettingsSection.tsx`（统一经 `SpacefoldModal` 二次确认），`SlackSettingsSection.tsx` 仅保留单行快捷跳转卡片。
