# 需求验收契约：Spacefold 通用工程维护看板与今日安排（Maintenance Board & Today）

> **开源普适铁律**：源码、测试、默认配置与文档中**严禁硬编码任何个人项目名、本地绝对路径、个人用户名或私有团队代号**；所有仓库、分支、审阅关注点、AI 工具、外部工单源与早会模板全部用户可配置，开箱零配置可用。

## 1. 产品闭环与核心边界
1. **桌面端一级工作区 `⌘5 维护看板`**（`PRIMARY_NAV_ITEMS` 新增 `id: 'maintenance'`，`系统设置` 顺移 `⌘6`，`React.lazy` 懒加载保活）：
   - **多仓库动态管理**：支持添加任意多个本地 Git 仓库（原生目录选择 + 自动探测 `origin/HEAD` 默认分支与仓库名），单项目时不显冗余切换器，2+ 项目自动显示胶囊切换。
   - **定时增量同步 + 手动深挖 + 通用 JSON 导入**：
     - 独立本地 WAL SQLite（`maintenance-board.sqlite`，`node:sqlite`），不依赖 `local-im-agent` 运行；
     - 同步管线按项目单飞互斥，支持取消与优雅停机：只读 `git -C <repoPath> fetch`（绝不切分支或改工作区）→ 变更文件/提交核销提示（仅标 `suspected_fixed` 待人工确认，不静默删除）→ 可插拔工单冲突检测（V1 内置零配置 `gh` GitHub PR 探测 + 可选 Linear GraphQL［API Key 存 `safeStorage` + 自定义 Team Key］，未配时静默跳过）→ 可选 AI 增量审阅（仅针对新增 commit diff，支持 `agy` / `codex` / `claude` 或 `none` 零 Token 模式 + 项目级自定义审阅关注点 Prompt），按 `fingerprint` 去重入池且不覆盖已有 `done/ignored/today`；
     - 支持通用 JSON 清单导入（兼容可选 `linearTeamKey`/`linearIssueKey` 字段归一为通用 `externalIssueKey`/`externalIssueUrl`），支持手动深挖与手动快添任务。
   - **全屏双栏边到边工作台**（严格遵守 `PITFALLS.md`：`EmptyErrorState(variant="bare")` 零居中浮卡、零嵌套 `backdrop-blur`、乐观更新 + 失败回滚、父层 `ref` 并发提交锁）：
     - **左栏（~62%）发现池 Backlog**：优先级/分类/状态/搜索筛选；单色高对比列表行；点击展开详情（摘要、关联文件一键打开、来源/外部工单/冲突标、编辑备注）；「疑似已解决」提供 `确认已解决 / 仍需处理` 二选一；快捷 `+ 加入今日`、`忽略`、`交给 AI 开干`。
     - **右栏（~38%）今日安排 Today**：日期与完成进度；**`一键复制早会`**（内置 3 套通用预设：`简明早会版 / 详细进度版 / Markdown 清单版`，双端共用后端生成器）；自定义单色勾选、单条高亮 `进行中`、上下排序、手写快添、昨日未完成温和 `顺延到今天 / 退回发现池`。
   - **桌面端「交给 AI 开干」三级联动**：优先切到内置 Agent IM（`⌘4`）自动带入项目工作区与完整任务提示词；若 Agent IM 未启用/未连上，自动回退到创建 ACP 互动会话（`AgyAcpBridge`）或复制带上下文提示词并弹轻提示。
2. **移动端伴侣同步与 `AGY` Tab 3 段切换**（`remotedesk/flutter/`，零新增底部 Tab）：
   - 桌面 `MobileCompanionServer` 新增独立模块 `/api/v1/maintenance/{snapshot,items,items/:id,standup-text,sync}`（遵循 `[companion/proxy-upstream-401-isolation]`），并复用 `/api/v1/bridge/events` 单 SSE 推送 `event: maintenance`。
   - Flutter `AgyHomeTab` 顶部分段胶囊升级为 **`今日 | 会话 | 历史`**（`today | interactive | desktop`）：
     - 单色液态黑曜/瓷白设计，严禁 `BackdropFilter`；360dp 窄屏 Dark & Light 零溢出，触控区 ≥ 48dp；
     - 顶部「今日焦点卡」（日期、进度条、`复制早会` 带触觉反馈、`+` 底部弹窗从发现池挑活或手添）；
     - 今日卡片勾选乐观更新、点击展开底部详情 Sheet（`[flutter/modal-lifecycle-and-delta]`：仅传增量、Controller 托管在弹窗 State），提供 **`在 AGY 中开干`** 直跳 `AgyChatPage`（带入仓库路径与预填 Prompt）；
     - 独立细粒度 `ValueListenable`（`[flutter/store-fine-grained-listenable]`），SSE 实时刷新 + 下拉刷新 + 5 态完整（未配对/加载/空/错/正常）。

## 2. 拟复用既有组件与模块
- **Desktop UI**：`GlassCard`、`SpacefoldButton`、`StatusPill`、`EmptyErrorState(variant="bare")`、`SpacefoldModal`、`SpacefoldToast`、`CosmicIcon`（扩展 1 枚线性 `maintenanceBoard`）、`SpacefoldProgressBar`、`ImMarkdownContent`、`AgyModelEffortPicker`、`useDismissableLayer`、`handleTrustedIpc`。
- **Mobile UI**：`AbyssPalette`、`AbyssInputDecorations.borderless`、`AbyssSearchField`、`SpacefoldSpinner`、`CompanionBridgeService` 单 SSE、`AgyChatPage`。

## 3. 验收红线（Reviewer 打分标尺）
1. **隐私与普适零泄漏**：两个公开仓 `git diff` 零个人用户名/路径/私有项目名/密钥。
2. **安全与锁闭环**：`git` / `gh` / AI CLI 全部参数数组调用（零 shell 拼接）+ 超时 + `abort()`；`repoPath` 合法性校验；文件打开严格做 `realpath` 仓内包含校验；Linear API Key 走 `safeStorage` 独立加密且绝不落明文/日志。
3. **四态与性能**：零居中浮卡、零嵌套模糊、零 React/Flutter 状态泄漏或 360dp 溢出；三端编译、静态分析与影响面单元测试全绿。
