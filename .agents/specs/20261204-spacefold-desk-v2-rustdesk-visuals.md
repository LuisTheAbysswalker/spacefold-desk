# 需求验收契约：Spacefold Desk V2（内置无界面 RustDesk 核心 + 移动端 3D 虫洞 Shader + 全项目 UI/UX 精修）

- **项目路径**：`<workspace>/spacefold-desk`（对 `<workspace>/remotedesk` 移动端仓库零改动）

## 1. 二期核心工程能力：内置 RustDesk 核心，支持彻底移除官方 `RustDesk.app`
- **自托管核心打包脚本**（`scripts/prepare-rustdesk-runtime.sh`）：将已签名的 RustDesk macOS `arm64` 核心无损封装到 `resources/runtime/SpacefoldHost.app`（保持有效签名与 `LSUIElement=1`，同时支持 `--from-source` 从 `<workspace>/remotedesk` 源码编译路径），添加到 `.gitignore` 不入库。
- **双引擎无缝接管**（`src/main/services/rustdesk.ts`）：
  - 与 `TailscaleService` 保持完全一致的双引擎范式（`embedded-host` | `system` | `none`）。
  - 一键「安装 Spacefold 内置远控核心」：提权安装 `/Library/Application Support/Spacefold/SpacefoldHost.app` 及 `com.spacefold.rustdesk_service`（LaunchDaemon）+ `com.spacefold.rustdesk_server`（LaunchAgent），同时干净停用旧的 `com.carriez.RustDesk_*` 守护项，确保 `127.0.0.1:21118` 稳定监听。
  - 一键「重启远控服务」「卸载内置远控核心」；真 TCP 探测 `127.0.0.1:21118` 监听态、检测 macOS 屏幕录制 / 辅助功能权限并提供一键直达系统设置页按钮。
  - 外连「连接桌面」优先走内置 `SpacefoldHost.app/Contents/MacOS/RustDesk --connect <tailscale-ip>`，卸载官方 `/Applications/RustDesk.app` 后仍完整支持双向（手机连 Mac + Mac 控其他节点）。
- **独立 `.app` 组装脚本**（`scripts/package-mac-app.sh`）：一键产出带内置 `spacefold-tailscaled` 与 `SpacefoldHost.app` 的 `dist-app/Spacefold Desk.app`。

## 2. 移动端 3D 虫洞 Shader 100% 桌面移植（WebGL2）
- **`SpacefoldAmbientCanvas`**（移植自 `abyss_void.frag`）：WebGL2 `#version 300 es` 全屏背景动画，呈现深空暗夜（3D Gargantua 银白吸积盘虫洞 + 3 层视差星场 + 流体星云）与星昼浅色（瓷白水墨黑曜奇点），桌面宽屏下构图优雅位于右下方不遮挡主内容；DPR 限幅 `<= 1.5`，窗口隐藏或 `prefers-reduced-motion` 自动停帧零耗电，无 WebGL2 时优雅降级。
- **`SpacefoldOrb` / `SpacefoldSpinner` / `SpacefoldProgressBar`**（移植自 `spacefold_orb.frag`）：
  - `ambient` 态（9s 慢旋）：侧边栏品牌徽标与关于卡片；
  - `loading` 态（2.2s 高能涡旋）：全站替代普通转圈圈（`EmptyErrorState`、按钮加载态、测速/同步态、刷新星轨进度条 `SpacefoldProgressBar`），尺寸 `< 20px` 自动切锋利微矢量斜环涡旋，支持深浅双色与自定义语义色。

## 3. UI / UX 质感彻底重构（根治深色白线刺眼问题）
- **柔化深色边框，回归液态黑曜玻璃质感**：
  - 彻底淘汰生硬的 `#2B2B36` / `rgba(255,255,255,0.18)` 实线网格；暗夜模式主边框收束至 `rgba(255,255,255,0.065)`、内嵌子块边框 `rgba(255,255,255,0.035)`、悬停态 `rgba(255,255,255,0.12)`。
  - 主卡片改为透光黑曜磨砂玻璃（`rgba(15,15,21,0.70)` + `backdrop-filter: blur(22px)` + 顶部微弱镜面高光 `inset 0 1px 0 rgba(255,255,255,0.045)`），让底层 3D 虫洞星云柔和透出；嵌套指标卡片去重框化，仅以微弱明度差区分层级。
  - 侧边栏与顶栏去掉粗硬分割线，改用通透玻璃层次与克制间距；设备卡片、Slack 待办双栏、终端标签栏与设置页全面提升留白节奏、视觉焦点与悬停微交互。
  - 严守零紫色红线，浅色「星昼浅色」同步透光瓷白磨砂精修。

## 4. 全项目深度 Review 与工程打磨
- 修复一期 Review 的全部 4 条 Nit：主进程 prefs IPC 统一 `safeParse` 返回安全结构、Vite 按 `xterm` 拆包消除体积告警、`postcss.config.cjs` 消除 Node 模块告警、`src/test-setup.ts` 补齐 `canvas.getContext` stub 消除 jsdom 报错噪音。
- 跨模型 Claude Sonnet 5.5 High 对**整个项目**执行深度架构与 UI/UX 严审（>= 90 分零 Blocker/Major），并完成真机截图目视验收。
