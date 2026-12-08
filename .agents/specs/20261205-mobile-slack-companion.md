# 需求验收契约：Spacefold Mobile 独立 Slack 收件箱 + AGY 联机

> **范围**：跨双仓协同 — Mac 服务端（`spacefold-desk`）+ 移动端独立一级模块（`remotedesk/flutter/lib/slack_inbox/`）

## 1. 产品与架构边界
- **移动端形态**：集成在 `remotedesk` 移动端内作为**独立模块与一级入口**（代码严格收敛在 `flutter/lib/slack_inbox/`，与远程桌面/设备控制解耦）；复用内置 `tsnet`（`TsnetService.ensureForward`）与 `AbyssPalette` 深空/浅色主题。
- **一级导航**：`mobile/pages/home_page.dart` 底部新增悬浮毛玻璃双 Tab 切换条（`设备星图` | `Slack 收件箱` 含待处理琥珀徽标），采用 `IndexedStack` 懒挂载保活（切 Tab 不丢草稿、不中断 AGY），保留既有 `home_btn_manual_connect` 与 `home_btn_settings`。
- **Mac 端联机开关**：默认关闭；入口位于 `SettingsView -> Slack 与 AGY` 新增的「移动端联机（Spacefold Mobile）」卡片。

## 2. 安全红线与配对契约（Fail-Closed）
- **仅绑定 Tailnet `100.64.0.0/10`**：开启时仅监听当前 Mac 的 Tailscale IPv4（默认端口 `19488`），无有效 `100.x` IP 一律 fail-closed 报错，严禁监听 `0.0.0.0` 或普通局域网地址；生产环境拒绝非 `100.64.0.0/10` 来源 IP。
- **一次性配对码 + 二维码**：用户点击「生成配对二维码」签发 6 位随机数字配对码（5 分钟有效、单次消费、连续失败 5 次自动作废并限流）；QR 载荷格式 `spacefold-pair://v1?host=<100.x.x.x>&port=<port>&code=<6位>&name=<macName>`，离线纯本地 SVG 渲染。
- **长效设备令牌**：`POST /api/v1/pair` 校验通过后签发 256-bit `deviceToken`，Mac 仅以 `0o600` 原子写入 SHA-256 哈希（不存明文），支持查看已配对设备列表、单台吊销及一键清空全部设备；吊销后移动端接口立返 `401` 并引导重新配对。
- **既有安全不变量跨端统一**：所有 Slack 写入经 Mac `SlackInboxService` 统一执行，强制 `confirmed: true`、发送 `retries: 0`、服务端按 `todoId` 互斥锁与 SQLite `BEGIN IMMEDIATE` 事务。

## 3. REST + SSE 协议（`/api/v1`）
- `POST /api/v1/pair` `{ code, deviceName }` -> `{ ok: true, deviceId, deviceToken, macName, protocolVersion: 1 }`
- 以下全部需 `Authorization: Bearer <deviceToken>`：
  - `GET /api/v1/health` -> `{ ok: true, macName, listenerState, agyConfig: { model, effort }, syncHours, counts }`
  - `GET /api/v1/slack/todos?status=...` | `GET /api/v1/slack/todos/:id/context`
  - `POST /api/v1/slack/todos/:id/status` `{ status, until? }` | `POST /api/v1/slack/sync` `{ hours? }`
  - `POST /api/v1/slack/todos/:id/reply` `{ text, sendToMainChannel, confirmed: true }`
  - `POST /api/v1/slack/todos/:id/react` `{ emoji, markDone, confirmed: true }`
  - `GET /api/v1/slack/reactions/frequent?forceRefresh=0|1` | `GET /api/v1/slack/mentions?forceRefresh=0|1`
  - `POST /api/v1/slack/assist` `{ todoId, action, draftText, contextMessages?, model?, effort? }` | `POST /api/v1/slack/assist/cancel`
  - `POST /api/v1/slack/agy-config` `{ model, effort }`
  - `GET /api/v1/slack/events`（SSE 推送 `todos_updated` / `listener_state` + 25s 心跳）

## 4. 移动端功能与四态验收
- **配对流**：支持摄像头扫码（复用 `qr_code_scanner`）与手动输入 `IP:端口 + 6位码`（自动推荐 `TsnetService` 在线 macOS 节点）；清晰覆盖未启动 `tsnet`、配对码过期/错误、Mac 未开联机、Token 失效四态。
- **完整收件箱闭环**：5 组筛选（待处理/已延后/已回复/已完成/已忽略）、按频道/按时间切换、下拉同步与 `6h/24h/3天/7天` 补拉、详情页真实头像 + mrkdwn 富文本 + 线程上下文按需展开、常用与自定义 Emoji 回应（含回应后完成）、分诊（标完成/延后 30m/1h/明天/忽略/恢复 + 撤销）、AGY 拟草稿/转英语/转中文/润色/停止/撤销改写 + 模型与思考深度选择、`@提及` 候选自动补全编码、线程/频道主窗口投递切换与紧凑纸飞机人工确认发送。
