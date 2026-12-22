<p align="center">
  <b>Spacefold Desk</b> — macOS Personal Command Center &amp; Companion Host
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Platform-macOS%20arm64-14141B?style=flat-square" alt="macOS arm64">
  <img src="https://img.shields.io/badge/Stack-Electron%2035%20%2B%20React%2019%20%2B%20TS%20%2B%20WebGL2-14141B?style=flat-square" alt="Electron + React + TS + WebGL2">
  <img src="https://img.shields.io/badge/Companion-Spacefold%20Mobile-14141B?style=flat-square" alt="Spacefold Mobile Companion">
  <img src="https://img.shields.io/badge/Host-RustDesk%201.5.5-14141B?style=flat-square" alt="Embedded SpacefoldHost 1.5.5">
</p>

**Spacefold Desk** 是面向 macOS 的一体化个人桌面控制中心，也是移动端 **[Spacefold](https://github.com/LuisTheAbysswalker/spacefold)** 的**桌面伴侣驱动端**。

它把 **内置 Tailscale `utun` 守护引擎、无损封装的 RustDesk 远控宿主（`SpacefoldHost.app`）、嵌入式 SSH PTY 终端与端口隧道、原生 Slack 待办收件箱、多仓项目维护看板（Maintenance Board + Open API / MCP）、原生 Agent IM 与情报雷达客户端，以及仅监听 Tailnet 的 Mobile Companion 伴侣服务** 融合在一个液态黑曜 / 瓷白双色 WebGL2 应用中。

---

## 三端协同：Spacefold Desk ↔ Spacefold Mobile ↔ Local IM Agent

| 仓库 / 组件 | 角色 | 职责 |
| :--- | :--- | :--- |
| **[Spacefold Desk](https://github.com/LuisTheAbysswalker/spacefold-desk)**（本仓库 · macOS） | 桌面控制中心 & **移动端伴侣驱动端** | 托管 Mac 端内置 `tailscaled` + `SpacefoldHost.app`、运行 Slack Socket Mode 待办引擎、项目维护看板与本地 Open API / MCP（`:19489`）、桥接本机 Antigravity CLI（`agy acp`）与 `local-im-agent`，并通过 Tailnet（`100.64.0.0/10`）暴露加密配对的 `/api/v1` 伴侣服务与统一 SSE 推送（`:19488`）。 |
| **[Spacefold](https://github.com/LuisTheAbysswalker/spacefold)**（移动端 · Android / iOS） | 随身口袋终端 | 通过内嵌 `tsnet`（零系统 VPN）直连 Mac 端，承载 Android 零拷贝 120Hz 硬件解码远程桌面、移动 SSH/SFTP/端口映射，配对后解锁 **移动端 Agent IM、维护看板发现池与今日安排、Slack 待办、Antigravity 互动会话、双向剪贴板/Drop、Mac 硬件控制与双通道 OTA 热更新**。 |
| **`local-im-agent`**（可选本地守护进程） | 本地多渠道 IM & 情报中枢 | 托管私聊主助手、论坛话题、系统告警、每日早报、定时任务与 **情报雷达（IntelHub）**，经回环 `:3890` 接入 Spacefold Desk 桌面端并代理到移动端。 |

```mermaid
flowchart LR
    MOBILE["Spacefold Mobile (Android / iOS)<br/>github.com/LuisTheAbysswalker/spacefold<br/>远控 · Agent IM · 维护看板 · AGY · Slack · Drop"]
    DESK["Spacefold Desk (macOS)<br/>github.com/LuisTheAbysswalker/spacefold-desk<br/>桌面主控 · Companion (:19488) · Open API/MCP (:19489)"]
    TS["Embedded tailscaled (utun)<br/>Tailnet 100.64.0.0/10"]
    HOST["Embedded SpacefoldHost.app<br/>RustDesk 1.5.5 远控宿主 (:21118)"]
    AGY["Antigravity CLI (agy acp)<br/>& Local Slack Socket Mode"]
    IM["local-im-agent (:3890)<br/>Agent IM · IntelHub · Briefing · Alerts"]

    MOBILE -- "Tailnet 加密直连<br/>Keep-Alive REST + Coalesced SSE" --> DESK
    MOBILE -- "RustDesk / SSH / SFTP" --> TS
    TS --> HOST
    DESK --> TS
    DESK --> HOST
    DESK --> AGY
    DESK -. "可选本地回环桥接" .-> IM
```

---

## 核心能力

### 1. 内置双核心引擎与远控运维（免额外常驻官方 App）
- **内置开源 Tailscale**：`scripts/build-tailscaled.sh` 编译 Go `tailscaled` 并托管 macOS `LaunchDaemon`（全局 `100.64.0.0/10` + MagicDNS）。
- **无损封装 `SpacefoldHost.app`（1.5.5）**：`scripts/prepare-rustdesk-runtime.sh` 保留原始签名与 macOS 录屏 / 辅助功能 TCC 连续性；设置页自动比对内置与已安装宿主版本号及 SHA-256 摘要，支持一键升级。
- **可视化直连与 IP 白名单**：在远控设置中直接配置 RustDesk 直连访问（`:21118`）、一键放行 Tailnet 节点或 `100.64.0.0/10` 网段，经实时 IPC 持久化防止配置回滚。
- **嵌入式 SSH PTY & 端口穿透**：内置 `xterm.js` PTY 终端、端口映射预设与多主机别名管理。

### 2. 多仓项目维护看板（Maintenance Board · `⌘5`）
- **发现池 + 今日安排双栏工作流**：统一管理多仓库的缺陷、性能、安全与体验增强项；支持一键加入今日、完成核销、忽略记忆与历史安排按日复盘。
- **Linear OAuth 2.1 免密钥接入**：内置 DCR + PKCE OAuth 登录流程（含 Spacefold WebGL2 虫洞风格回调页）与团队选择器，自动检测外部工单冲突。
- **灵活多时段增量同步**：按项目自定义多个每日触发时间点与周一至周日运行日；只读 `git fetch` 回溯近期提交并智能评分匹配「疑似已修复」条目。
- **全仓深挖（Deep Audit）与实时进度抽屉**：支持在顶栏轻量弹窗中指定审视方向并切换 AI Runner，结合仓库架构图谱、兄弟一致性雷达、演化热点与语义去重挖掘改进项；提供实时 Agent 进度抽屉与基于上一轮结果的**多轮续挖**。
- **面向早会的产品化润色**：每条事项支持偏产品视角的一句话早会副标题（`standupLine`）与一键复制 Markdown / 纯文本早会清单。
- **本地回环 Open API + MCP Server（`127.0.0.1:19489`）**：提供 Bearer 令牌鉴权的 REST + Streamable HTTP `/mcp` 与 stdio 桥接脚本（`scripts/maintenance-mcp-bridge.mjs`），支持增量导入去重、Git worktree 自动归属，以及设置页一键注册到 Antigravity MCP。

### 3. 原生 Agent IM & 情报雷达客户端
- **一体化多频道面板**：无缝对接本机 `local-im-agent`，内置主助手私聊、话题分组、系统告警（含 `context_bloat` 一键压缩）、每日早报、定时任务与 **情报雷达**。
- **情报雷达富卡片与紧凑热搜榜单**：代理并缓存来源封面缩略图（如 B 站等富媒体条目），自动将连续无封面热搜条目聚合为按排名排序的紧凑榜单卡片，并支持一键转交主助手深度解读。

### 4. 原生 Slack 待办收件箱
- Socket Mode 实时同步 `@mention` 与私信、本地 SQLite WAL 持久化（配合预处理语句缓存与轻量行映射）、跨端草稿、表情反馈、`@` 成员/用户组补全，以及自动归一化超长线程上下文的 Antigravity AI 摘要 / 拟草稿。

### 5. Mobile Companion 伴侣服务（仅限 Tailnet `:19488`）
- 离线二维码 / 6 位配对码授权、按设备独立吊销，服务端 `keepAliveTimeout = 45s` 与移动端持久化连接池对齐。
- **双向协同**：无损剪贴板同步（`⌘⇧D` 一键发手机，内置 24 KiB 采样哈希与空闲自适应轮询退避）、双向随手传 Drop、Mac 窗口速切、Mac 电量/防休眠/亮屏控制。
- **移动端 AGY & 实时流聚合**：透传 `agy acp` 互动会话、只读桌面历史与沙盒预览，对 `agy_message_delta` 做 50ms / 64 KiB 保序 SSE 聚合。
- **私有移动 APK 本地更新通道**：扫描 `~/.spacefold-desk/updates/latest.json` 与签名 APK，让已配对手机优先拉取本机最新构建覆盖升级。

### 6. 性能与安全工程细节
- **可见性感知 WebGL2 渲染**：共享 `IntersectionObserver` 监听保活隐藏 Tab，切离视线立即暂停 120Hz WebGL2 `rAF`。
- **macOS 嵌套签名与 Keychain 连续性**：`scripts/package-mac-app.sh` 支持本地 Apple 签名证书由内而外严格重签（保留嵌套 `SpacefoldHost.app` 签名），避免反复弹出钥匙串授权框。
- **内置 GitHub Releases 自更新器（整包 + 增量热更）**：日常业务迭代仅拉取 ~1 MB `app-bundle.tar.gz` 校验 SHA-256 后 2 秒热替换；内核变动自动回退完整 `Spacefold-Desk-arm64.zip`。

---

## 本地开发、打包与发布

### 环境依赖
- macOS Apple Silicon（`arm64`）
- Node.js `22+`、`pnpm`
- Go `1.23+`（首次构建 `resources/bin/spacefold-tailscaled` 时需要）

### 开发与测试

```bash
pnpm install
pnpm run typecheck
pnpm test           # 450+ Vitest 单元与集成测试
pnpm dev
```

### 组装独立 `Spacefold Desk.app`

```bash
# 首次准备内置核心（产物位于 .gitignore 中，不入库）
./scripts/build-tailscaled.sh
./scripts/prepare-rustdesk-runtime.sh

# 一键编译、签名并打包 dist-app/Spacefold Desk.app
./scripts/package-mac-app.sh --build
```

### 一键发布新版本到 GitHub Releases

```bash
# 自动更新 package.json 版本、打包整包 zip + 增量热更包 + latest-mac.json
./scripts/release-mac.sh 0.2.0 --notes "更新说明"

# 或同时直接通过 gh CLI 创建/更新 GitHub Release
./scripts/release-mac.sh 0.2.0 --notes "更新说明" --publish
```

其他已安装 `Spacefold Desk` 的 Mac 在 **设置 → 通用 → 应用更新** 中点击「检查更新」即可一键完成校验与升级。
