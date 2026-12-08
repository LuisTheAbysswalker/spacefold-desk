# 需求验收契约：Spacefold Desk V1（Mac 个人工作指挥舱）

- **项目路径**：`<workspace>/spacefold-desk`（与 `<workspace>/remotedesk` 移动端仓库物理隔离，零影响）
- **形态**：macOS 独立桌面工作台（Electron + React + Strict TypeScript + Tailwind CSS）+ 顶部菜单栏常驻 Tray 图标（显示未读 Slack 待办数与 Tailnet 状态、点击或 `Cmd+Shift+S` 秒唤起，关闭主窗口隐藏到菜单栏，菜单栏菜单可彻底退出）

## 1. 视觉与交互规范（与 Spacefold 移动端 100% 同源）
- **双色极简主题**：默认「深空暗夜」（背景 `#07070A`、主卡 `#121217`、高光面 `#1C1C24`、边框 `#2B2B36`、月白主按钮 `#F4F4F7` 配墨黑字 `#0B0B0F`），支持一键切换「星昼浅色」（`#FAFAFC` / `#FFFFFF` / `#F2F2F6` / `#E3E3EB` / `#14141B`）与跟随系统。
- **语义点缀**：仅限状态语义色——翡翠绿 `#34D399`（在线/P2P 直连/已连接）、琥珀 `#F59E0B`（DERP 中继/延后/告警）、绯红 `#F43F5E`（错误/断开/危险）；**严禁出现任何紫色（`#6D4AFF` / `#7C5CFC` / `#8B6CF6`）**。
- **品牌元素**：复用 Spacefold 定制几何宇宙线性 SVG 图标集、动态虫洞星环 Brand Orb（尊重 `prefers-reduced-motion`）、等宽数字（`tabular-nums`）、黑曜玻璃悬浮 Toast 与 macOS `hiddenInset` 沉浸标题栏。

## 2. 核心功能模块（V1 闭环）
1. **Tailscale 替代（内置开源 `tailscaled` utun 虚拟网卡 + 过渡兼容）**
   - 内置开源 Go `tailscaled` + `tailscale` 编译脚本与守护进程管理器：支持一键安装/卸载 macOS `LaunchDaemon`（`/var/run/spacefold-tailscaled.sock`、`utun` 全局 `100.64.0.0/10` + MagicDNS），安装后可彻底卸载官方 `Tailscale.app` 而不丢失外部浏览器/终端直访 `100.x.x.x`。
   - 过渡期自动兼容本机已有 `Tailscale.app`，在设置页与顶栏清晰标示当前网络引擎（`Spacefold 内置守护` vs `系统 Tailscale`），支持登录、开关连接、全网节点星图、并发延迟测速（直连/中继胶囊）、复制 IP、自定义别名与默认 SSH 用户名持久化。
2. **RustDesk 接管（V1 统一监控与直连，为二期内置无界面核心预留边界）**
   - 实时监测本机 RustDesk 安装状态与后台被控服务运行态；从任意设备卡片一键发起 `rustdesk://<tailscale-ip>` 直连；支持每台设备的端口服务预设（直开 `http://<ip>:<port>` 或启动本地 SSH 穿透隧道）。
3. **内嵌多标签 SSH 终端（`xterm.js` + 真 macOS PTY）**
   - 一键从设备卡片开启嵌入式多标签 SSH 终端，复用 `~/.ssh/config` 与 `ssh-agent`，支持真实 `TIOCSWINSZ` 窗口缩放、字体缩放持久化、断线重连与快捷工具栏。
4. **Slack 实时待办收件箱（原生迁入主进程常驻托管）**
   - 严格对齐 `slack_inbox_architecture.md`：Electron 主进程内单实例 Socket Mode 监听（3 秒内同步 ACK + 1,000 条 `envelope_id` 去重环 + `refresh_requested` 200ms 快速重连 + 指数退避 + `powerMonitor.on('resume')` 与 15s/45s 休眠唤醒检测自动重连并增量补拉合并通知）。
   - 精准过滤规则（仅普通消息/`file_share`/`thread_broadcast`，排除自身与机器人，命中 1v1 DM 或边界正则 `@我`，归一化 `thread_ts`）；复用本地 SQLite WAL 库（先查 `dedup_key` 防自增跳号，读取事务内自动唤醒到期 `snoozed` 项）与 `~/.gemini/config/antigravity.env` 凭据。
   - 原生 Electron `Notification` 提醒（点击通知直接唤起窗口并定位到该待办）；检测是否与外部 `slack-inbox` 监听进程冲突。
   - UI 支持分组计数与筛选、按需加载线程/频道上下文、延后（`30m`/`1h`/`tomorrow`）、标完成/忽略、一键同步、内置自检 Doctor、快捷表态（👀/👍/✅，`already_reacted` 幂等）及编写回复。
   - **安全硬红线**：回复与点表情在 IPC 边界强制要求 `confirmed: true` 且仅由用户显式点击确认按钮触发，`chat.postMessage` 严禁自动重试（`retries: 0`），频道默认线程回复、私信主窗回复，**严禁向渲染进程或日志暴露任何 `SLACK_*` Token**。

## 3. 工程质量与验收标准
- 每个核心视图完备覆盖 **Loading / Empty / Error（含重试与诊断）/ Normal** 四态。
- 严格 TypeScript（零 `any`、零裸 `as`），主/渲染进程 IPC 统一经 Zod Schema 校验，互斥状态用判别联合类型 + `never` 穷尽检查。
- 统一设计原语组件（`GlassCard`、`StatusPill`、`CosmicIcon`、`SpacefoldButton`、`SpacefoldToast`、`EmptyErrorState`）按 `variant/size` 复用。
- 全量 `pnpm typecheck`、`pnpm test`、`pnpm build` 通过，且经跨模型 `strict-review` 达到 >= 90 分零 Blocker/Major。
