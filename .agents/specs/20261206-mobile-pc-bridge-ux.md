# 需求验收契约：Spacefold 双端远程交互增强（剪贴板 / 快输 / 切窗 / 随手传）

## 1. 目标与范围
基于现有 Tailnet-only `MobileCompanionServer`（`/api/v1/*` + Bearer Token + SSE）与 `RemotePage` / `MobileRemoteHud`，一次性打通 4 项高频跨端体验：
1. **双端剪贴板与传图提速**：远程会话内文字剪贴板双向自动同步（带一键开关 + 防回环）；选图直写 Mac 剪贴板并自动触发 `⌘V` 粘贴（支持开关）；未配对时自动降级既有 SSH 路径。
2. **远程「快输 / 语音发 Prompt」**：提升至远程 HUD 一级条，弹出紧凑悬浮输入条（兼容系统输入法与语音转文字），支持「发送（`⌘V`）」「发送↵（`⌘V`+`↵`）」「一键传图」及可持久化常用 Prompt 胶囊。
3. **Mac「窗口速切」**：提升至远程 HUD 一级条，免权限列出 Mac 运行中 GUI App（授辅助功能后展示具体窗口标题），一键置前聚焦，支持「适屏居中（mobile-compact）」与「最大化」快捷布局；无辅助功能权限时诚实提示且聚焦仍生效。
4. **PC ↔ 手机双向「随手传 / Drop」+ Android 系统分享**：
   - **Mac 端**：`Spacefold Desk` 顶栏新增极简「传手机」胶囊弹出 `.sf-popover`（支持拖放/选文件、一键发当前剪贴板文字/图、输入文本/链接发送、历史记录与删除/Finder 定位），系统托盘菜单新增快捷发送项；接收手机发来的文件自动落入 `~/Downloads/Spacefold/` 并弹系统通知（可点击在 Finder 中显示），URL 校验后直接打开。
   - **手机端**：首页顶栏新增「随手传」入口（带未读徽标），收到 Mac 投送通过 SSE 实时提示；文本/链接一键复制或打开；`<=15MB` 文件/图支持一键下载保存至 `Download/Spacefold/` 并复用 `RemoteDownloadHelper` 自动打开，大文件手动点下载（带取消与 SHA-256 校验）。Android 注册 `ACTION_SEND` / `ACTION_SEND_MULTIPLE`，从微信/相册/浏览器分享到 Spacefold 弹出「发送到 Mac」确认抽屉。

## 2. 跨仓协议单点真相（`/api/v1/bridge/*`，全部要求 Bearer Token）
- **SSE 通道**：统一广播在 `GET /api/v1/slack/events` 与 `GET /api/v1/bridge/events`（兼容既有 Slack 订阅与未配 Slack 的纯 Bridge 订阅）。新增事件：
  - `clipboard_changed`: `{ type, kind: 'text'|'image'|'empty', rev, updatedAt, source: 'mac'|'mobile', text?, textLength?, imageBytes? }`（仅当有 SSE 客户端在线时 1s 轮询 Electron `clipboard`，同 `rev` 不回环）
  - `drop_created`: `{ type, item: MobileDropItem }`
  - `drop_deleted`: `{ type, id }`
- **剪贴板**：
  - `GET /api/v1/bridge/clipboard` → `{ kind, rev, updatedAt, text?, textLength?, imageMime?, imageBytes? }`
  - `GET /api/v1/bridge/clipboard/image` → `image/png` 二进制（头含 `X-Clipboard-Rev`）
  - `POST /api/v1/bridge/clipboard/text` → `{ text (<=256KB) }` → `{ ok, rev, updatedAt }`
  - `POST /api/v1/bridge/clipboard/image` → raw `image/png|jpeg|webp`（`<=16MB`）→ `{ ok, rev, bytes, width, height }`
- **窗口速切**：
  - `GET /api/v1/bridge/windows` → `{ apps: [{ pid, bundleId, appName, windowTitle, isActive, isHidden }], accessibilityGranted }`
  - `POST /api/v1/bridge/windows/focus` → `{ bundleId?, pid?, appName?, windowTitle?, layout?: 'none'|'mobile-compact'|'maximize' }` → `{ ok, focused, layoutApplied, accessibilityRequired }`
- **随手传 Drop**：
  - `MobileDropItem`: `{ id, direction: 'mac_to_mobile'|'mobile_to_mac', kind: 'text'|'url'|'image'|'file', title, text?, fileName?, mime?, size?, sha256?, savedPath?, createdAt }`
  - `GET /api/v1/bridge/drops` → `{ items }`
  - `POST /api/v1/bridge/drops` → JSON `{ kind: 'text'|'url', text, action: 'clipboard'|'open_url'|'inbox' }` → `{ ok, item }`
  - `POST /api/v1/bridge/drops/file` → raw binary（`<=100MB`，头 `X-File-Name` URI 编码、`X-Drop-Action: 'save'|'clipboard'`、`Content-Type`）→ `{ ok, item }`
  - `GET/HEAD /api/v1/bridge/drops/:id/file` → 流式下载（`Content-Length`、`X-File-Sha256`、`Content-Disposition`）
  - `DELETE /api/v1/bridge/drops/:id` → 删除记录与本地暂存文件

## 3. 复用与工程红线（必查）
- **复用既有组件**：
  - `spacefold-desk`：复用 `SpacefoldButton`、`CosmicIcon`、`StatusPill`、`EmptyErrorState`、`useDismissableLayer`、`.sf-popover`、`validateExternalUrl`、`handleTrustedIpc`、`mobile-update-store.ts` 同级 `realpath` 路径安全守卫。**严禁**在 `GlassCard` 或 `.sf-popover` 内叠加 `backdrop-blur`，**严禁**无 `<alpha-value>` 的 `var(--sf-*)` 拼 `/NN`，**严禁** `any`/裸 `as`。
  - `remotedesk`：复用 `SlackCompanionStore` 已配对凭证与 `TsnetService.ensureForward`（禁止另建配对体系）、`RemoteDownloadHelper`（保存至 `Download/Spacefold/` 与自动打开）、`AbyssPalette` 黑曜/瓷白极简单色（零紫色回归）。弹窗内 `TextEditingController` 必须托管在弹窗内部 `StatefulWidget.dispose()`。
- **四态与安全**：所有异步面板具备 Loading（防连点）/ Empty / Unpaired / Error（可重试）四态；所有外部调用禁用 shell 字符串拼接（只用 `execFile` 参数数组）；文件流写盘设严格上限并校验 SHA-256 与 `realpath` 边界；严禁遗留 `/Users/<username>` 硬编码路径。
