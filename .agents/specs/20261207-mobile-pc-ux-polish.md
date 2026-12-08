# 需求验收契约：Spacefold 双端交互体验收口（Wave 2 — 6 项全量优化）

## 1. 交付范围（6 项）
1. **手机后台随手传通知 + Mac 全局热键**：
   - Mac 端 `src/main/index.ts` 注册全局热键（默认 `CommandOrControl+Shift+D`，支持偏好 `sendClipboardShortcut`），一键把当前 Mac 剪贴板（文字/URL/图片）发给手机并弹轻提示。
   - 手机端复用 `SlackNotificationChannel.kt` + `SlackNotificationBridge`（禁止新建重复通道）新增 `mobile_drop_alerts` 渠道、`showDropNotification` / `getInitialDropId` / `onDropNotificationTap`；后台或非当前页收到 Mac 投送时弹 Android 系统通知（点击直达 `MobileDropSheet`）；在 `RemotePage` 前台收到 Mac 投送时弹可点击的顶部轻量提示条（一键打开深色 `MobileDropSheet`）。
2. **快输无损保留原剪贴板 + 长按直发 + 最近历史 + 多机防错推**：
   - **多机防错推**：移动端新增 `CompanionBridgeService.isPairedWithPeer(TailnetNode? peer)`（比对 `peer.primaryIPv4 == pairedMac.host`）；`RemotePage` 全部伴侣调用（剪贴板自动同步、快输、传图、切窗、系统保活）严格校验当前远程设备就是已配对 Mac，否则自动降级至该设备自身通道，绝不误推到主 Mac。
   - **无损剪贴板**：`POST /api/v1/bridge/clipboard/text` 支持可选 `restorePreviousAfterMs`（`0..3000`，快输传 `450`）；Mac 端快照写前剪贴板并在延时后**仅当当前 `rev` 仍等于该次快输 `rev`** 时静默还原，不触发 SSE 回环。
   - **快输增强**：`RemoteQuickInputBar` 支持 Prompt 胶囊「单击填入 / 长按直接发送并回车」；持久化最近 5 条发送历史（`recentQuickInputs`）支持一键回填。
3. **远程 HUD 一级条精简不拥挤 + 自定义置顶**：
   - `AllInOneStore` 持久化 `hudPinnedActions`（默认 6 项：`quick_input`, `keyboard`, `window_switcher`, `rotate`, `touch_mode`, `magnifier`），配 `更多` + `收起` 在 390dp 竖屏一屏全显零横滑；「更多」面板顶部保留「快捷键 / 放大 / 拖拽」快捷入口并支持一键勾选自定义主控条按钮。`MobileRemoteHud` 在 `pinnedActions == null` 时保持旧默认以兼容存量测试。
4. **Mac「手机联机」独立一级设置页**：
   - `SettingsView.tsx` 拆出独立 `'mobile'` 分区（`MobileCompanionSettingsSection.tsx`），将伴侣开关、Tailnet 地址、配对二维码、已配对设备管理、全局热键 `⌘⇧D` 提示及防休眠态从 `SlackSettingsSection.tsx` 干净迁出（禁止两处重复保留）；`MobileBridgePopover` 未配对引导直达 `'mobile'` 分区；手机 `settings_page.dart` 明确标注「Mac 联机配对」覆盖全桥接能力。
5. **5G 切后台无感重连 + Mac 电量/防休眠进伴侣通道**：
   - Mac 新增 `mac-power-control.ts`（`pmset -g batt` 电量 + Electron `powerSaveBlocker.start('prevent-display-sleep')` 定时防休眠 + `caffeinate -u -t 2` 瞬时亮屏），暴露 `/api/v1/bridge/system`、`POST /api/v1/bridge/system/keep-awake`、`POST /api/v1/bridge/system/wake-display`（Bearer 鉴权）。
   - 手机 `RemotePage` 切回前台时自动检测断连/后台超 8 秒或画面挂起并触发非阻塞自动重连条（可一键立即重连）；左上角设备胶囊菜单 &「更多」直显 Mac 电量、一键「防休眠 2h / 取消」与「唤醒亮屏」。
6. **「手机视野分辨率预设」一键切换 + 断开自动还原**：
   - 新增纯工具 `mobile_display_preset.dart` 从 Mac 上报的 `resolutions` 选出最适手机阅读的紧凑清晰分辨率；`RemotePage` 切换前记录原分辨率，关闭开关或退出/断开远程会话时自动调用 `sessionChangeResolution` 还原（持久化开关 `autoRestoreDisplayResolution` 默认开启）。

## 2. 复用与工程红线
- 严禁重复造轮子（复用 `SlackNotificationChannel`、`SpacefoldButton`、`CosmicIcon`、`StatusPill`、`EmptyErrorState`、`useDismissableLayer`、`.sf-popover`、`AbyssPalette` 单色规范）。
- 严格遵守 `spacefold-desk/.agents/wiki/PITFALLS.md` 全 20 条（零嵌套 `backdrop-blur`、零非法 Tailwind `/NN`、零 `any`/裸 `as`、零 shell 拼接、弹窗 `TextEditingController` 托管在内部 `State.dispose()`、快输浮层保持事件隔离、`clearPendingShare` 按 `shareId` 清理）。
- 严禁硬编码 `/Users/<username>`；严禁在 Worker 内执行 `git commit`。
