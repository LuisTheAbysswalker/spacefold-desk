<p align="center">
  <b>Spacefold Desk</b> — macOS Personal Command Center &amp; Companion Host
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Platform-macOS%20arm64-14141B?style=flat-square" alt="macOS arm64">
  <img src="https://img.shields.io/badge/Stack-Electron%2035%20%2B%20React%2019%20%2B%20TS%20%2B%20WebGL2-14141B?style=flat-square" alt="Electron + React + TS + WebGL2">
  <img src="https://img.shields.io/badge/Companion-Spacefold%20Mobile-14141B?style=flat-square" alt="Spacefold Mobile Companion">
</p>

**Spacefold Desk** 是面向 macOS 的一体化个人桌面控制中心，也是移动端 **[Spacefold](https://github.com/LuisTheAbysswalker/spacefold)** 的**桌面伴侣驱动端**。

它把 **内置 Tailscale `utun` 守护引擎、内置无损封装的 RustDesk 远控宿主（`SpacefoldHost.app`）、嵌入式 SSH PTY 终端与端口隧道、原生 Slack 待办收件箱（含 Antigravity AI 摘要与拟草稿）、以及仅监听 Tailnet 的 Mobile Companion 伴侣服务** 融合在一个液态黑曜 / 瓷白双色 WebGL2 应用中。

---

## 双端协同：Spacefold Desk ↔ Spacefold Mobile

Spacefold 体系由两个互相驱动的仓库构成：

| 仓库 | 角色 | 职责 |
| :--- | :--- | :--- |
| **[Spacefold Desk](https://github.com/LuisTheAbysswalker/spacefold-desk)**（本仓库 · macOS） | 桌面控制中心 & **移动端伴侣驱动端** | 托管 Mac 端内置 `tailscaled` + `SpacefoldHost.app`、运行 Slack Socket Mode 待办引擎、桥接本机 Antigravity CLI（`agy acp`）与只读桌面历史，并通过 Tailnet（`100.64.0.0/10`）暴露加密配对的 `/api/v1` 伴侣服务与统一 SSE 推送。 |
| **[Spacefold](https://github.com/LuisTheAbysswalker/spacefold)**（移动端 · Android / iOS） | 随身口袋终端 | 通过内嵌 `tsnet`（零系统 VPN）直连 Mac 端，承载低延迟远程桌面（光学放大镜 / 横屏双轨快捷键）、移动 SSH/SFTP/端口映射，并在与 Desk 扫码配对后解锁 **移动端 Slack 待办、移动端 Antigravity 对话与审批、双向剪贴板/随手传 Drop、Mac 窗口速切与电量/防休眠/亮屏控制**。 |

```mermaid
flowchart LR
    MOBILE["Spacefold Mobile (Android / iOS)<br/>github.com/LuisTheAbysswalker/spacefold<br/>远控终端 · 移动 AGY · 移动 Slack · 随手传"]
    DESK["Spacefold Desk (macOS)<br/>github.com/LuisTheAbysswalker/spacefold-desk<br/>桌面主控 · Companion Server (:19488)"]
    TS["Embedded tailscaled (utun)<br/>Tailnet 100.64.0.0/10"]
    HOST["Embedded SpacefoldHost.app<br/>RustDesk 远控核心 (:21118)"]
    AGY["Antigravity CLI (agy acp)<br/>& Local Slack Socket Mode"]

    MOBILE -- "Tailnet 加密直连<br/>REST + Single SSE (/api/v1/bridge/events)" --> DESK
    MOBILE -- "RustDesk / SSH / SFTP" --> TS
    TS --> HOST
    DESK --> TS
    DESK --> HOST
    DESK --> AGY
```

---

## 核心能力

- **内置双核心引擎（免额外常驻官方 App）**：
  - `scripts/build-tailscaled.sh` 编译开源 Go `tailscaled` 并托管 macOS `LaunchDaemon`（全局 `100.64.0.0/10` + MagicDNS）。
  - `scripts/prepare-rustdesk-runtime.sh` 无损封装签名版 `SpacefoldHost.app`，保留 macOS 录屏与辅助功能 TCC 连续性。
- **嵌入式 SSH PTY & 端口穿透**：内置 `xterm.js` PTY 终端、端口映射预设与多主机别名管理。
- **原生 Slack 待办收件箱**：Socket Mode 实时同步 `@mention` 与私信、本地 SQLite WAL 持久化、跨端草稿、表情反馈、`@` 补全与 Antigravity AI 摘要 / 拟草稿。
- **Mobile Companion 伴侣服务（仅限 Tailnet）**：
  - 离线二维码 / 6 位配对码授权、按设备独立吊销；
  - 双向无损剪贴板同步（全局热键 `⌘⇧D` 一键发手机）、随手传 Drop、Mac 窗口速切、Mac 电量/防休眠/亮屏；
  - 移动端 Antigravity（`agy acp` 互动对话、只读桌面历史与沙盒 Artifact/代码预览）并在桌面端顶栏实时监控与快捷审批。
- **内置 GitHub Releases 自更新器（整包 + 增量热更）**：
  - 日常业务迭代自动检测 `runtimeFingerprint`，仅拉取 **~1 MB** 的 `app-bundle.tar.gz` 校验 SHA-256 后 2 秒热替换并保留内嵌 `SpacefoldHost.app` 原生签名与权限；
  - 内核或 Electron 变动时自动回退下载完整 `Spacefold-Desk-arm64.zip` 原子替换；同时支持自定义 Feed URL（兼容 Tailnet 内网直推）。

---

## 本地开发、打包与发布

### 环境依赖
- macOS Apple Silicon（`arm64`）
- Node.js `22+`、`pnpm`
- Go `1.23+`（首次构建 `resources/bin/spacefold-tailscaled` 时需要）

### 开发与测试

```bash
pnpm install
pnpm typecheck
pnpm test
pnpm dev
```

### 组装独立 `Spacefold Desk.app`

```bash
# 首次准备内置核心（产物位于 .gitignore 中，不入库）
./scripts/build-tailscaled.sh
./scripts/prepare-rustdesk-runtime.sh

# 编译并打包 dist-app/Spacefold Desk.app
pnpm build
./scripts/package-mac-app.sh
```

### 一键发布新版本到 GitHub Releases

```bash
# 自动更新 package.json 版本、打包整包 zip + 增量热更包 + latest-mac.json
./scripts/release-mac.sh 0.2.0 --notes "更新说明"

# 或同时直接通过 gh CLI 创建/更新 GitHub Release
./scripts/release-mac.sh 0.2.0 --notes "更新说明" --publish
```

其他已安装 `Spacefold Desk` 的 Mac 在 **设置 → 通用 → 应用更新** 中点击「检查更新」即可一键完成校验与升级。
