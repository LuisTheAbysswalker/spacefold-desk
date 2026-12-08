# 验收契约：Spacefold 全栈 Phase 1–3 跨仓加固与体验升级

> 覆盖双仓：`<workspace>/spacefold-desk`（桌面端）与 `<workspace>/remotedesk`（移动端）。
> 参考审计依据：`<artifacts>/full_project_deep_review.md`。

## 一、必须达标的 7 项 P0（零妥协）
1. **[桌面安全] LaunchDaemon 属主锁死**：`rustdesk.ts` `ditto` 后递归 `chown -R root:wheel && chmod -R go-w` 锁死 `SpacefoldHost.app` 及父目录；`tailscale.ts` 锁死 `bin` 与父目录属主。
2. **[桌面稳定] 流 `'error'` 常驻监听**：`mobile-drop-store.ts` `createWriteStream` 与 `ssh-pty.ts` `child.stdin` 创建后立即挂常驻 `'error'` 监听防主进程崩溃。
3. **[移动性能] Shader 缓存 + 按 Tab 暂停 + 去实时模糊**：`AbyssAmbientBackground` 与 `SpacefoldSpinner` 在 `State` 缓存并 `dispose` `FragmentShader`，背景限帧 ~25–30fps，`HomePage` 仅在设备 Tab (`_mobilePrimaryTab == 0`) 驱动动画，底部导航栏去动态背景上的 `BackdropFilter(18)` 改为半透明磨砂实色。
4. **[移动安全] Android Keystore 无感迁移 + 禁 Auto Backup + 原子写**：新增纯 Kotlin `SecretVaultChannel.kt`（AES-256-GCM / `AndroidKeyStore`，零新第三方依赖），升级启动自动将 `sshPrivateKeyPem` 与 `deviceToken` 迁入加密存储并清除 JSON 明文；`AndroidManifest.xml` 加 `android:allowBackup="false"`；`AllInOneStore.save()` 改串行写队列 + `.tmp` 原子 `rename`。
5. **[移动功能] 取消死锁修复**：`MobileUpdateService.cancelDownload()` 与 `CompanionBridgeService.sendFileDrop()` 取消时必须先 `completeError(cancelled)` 再 `cancel()` 订阅并释放句柄/清理 `.part`。
6. **[移动性能] 消除 Slack 逐字击键风暴**：`SlackCompanionStore` 拆分 `pairingListenable` 与 `draftsListenable`，草稿输入不再触发 `HomePage` 调 `GET /agy/status` 或四树重建；本地落盘防抖 450ms（`dispose` flush）并移除每次 `Process.run('chmod')`。
7. **[移动功能] AGY 设置页不覆写流式状态**：`_AgySessionSettingsSheet` 仅回传配置增量（`modelId`/`modeId`/`alwaysAllowInSession`），合并到最新实时 `_detail`。

## 二、Phase 2–3 核心 P1 与跨端契约
### 桌面端 (`spacefold-desk`)
- **安全与关闭**：`app.isPackaged` 时忽略 `VITE_DEV_SERVER_URL`/`SPACEFOLD_DEV_URL`；`index.html` 去除 `'unsafe-inline'` 脚本并配 `setPermissionRequestHandler`；`resolveAndValidateCwd` 强制 `isPathInsideRoot(homeReal)` 403；伴侣 HTTP 拒绝带浏览器 `Origin`/`Sec-Fetch-Site` 或非法 `Host`；`before-quit` 有界异步排空关闭（2s 上限）与 `listener.stopAndDrain()`。
- **性能与后端修复**：剪贴板轮询用廉价变化检测门控并缓存 PNG 快照；`agy-desktop-history.ts` 去 `?immutable=1`（改 `mode=ro` + WAL 感知快照）、异步 mtime 缓存 annotations、按 ID 查 FTS、支持 `workspace` 查询参数；SSE 写缓冲 >512KB 自动踢出 + 单共享心跳 + `setKeepAlive(true, 15_000)` + 端点通道过滤避免重复推 AGY token 到 `/slack/events`；`agy-acp-bridge` 修复 `session/load` 失败保护/超时 `session/cancel`/`closeSession` tombstone + 有界缓存与 `discoverWorkspaces` 20s TTL；Slack `listener.ts` 查库存在前不调富化/写事务 + SQLite 索引 + Snooze 定时唤醒 + `reactTodo` 事务内重读；新增 `GET /api/v1/slack/todos/:id`；`PreferencesStore` 逐字段恢复 + 损坏备份；`stream.once('open')` 与 HTTP `Range 206`。
- **桌面前端 & 移动 AGY 监控**：`MobileBridgePopover` 集成「移动 AGY 活跃会话」区块（实时状态、一键批准/拒绝权限、中止会话）并限高 `max-h-[calc(100vh-64px)]`；定义 `.sf-input` 令牌；`useDismissableLayer` 守卫中文 IME `Escape`；`SpacefoldAmbientCanvas` 噪点剪枝 + Terminal 活跃冻结 + `blurFrozen` 主题重绘；`App.tsx` 顶层 `React.memo`、`React.lazy`（Slack/Settings）、监听 `companion_status_changed`/`preferences_updated`/`tunnels_updated`/`onAgyEvent`；修复 `useSlackComposer` 取消竞态与 `SlackSettingsSection` 错误捕获；修正辅助功能指引并补移动窗口控制权限卡；修复 `XtermPane` 3× resize 与 ARIA。

### 移动端 (`remotedesk`)
- **安全与生命周期**：无内置 `tsnet` 时仅当原生检测到系统 Tailscale VPN 放行，否则 fail-closed；SSH TOFU 主机指纹校验与变更拦截；移除生产 `DEBUG_BOOT_COMPLETED` 与误杀 `SlackKeepAliveService`；修复 `RemotePage.dispose()` 异步乱序撕裂、`TsnetMethodChannel` 泄漏、3 处漏 `result.success(null)` 与 **浅色主题退出远控状态栏变白隐身**。
- **性能与单通道 SSE**：`sendFileDrop` 改 `req.addStream` 流式背压；图片编解码进 `Isolate.run` + `cacheWidth`；去 `build()` 同步 `existsSync()`；`CompanionBridgeService` 接入前后台暂停并向 Slack 复用单一 `/api/v1/bridge/events` 连接；放大镜 `listen: false` + `CustomPainter(repaint: ...)`；AGY 流式 delta 60ms 合并 + `AgyMarkdownView` AST 缓存 + `SelectionArea` + 一键复制。
- **功能与体验打磨**：多 Mac 切换按 `host:port:deviceId` 重连 SSE/清缓存/按 Mac ID 隔离草稿；AGY 断网重连与切回前台自动静默回补状态；Slack 静音频道/机器人 fail-closed；`SlackTodoStatus.all` 消除 5 连轮询并修复非待办通知深链；AGY 权限 404 自刷新、Fork 确认弹窗（首句/模型/模式）、聊天顶栏显当前模型·深度、选图 2048px 压缩 + 魔数校验；**「初始模式」升级为带简短中文说明的「权限模式」**；横屏单屏 Mac 恢复 Peer 延迟/画质胶囊；竖屏 HUD 避让底缘 >=20dp；360dp SSH AppBar/Drop 弹键盘/热区 >=44–48dp 打磨。

## 三、跨作者固定接口契约（严禁擅自更改签名）
1. **Desktop Preload IPC (`src/shared/types.ts` & `src/preload/index.ts`)**：
   - `getAgyStatus: () => Promise<AgyStatus>`
   - `listAgySessions: () => Promise<AgySessionSummary[]>`
   - `cancelAgySession: (sessionId: string) => Promise<ActionResult>`
   - `respondAgyPermission: (input: { sessionId: string; permissionId: string; decision: AgyPermissionDecision }) => Promise<ActionResult>`
   - `onAgyEvent: (listener: (event: AgyPushEvent) => void) => () => void`
   - `MobileBridgePushEvent` 新增 `{ type: 'companion_status_changed'; connectedClients: number; running: boolean }` 与 `{ type: 'preferences_updated' }` 与 `{ type: 'tunnels_updated' }`。
2. **Mobile Keystore Vault (`flutter/lib/all_in_one/secret_vault.dart`)**：
   - `class SecretVault { static final SecretVault instance = SecretVault(); Future<String?> read(String key); Future<void> write(String key, String value); Future<void> delete(String key); }`（非 Android 或测试环境透明降级内存表，支持单测注入）。
3. **Mobile Shared SSE (`flutter/lib/all_in_one/companion_bridge_service.dart`)**：
   - `Stream<AgySseRawEvent> get slackEvents`（或复用同一 `RawSseEvent` 类型：`type` + `payload` Map，转发 `listener_state` / `todos_updated` / `assist_stream` / `draft_updated`）。
   - `void setForeground(bool foreground, {required bool keepAliveEnabled})`
   - `Future<void> syncPairingIdentity(String? identityKey)`（身份变更自动拆旧建新 SSE）。
4. **Mobile Pairing Listenable (`flutter/lib/slack_inbox/slack_companion_store.dart`)**：
   - `ValueListenable<PairedMacConfig?> get pairingListenable`
   - `ValueListenable<int> get draftsRevisionListenable`
