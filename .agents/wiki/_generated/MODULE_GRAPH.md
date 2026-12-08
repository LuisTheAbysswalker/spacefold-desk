# 模块依赖拓扑与核心枢纽图谱（自动生成）

## 1. 顶层模块依赖图（Top 3 跨模块引用边）

```mermaid
flowchart LR
  M1["src/renderer"] -->|52| M2["src/shared"]
  M3["src/main"] -->|43| M2["src/shared"]
  M4["src/preload"] -->|2| M2["src/shared"]
```

## 2. 目录模块规模速览

| 模块目录 | 源码文件数 | 组件数 | Hooks 数 |
| :--- | :---: | :---: | :---: |
| `src/renderer` | 61 | 44 | 10 |
| `src/main` | 38 | 0 | 0 |
| `src/shared` | 5 | 0 | 0 |
| `root` | 3 | 0 | 0 |
| `scripts` | 1 | 0 | 0 |
| `src/preload` | 1 | 0 | 0 |
| `src` | 1 | 0 | 0 |

## 3. 核心底座枢纽（Top Fan-In 被依赖最多的文件，修改需警惕爆炸半径）

| 被依赖文件 | 被引用次数 | 示例调用方（前 3 个） |
| :--- | :---: | :--- |
| `src/shared/types.ts` | 64 | `src/main/bootstrap.ts`, `src/main/index.ts`, `src/main/ipc/mobile-companion.ts` … |
| `src/renderer/components/ui/index.ts` | 29 | `src/renderer/App.tsx`, `src/renderer/features/bridge/MobileBridgePopover.tsx`, `src/renderer/features/devices/DevicesView.tsx` … |
| `src/renderer/lib/exhaustive.ts` | 24 | `src/renderer/App.tsx`, `src/renderer/components/ui/CosmicIcon.tsx`, `src/renderer/components/ui/EmptyErrorState.tsx` … |
| `src/renderer/lib/bridge.ts` | 22 | `src/renderer/App.tsx`, `src/renderer/features/bridge/MobileBridgePopover.tsx`, `src/renderer/features/devices/DevicesView.tsx` … |
| `src/shared/constants.ts` | 12 | `src/main/slack/listener.ts`, `src/renderer/App.tsx`, `src/renderer/features/settings/SettingsView.tsx` … |
| `src/renderer/features/slack/slack-ui-utils.ts` | 11 | `src/renderer/features/slack/SlackAttachments.tsx`, `src/renderer/features/slack/SlackEmptyPane.tsx`, `src/renderer/features/slack/SlackInboxTopBar.tsx` … |
| `src/main/slack/env.ts` | 10 | `src/main/bootstrap.ts`, `src/main/ipc/slack.ts`, `src/main/services/agy-assist.ts` … |
| `src/shared/ipc-channels.ts` | 9 | `src/main/bootstrap.ts`, `src/main/ipc/mobile-companion.ts`, `src/main/ipc/preferences.ts` … |
| `src/shared/slack-emoji.ts` | 9 | `src/main/slack/api/reactions.ts`, `src/main/slack/api/schemas.ts`, `src/main/slack/inbox-service.ts` … |
| `src/main/ipc/origin-guard.ts` | 8 | `src/main/index.ts`, `src/main/ipc/mobile-companion.ts`, `src/main/ipc/preferences.ts` … |
| `src/main/services/net-validation.ts` | 8 | `src/main/ipc/rustdesk.ts`, `src/main/services/mobile-companion.ts`, `src/main/services/mobile-drop-store.ts` … |
| `src/main/bootstrap.ts` | 7 | `src/main/index.ts`, `src/main/ipc/mobile-companion.ts`, `src/main/ipc/preferences.ts` … |
| `src/main/slack/store.ts` | 6 | `src/main/bootstrap.ts`, `src/main/slack/api/directory.ts`, `src/main/slack/api/schemas.ts` … |
| `src/main/slack/api/schemas.ts` | 6 | `src/main/slack/api.ts`, `src/main/slack/api/directory.ts`, `src/main/slack/api/doctor.ts` … |
| `src/main/slack/filter.ts` | 6 | `src/main/slack/api/directory.ts`, `src/main/slack/api/schemas.ts`, `src/main/slack/api/sync-engine.ts` … |
| `src/main/slack/api/http-client.ts` | 5 | `src/main/slack/api.ts`, `src/main/slack/api/directory.ts`, `src/main/slack/api/doctor.ts` … |
| `src/renderer/lib/useLocalStorageFlag.ts` | 5 | `src/renderer/features/slack/SlackInboxView.tsx`, `src/renderer/features/slack/SlackReactionBar.tsx`, `src/renderer/features/slack/hooks/useSlackComposer.ts` … |
| `src/shared/slack-rich-text.ts` | 4 | `src/main/slack/api/http-client.ts`, `src/main/slack/inbox-service.ts`, `src/renderer/features/slack/SlackFormattingToolbar.tsx` … |
| `src/renderer/lib/shortcuts.ts` | 4 | `src/renderer/App.tsx`, `src/renderer/features/bridge/MobileBridgePopover.tsx`, `src/renderer/features/settings/sections/MobileCompanionSettingsSection.tsx` … |
| `src/renderer/components/ui/CosmicIcon.tsx` | 4 | `src/renderer/components/ui/EmptyErrorState.tsx`, `src/renderer/components/ui/SpacefoldButton.tsx`, `src/renderer/components/ui/SpacefoldToast.tsx` … |
| `src/renderer/components/ui/SpacefoldOrb.tsx` | 4 | `src/renderer/components/ui/EmptyErrorState.tsx`, `src/renderer/components/ui/SpacefoldButton.tsx`, `src/renderer/components/ui/StatusPill.tsx` … |
| `src/renderer/components/ui/StatusPill.tsx` | 4 | `src/renderer/components/ui/SpacefoldOrb.tsx`, `src/renderer/components/ui/SpacefoldProgressBar.tsx`, `src/renderer/components/ui/SpacefoldToast.tsx` … |
| `src/renderer/features/slack/slack-mrkdwn.tsx` | 4 | `src/renderer/features/slack/SlackMessageThread.tsx`, `src/renderer/features/slack/SlackReplyComposer.tsx`, `src/renderer/features/slack/SlackTodoSidebar.tsx` … |
| `src/main/services/agy-assist.ts` | 3 | `src/main/bootstrap.ts`, `src/main/services/agy-acp-bridge.ts`, `src/main/slack/inbox-service.ts` |
| `src/main/slack/api.ts` | 3 | `src/main/ipc/slack.ts`, `src/main/slack/inbox-service.ts`, `src/main/slack/listener.ts` |
