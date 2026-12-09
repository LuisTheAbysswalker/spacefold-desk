# 模块依赖拓扑与核心枢纽图谱（自动生成）

## 1. 顶层模块依赖图（Top 3 跨模块引用边）

```mermaid
flowchart LR
  M1["src/renderer"] -->|109| M2["src/shared"]
  M3["src/main"] -->|63| M2["src/shared"]
  M4["src/preload"] -->|2| M2["src/shared"]
```

## 2. 目录模块规模速览

| 模块目录 | 源码文件数 | 组件数 | Hooks 数 |
| :--- | :---: | :---: | :---: |
| `src/renderer` | 105 | 79 | 20 |
| `src/main` | 58 | 0 | 0 |
| `src/shared` | 10 | 0 | 0 |
| `root` | 3 | 0 | 0 |
| `scripts` | 1 | 0 | 0 |
| `src/preload` | 1 | 0 | 0 |
| `src` | 1 | 0 | 0 |

## 3. 核心底座枢纽（Top Fan-In 被依赖最多的文件，修改需警惕爆炸半径）

| 被依赖文件 | 被引用次数 | 示例调用方（前 3 个） |
| :--- | :---: | :--- |
| `src/shared/types.ts` | 90 | `src/main/bootstrap.ts`, `src/main/index.ts`, `src/main/ipc/desktop-updater.ts` … |
| `src/renderer/components/ui/index.ts` | 64 | `src/renderer/App.tsx`, `src/renderer/features/bridge/MobileBridgePopover.tsx`, `src/renderer/features/devices/DevicesView.tsx` … |
| `src/shared/local-im-types.ts` | 37 | `src/main/services/local-im-bridge.ts`, `src/main/services/local-im-launcher.ts`, `src/main/services/local-im/http-transport.ts` … |
| `src/renderer/lib/bridge.ts` | 36 | `src/renderer/App.tsx`, `src/renderer/features/bridge/MobileBridgePopover.tsx`, `src/renderer/features/devices/DevicesView.tsx` … |
| `src/renderer/lib/exhaustive.ts` | 25 | `src/renderer/App.tsx`, `src/renderer/components/ui/CosmicIcon.tsx`, `src/renderer/components/ui/EmptyErrorState.tsx` … |
| `src/renderer/features/im/im-ui-utils.ts` | 21 | `src/renderer/features/im/ImAttachmentGallery.tsx`, `src/renderer/features/im/ImChatHeaderActions.tsx`, `src/renderer/features/im/ImChatList.tsx` … |
| `src/shared/ipc-channels.ts` | 13 | `src/main/bootstrap.ts`, `src/main/ipc/desktop-updater.ts`, `src/main/ipc/local-im-files.ts` … |
| `src/shared/constants.ts` | 13 | `src/main/slack/listener.ts`, `src/renderer/App.tsx`, `src/renderer/features/maintenance/maintenance-ui-utils.ts` … |
| `src/main/ipc/origin-guard.ts` | 12 | `src/main/index.ts`, `src/main/ipc/desktop-updater.ts`, `src/main/ipc/local-im-files.ts` … |
| `src/shared/maintenance-types.ts` | 12 | `src/main/services/maintenance/store.ts`, `src/main/services/maintenance/sync-service.ts`, `src/main/services/maintenance/tracker-adapters.ts` … |
| `src/main/bootstrap.ts` | 11 | `src/main/index.ts`, `src/main/ipc/desktop-updater.ts`, `src/main/ipc/local-im-files.ts` … |
| `src/renderer/features/slack/slack-ui-utils.ts` | 11 | `src/renderer/features/slack/SlackAttachments.tsx`, `src/renderer/features/slack/SlackEmptyPane.tsx`, `src/renderer/features/slack/SlackInboxTopBar.tsx` … |
| `src/main/slack/env.ts` | 10 | `src/main/bootstrap.ts`, `src/main/ipc/slack.ts`, `src/main/services/agy-assist.ts` … |
| `src/shared/slack-emoji.ts` | 9 | `src/main/slack/api/reactions.ts`, `src/main/slack/api/schemas.ts`, `src/main/slack/inbox-service.ts` … |
| `src/main/services/net-validation.ts` | 8 | `src/main/ipc/rustdesk.ts`, `src/main/services/mobile-companion.ts`, `src/main/services/mobile-drop-store.ts` … |
| `src/renderer/lib/useDismissableLayer.ts` | 8 | `src/renderer/features/bridge/MobileBridgePopover.tsx`, `src/renderer/features/im/ImChatList.tsx`, `src/renderer/features/im/ImComposer.tsx` … |
| `src/renderer/features/im/im-markdown.tsx` | 8 | `src/renderer/features/im/ImChatList.tsx`, `src/renderer/features/im/ImFilePreviewModal.tsx`, `src/renderer/features/im/ImMessageBubble.tsx` … |
| `src/renderer/features/maintenance/maintenance-ui-utils.ts` | 7 | `src/renderer/features/maintenance/MaintenanceBacklogPane.tsx`, `src/renderer/features/maintenance/MaintenanceBoardView.tsx`, `src/renderer/features/maintenance/MaintenanceModals.tsx` … |
| `src/main/slack/store.ts` | 6 | `src/main/bootstrap.ts`, `src/main/slack/api/directory.ts`, `src/main/slack/api/schemas.ts` … |
| `src/main/slack/api/schemas.ts` | 6 | `src/main/slack/api.ts`, `src/main/slack/api/directory.ts`, `src/main/slack/api/doctor.ts` … |
| `src/main/slack/filter.ts` | 6 | `src/main/slack/api/directory.ts`, `src/main/slack/api/schemas.ts`, `src/main/slack/api/sync-engine.ts` … |
| `src/renderer/features/im/channels/useChannelFeed.ts` | 6 | `src/renderer/features/im/ImChannelPane.tsx`, `src/renderer/features/im/channels/ImAlertsChannel.tsx`, `src/renderer/features/im/channels/ImBriefingChannel.tsx` … |
| `src/renderer/features/im/ImAvatar.tsx` | 6 | `src/renderer/features/im/ImChatList.tsx`, `src/renderer/features/im/ImContextHeader.tsx`, `src/renderer/features/im/ImCreateModal.tsx` … |
| `src/main/slack/api/http-client.ts` | 5 | `src/main/slack/api.ts`, `src/main/slack/api/directory.ts`, `src/main/slack/api/doctor.ts` … |
| `src/renderer/features/im/ImAttachmentGallery.tsx` | 5 | `src/renderer/features/im/ImFilePreviewModal.tsx`, `src/renderer/features/im/ImMessageBubble.tsx`, `src/renderer/features/im/ImMessageStream.tsx` … |
