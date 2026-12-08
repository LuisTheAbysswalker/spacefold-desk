# Spacefold Desk 架构与知识图谱总索引（Wiki Index）

> **仓库**：`spacefold-desk`（Electron 35 + React 19 + Strict TypeScript 5.9 + Tailwind CSS 3 + WebGL2 + Node 22 `node:sqlite`）
> **双层结构**：`_generated/` 由 `scan_ts_graph.mjs` 确定性 AST 生成（禁止手改）；其余文档为增量维护的架构语义层。

## 1. 结构与复用必查索引

- [组件变体与工具索引](./_generated/COMPONENT_INDEX.md) — **44 个组件/Shader 导出、9 处自定义 Hooks 与 39 个共享工具模块，新建 UI 前必查**
- [模块依赖图谱与爆炸半径](./_generated/MODULE_GRAPH.md) — **110 个 TS/TSX 文件拓扑与核心 Hub Fan-In 榜单**
- [离线交互式可视化看板](./_generated/graph-viewer.html) — **浏览器打开：L1 模块拓扑 / L2 单文件爆炸半径 / L3 组件变体库**
- [机器可读符号图谱](./_generated/graph.json) — `jq -r '.importedBy["<file>"][]?' .agents/wiki/_generated/graph.json` 秒查影响面
- [系统技术约定与设计模式](./SYSTEM_PATTERNS.md) — **三端 IPC 单点真相与 Zod 边界、`MainServiceContainer`、Tailscale/RustDesk 双引擎、Slack 与 Mobile Bridge（无损剪贴板/全局热键/窗口速切/随手传 Drop/Mac 电量防休眠）及 Mobile Antigravity（ACP 交互桥接/无锁桌面历史/单 SSE 复用）跨端伴侣架构、WebGL2 Shader 生命周期与渲染层复用体系**
- [Slack 全链路与 AGY/移动端伴侣域词条](./domains/slack-inbox.md) — **服务端安全图片代理、表情切换、本地搜索/批量清理、跨端草稿、AGY 流式输出/摘要/风格记忆、消息生命周期与静音/DND 规则**
- [高频踩坑与错题本](./PITFALLS.md) — **编码与 Review 返修机制根因防重犯（严控 <= 30 条）**

## 2. 目录分层与核心职责速览

| 目录 / 入口 | 职责边界 | 核心文件 |
| :--- | :--- | :--- |
| `src/shared/` | 主/预加载/渲染三端唯一契约（Zod Schema、判别联合、`SpacefoldDeskApi`、IPC 通道常量、通用常量与 Slack 富文本/Emoji 工具） | `types.ts`（Fan-In: 64）, `constants.ts`（12）, `ipc-channels.ts`（9）, `slack-emoji.ts`（9）, `slack-rich-text.ts` |
| `src/main/` | Electron 主进程薄入口（全局快捷键 `Cmd+Shift+S` 与 `sendClipboardShortcut` 默认 `Cmd+Shift+D`）、中央服务容器（`MainServiceContainer`）、窗口/托盘/DND 与仅私信通知过滤及导航安全门禁控制器、来源校验与模块化 IPC 路由 | `index.ts`, `bootstrap.ts`, `window-tray.ts`, `tray-icon.ts`, `ipc/origin-guard.ts`（Fan-In: 8）, `ipc/{tailscale,rustdesk,ssh,slack,mobile-companion,preferences}.ts` |
| `src/main/services/` | 系统级守护与本地基础设施（Tailscale utun/CLI 与 Singleflight 微缓存、内置 RustDesk 双引擎与 `:21118` 探测、SSH PTY 代际隔离/批合并与隧道、AGY `stream-json` 流式辅助与 3 点摘要/语气/风格记忆、官方 `agy acp --stdio` 远程交互会话桥接、无锁只读桌面 `~/.gemini/antigravity` 历史检索与上下文 Fork、Tailnet 移动端伴侣 `/api/v1/{slack,bridge,agy}/*` 与 Mobile Bridge 双向无损剪贴板/Mac 窗口速切/随手传 Drop/Mac 电量防休眠与亮屏控制、偏好原子存储、资源路径探测、输入校验） | `tailscale.ts`, `rustdesk.ts`, `ssh-pty.ts`, `agy-assist.ts`, `agy-acp-bridge.ts`, `agy-desktop-history.ts`, `mobile-companion.ts`, `mobile-drop-store.ts`, `mac-window-control.ts`, `mac-power-control.ts`, `preferences.ts`, `resource-paths.ts`, `net-validation.ts` |
| `src/main/slack/` | 原生主进程 Slack 待办引擎（应用服务层/防重发锁/已撤回 fail-closed 拦截/安全图片代理缓存、单实例 Socket Mode 重连补拉与 `message_changed`/`message_deleted` 生命周期、SQLite WAL `todo_drafts` 与无损迁移/水位线/弹性 Snooze、静音/Bot 过滤、门面 + 模块化 Web API 子域与 `files.ts` 白名单） | `inbox-service.ts`, `listener.ts`, `store.ts`, `filter.ts`, `files.ts`, `env.ts`, `api.ts`, `api/{http-client,schemas,directory,reactions,sync-engine,doctor}.ts` |
| `src/preload/` | 受控 `contextBridge` 桥接（引用 `src/shared/ipc-channels.ts`，暴露 `window.spacefoldDesk`，`onSshEvent`/`onMobileBridgeEvent`/`onSlackEvent`/`onAgyEvent` 全部单例多路分发与单次 Zod 校验、Electron 35 `webUtils.getPathForFile` 拖放路径解析与窗口拖放导航拦截） | `src/preload/index.ts` |
| `src/renderer/components/ui/` | 液态黑曜/瓷白极简统一设计原语（11 个可复用 UI 原语含 WebGL2 3D 虫洞背景/共享涡旋球/跃迁遮罩/进度条 + 37 枚几何线性 SVG 含 `sparkle`/`clipboard`/`fileUpload`） | `index.ts`（Fan-In: 29）, `SpacefoldAmbientCanvas.tsx`, `SpacefoldOrb.tsx`, `SpacefoldPortalTransition.tsx`, `SpacefoldProgressBar.tsx`, `CosmicIcon.tsx`, `GlassCard.tsx`, `SpacefoldButton.tsx`, `StatusPill.tsx`, `EmptyErrorState.tsx`, `SpacefoldModal.tsx`, `SpacefoldToast.tsx` |
| `src/renderer/hooks/` | 顶层应用状态与引擎控制 Hooks（从 `App.tsx` 拆解） | `useSystemEngines.ts`, `useSshSessions.ts`, `useToastStack.ts` |
| `src/renderer/lib/` & `styles/` | 穷尽检查、桥接降级、WebGL2 封装与共享 Orb 渲染器、快捷键格式化、主题/减动效与通用交互 Hooks（含 IME 守卫）、离线 ISO 18004 SVG QR 编码、诊断缓存、柔化黑曜/瓷白双色玻璃令牌 | `exhaustive.ts`（24）, `bridge.ts`（22）, `shortcuts.ts`（4）, `webgl.ts`, `orb-renderer.ts`, `qr-svg.ts`, `theme.ts`, `useLocalStorageFlag.ts`, `useDismissableLayer.ts`, `slack-doctor-cache.ts`, `tokens.css`, `index.css` |
| `src/renderer/features/bridge/` | Mac 顶栏「传手机」弹出面板（拖放文件/选文件/一键发当前剪贴板含 `⌘⇧D` 热键提示/文字 URL 投送、收发历史四态与实时未读徽标、紧凑「移动端 AGY 活跃会话」实时监控与快捷审批/中止、一键直达 `'mobile'` 设置分区、限高内部滚动与常驻父层 `ref` 互斥锁） | `MobileBridgePopover.tsx` |
| `src/renderer/features/slack/` | Slack 待办收件箱编排层（AGY 摘要/拟草稿双向互斥、搜索/来源筛选/频道批量清理撤销）、数据/动作/跨端草稿 Hooks、拆解子组件（含内联附件与全屏 Lightbox）与跨视图复用控件 | `SlackInboxView.tsx`, `hooks/{useSlackInboxData,useSlackInboxActions,useSlackComposer}.ts`, `SlackInboxTopBar.tsx`, `SlackTodoSidebar.tsx`, `SlackEmptyPane.tsx`, `SlackMessageThread.tsx`, `SlackAttachments.tsx`, `SlackReactionBar.tsx`, `SlackReplyComposer.tsx`, `SlackFormattingToolbar.tsx`, `SlackComposerPopovers.tsx`, `SlackEmojiPickerPopover.tsx`, `SlackAvatar.tsx`, `SlackDoctorPanel.tsx`, `AgyModelEffortPicker.tsx`, `SlackSyncHoursControl.tsx`, `slack-{ui-utils,mentions,mrkdwn}.ts(x)` |
| `src/renderer/features/settings/` | 分区设置页壳层与 5 个独立设置区块（`general / network / remote / mobile / slack`）：`MobileCompanionSettingsSection` 独立承接移动端 Tailnet 伴侣开关、离线 QR/6 位配对、设备吊销二次确认、全局剪贴板热键与 Mac 电量/防休眠/亮屏控制；`SlackSettingsSection` 专注 Slack/AGY/静音/DND 配置并仅保留轻量跳转卡片直达 `'mobile'` | `SettingsView.tsx`, `sections/{GeneralSettingsSection,NetworkSettingsSection,RemoteSettingsSection,MobileCompanionSettingsSection,SlackSettingsSection}.tsx` |
| `src/renderer/features/{devices,terminal}/` | 设备星图与 `:21118` 态、端口映射/设备配置弹窗、按需懒加载内嵌 SSH 终端工作区（已对齐 Slack 顶栏 + 可折叠左栏 + 无边框空态架构） | `DevicesView.tsx`, `PeerConfigModal.tsx`, `PortForwardModal.tsx`, `TerminalWorkspace.tsx`（`React.lazy`）, `XtermPane.tsx` |
| `remotedesk/flutter/lib/{slack_inbox,all_in_one,agy_mobile}/`（跨仓配套） | 移动端 Spacefold/RemoteDesk 配套模块：经 Tailnet 对接 `MobileCompanionServer` `/api/v1` REST + 单通道 `/api/v1/bridge/events` SSE 多路复用（统一承载 Bridge/Slack/AGY 事件），覆盖 Android Keystore 加密存储（`SecretVault` / `SecretVaultChannel.kt`）、CGNAT 无 VPN fail-closed、SSH TOFU 指纹校验、3 Tab 胶囊栏（`设备`/`收件箱`/`AGY`）、Slack 待办收件箱、Mobile Bridge（`isPairedWithPeer` 多机防错推、无损快输与历史胶囊、Mac 电量/防休眠/亮屏、手机视野分辨率预设与断连自动还原、可自定义置顶 HUD、Mac 窗口速切、随手传 Drop、后台通知直达与 Android `ACTION_SEND` 系统分享接管）及 Mobile Antigravity（互动会话/桌面只读历史、纯 Dart 单色 Markdown、思考/工具胶囊、4 键原生权限审批、图文对话、上下文续聊 Fork 与 Android `agy_alerts` 通知直达） | `slack_inbox/slack_*`, `all_in_one/{secret_vault,companion_bridge_service,all_in_one_store,tsnet_service,ssh_session_helper,spacefold_icons,mobile_display_preset,remote_quick_input_bar,remote_window_switcher_sheet,mobile_drop_sheet,mobile_remote_hud}.dart`, `agy_mobile/{agy_models,agy_companion_client,agy_markdown_view,agy_home_tab,agy_chat_page}.dart`, `mobile/pages/{remote_page,home_page,settings_page}.dart`, Android `MainActivity.kt` (`incoming_share`) / `SecretVaultChannel.kt` / `SlackNotificationChannel.kt` (`mobile_drop_alerts` / `agy_alerts`) |
| `scripts/` & `resources/` | 内置 `tailscaled` 编译脚本、无损 RustDesk 运行时封装脚本、独立 `.app` 组装脚本、PTY Python 辅助脚本与开发启动器 | `scripts/build-tailscaled.sh`, `scripts/prepare-rustdesk-runtime.sh`, `scripts/package-mac-app.sh`, `scripts/pty_helper.py`, `scripts/dev.ts` |

## 3. 常用验证与构建命令

```bash
pnpm typecheck                        # tsc --noEmit（strict + noUncheckedIndexedAccess，零 any/裸 as/@ts-ignore）
pnpm test                             # vitest run（main + renderer 全量行为单测，jsdom canvas 已静默 stub）
pnpm build                            # esbuild 主进程/Preload CJS + Vite 拆包构建（vendor-xterm / vendor-react）
./scripts/build-tailscaled.sh         # 编译 resources/bin/spacefold-tailscaled 与 spacefold-tailscale
./scripts/prepare-rustdesk-runtime.sh # 无损封装签名版 resources/runtime/SpacefoldHost.app（支持 --from-source）
./scripts/package-mac-app.sh          # 组装含双内置引擎的独立 dist-app/Spacefold Desk.app
```
