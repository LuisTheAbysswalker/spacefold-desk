# 组件、变体与可复用能力索引（自动生成）

> 解析引擎：`TypeScript Compiler AST v5.9.3` | 扫描源码文件数：`128`
> **防造轮子铁律**：新增组件或 Hook 前，必须先核对下表；优先通过新增 `variant / size / mode / slot` Props 扩展既有组件！

## 1. UI 组件与变体清单（共 55 个，按被复用频次排序）

| 组件名 | 引用次数 | 现有变体 / 关键枚举与插槽 Props | 其他 Props | 文件路径 |
| :--- | :---: | :--- | :--- | :--- |
| **CosmicIcon** | 4 | `size?: number` | `glyph`, `className?`, `title?` | `src/renderer/components/ui/CosmicIcon.tsx` |
| **ImMarkdownContent** | 4 | — | `text`, `onOpenUrl?`, `onOpenFileChip?`, `onCopyCode?`, `className?` | `src/renderer/features/im/im-markdown.tsx` |
| **SlackMessageContent** | 4 | — | `text`, `onOpenUrl?`, `className?` | `src/renderer/features/slack/slack-mrkdwn.tsx` |
| **SpacefoldOrb** | 4 | `size?: number`, `tone?: StatusTone` | `ambient?`, `armed?`, `inverted?`, `className?` | `src/renderer/components/ui/SpacefoldOrb.tsx` |
| **StatusPill** | 4 | `tone?: StatusTone`, `size?: StatusPillSize` | `indicator?`, `className?`, `onClick?`, `title?`, `children` | `src/renderer/components/ui/StatusPill.tsx` |
| **ImFilePreviewModal** | 3 | — | `api`, `target`, `onOpenUrl?`, `onCopyText`, `onClose` | `src/renderer/features/im/ImFilePreviewModal.tsx` |
| **ImImageLightboxModal** | 3 | — | `image`, `onClose` | `src/renderer/features/im/ImFilePreviewModal.tsx` |
| **SlackAvatar** | 3 | — | `name`, `avatarUrl?`, `sizeClass?`, `radiusClass?` | `src/renderer/features/slack/SlackAvatar.tsx` |
| **AgyModelEffortPicker** | 2 | `variant: 'popover' \| 'cards'`, `align?: 'left' \| 'right'` | `model`, `effort`, `disabled?`, `saving?`, `onChange`, `onOpenSettings?` | `src/renderer/features/slack/AgyModelEffortPicker.tsx` |
| **DevicesView** | 2 | — | `tailscaleState`, `daemonInfo`, `rustDeskStatus`, `preferences`, `activeTunnels`, `pingMap` (+20) | `src/renderer/features/devices/DevicesView.tsx` |
| **GlassCard** | 2 | `variant?: GlassCardVariant`, `header?: ReactNode`, `footer?: ReactNode` | `padding?`, `className?`, `bodyClassName?`, `children` | `src/renderer/components/ui/GlassCard.tsx` |
| **ImFolderRail** | 2 | `status: LocalImStatus \| null` | `activeFolder`, `counts`, `onSelectFolder`, `onOpenCreateModal`, `onOpenSettings?` | `src/renderer/features/im/ImFolderRail.tsx` |
| **ImMessageBubble** | 2 | — | `api`, `message`, `highlighted`, `actionBusy`, `imageCacheRef`, `onReply` (+10) | `src/renderer/features/im/ImMessageBubble.tsx` |
| **SlackDoctorPanel** | 2 | `state: AsyncState<SlackDoctorResult> \| { readonly status: 'idle' }` | `checkedAt?`, `onRunDoctor` | `src/renderer/features/slack/SlackDoctorPanel.tsx` |
| **SlackEmojiPickerPopover** | 2 | — | `reactionOptions`, `customEmojiMap`, `hasCustomEmojiImages`, `loadingReactions`, `submittingReaction`, `submittingReply` (+3) | `src/renderer/features/slack/SlackEmojiPickerPopover.tsx` |
| **SlackEmojiVisual** | 2 | `size?: 'sm' \| 'md' \| 'lg'` | `emoji`, `imageUrl?`, `aliasOf?`, `customEmojiMap?` | `src/renderer/features/slack/SlackEmojiPickerPopover.tsx` |
| **SlackSyncHoursControl** | 2 | `surface?: 'recessed' \| 'surface'`, `size?: 'sm' \| 'md'` | `value`, `disabled?`, `onChange`, `ariaLabel?` | `src/renderer/features/slack/SlackSyncHoursControl.tsx` |
| **SpacefoldButton** | 2 | `variant?: SpacefoldButtonVariant`, `size?: SpacefoldButtonSize`, `icon?: CosmicGlyph` | `loading?`, `children?` | `src/renderer/components/ui/SpacefoldButton.tsx` |
| **SpacefoldProgressBar** | 2 | `tone?: StatusTone` | `active?`, `value?`, `className?` | `src/renderer/components/ui/SpacefoldProgressBar.tsx` |
| **XtermPane** | 2 | — | `api`, `session`, `fontSize`, `visible`, `onStateChange` | `src/renderer/features/terminal/XtermPane.tsx` |
| **ABYSS_PORTAL_FRAG_SHADER** | 1 | — | — | `src/renderer/components/ui/SpacefoldPortalTransition.tsx` |
| **ABYSS_VOID_FRAG_SHADER** | 1 | — | — | `src/renderer/components/ui/SpacefoldAmbientCanvas.tsx` |
| **App** | 1 | — | — | `src/renderer/App.tsx` |
| **EmptyErrorState** | 1 | `kind: EmptyErrorKind`, `variant?: EmptyErrorVariant`, `size?: EmptyErrorSize` | `title`, `description?`, `glyph?`, `actions?`, `className?` | `src/renderer/components/ui/EmptyErrorState.tsx` |
| **GeneralSettingsSection** | 1 | `theme: ThemeMode` | `sshFontSize`, `onChangeTheme`, `onChangeSshFontSize?`, `desktopUpdateStatus?`, `onCheckDesktopUpdates?`, `onInstallDesktopUpdate?` (+3) | `src/renderer/features/settings/sections/GeneralSettingsSection.tsx` |
| **ImChatList** | 1 | — | `activeFolder`, `chats`, `topicsByChatId`, `selectedChatId`, `selectedTopicId`, `drilledForumChatId` (+21) | `src/renderer/features/im/ImChatList.tsx` |
| **ImComposer** | 1 | — | `api`, `chat`, `topic`, `disabled`, `composerCacheRef`, `onSendMessage` (+1) | `src/renderer/features/im/ImComposer.tsx` |
| **ImContextHeader** | 1 | — | `chat`, `topic`, `session`, `actionBusy`, `onSelectModel`, `onSelectEffort` (+5) | `src/renderer/features/im/ImContextHeader.tsx` |
| **ImCreateModal** | 1 | `mode: ImCreateModalMode`, `status: LocalImStatus \| null` | `busy`, `onCreateChat`, `onCreateTopic`, `onClose` | `src/renderer/features/im/ImCreateModal.tsx` |
| **ImMessageStream** | 1 | — | `api`, `chat`, `topic`, `messages`, `loading`, `loadingMore` (+19) | `src/renderer/features/im/ImMessageStream.tsx` |
| **LocalImView** | 1 | — | `api`, `isActive?`, `focusTarget`, `onClearFocusTarget`, `onUnreadTotalChange?`, `onOpenSettings?` (+2) | `src/renderer/features/im/LocalImView.tsx` |
| **MobileBridgePopover** | 1 | — | `api`, `companionStatus`, `sendClipboardShortcut?`, `onRefreshCompanionStatus`, `onOpenCompanionSettings`, `onNotify` | `src/renderer/features/bridge/MobileBridgePopover.tsx` |
| **MobileCompanionSettingsSection** | 1 | — | `mobileCompanionStatus?`, `sendClipboardShortcut?`, `macSystemStatus?`, `macSystemError?`, `busyKeepAwake?`, `busyWakeDisplay?` (+9) | `src/renderer/features/settings/sections/MobileCompanionSettingsSection.tsx` |
| **NetworkSettingsSection** | 1 | `tailscaleState: TailscaleState \| { readonly status: 'loading' }` | `daemonInfo`, `refreshing`, `busyDaemonAction`, `onRefresh`, `onInstallEmbeddedDaemon`, `onUninstallEmbeddedDaemon` (+2) | `src/renderer/features/settings/sections/NetworkSettingsSection.tsx` |
| **PeerConfigModal** | 1 | — | `peer`, `currentConfig?`, `onSave`, `onClose` | `src/renderer/features/devices/PeerConfigModal.tsx` |
| **PortForwardModal** | 1 | — | `peer`, `displayName`, `sshUser?`, `presets`, `activeTunnels`, `onOpenPort` (+6) | `src/renderer/features/devices/PortForwardModal.tsx` |
| **RemoteSettingsSection** | 1 | `tailscaleState: TailscaleState \| { readonly status: 'loading' }` | `rustDeskStatus`, `refreshing`, `busyRustDeskAction`, `onRefresh`, `onInstallEmbeddedRustDeskHost`, `onRestartRustDeskHost` (+3) | `src/renderer/features/settings/sections/RemoteSettingsSection.tsx` |
| **SettingsView** | 1 | `tailscaleState: TailscaleState \| { readonly status: 'loading' }`, `slackDoctorState?: AsyncState<SlackDoctorResult> \| { readonly status: 'idle' }` | `preferences`, `daemonInfo`, `rustDeskStatus`, `slackListenerState`, `slackDoctorCheckedAt?`, `activeSection?` (+40) | `src/renderer/features/settings/SettingsView.tsx` |
| **SlackAttachments** | 1 | — | `api`, `todoId`, `files`, `previewCacheRef`, `permalink?`, `onOpenUrl?` (+1) | `src/renderer/features/slack/SlackAttachments.tsx` |
| **SlackEmptyPane** | 1 | — | `listState`, `rawItemsCount`, `hasActiveSearchFilter?`, `activeFilter`, `listenerState`, `activeEnvDisplayPath?` (+10) | `src/renderer/features/slack/SlackEmptyPane.tsx` |
| **SlackFormattingToolbar** | 1 | — | `previewMode`, `disabled`, `linkPopoverOpen`, `hasDraftText`, `onFormat`, `onToggleLinkPopover` (+1) | `src/renderer/features/slack/SlackFormattingToolbar.tsx` |
| **SlackInboxTopBar** | 1 | `listenerStatus: SlackListenerState['status']` | `activeFilter`, `counts`, `activeSyncHours`, `loading`, `syncing`, `restartingListener` (+8) | `src/renderer/features/slack/SlackInboxTopBar.tsx` |
| **SlackLinkPopover** | 1 | — | `linkLabelInput`, `linkUrlInput`, `linkUrlError`, `linkUrlInputRef`, `onChangeLabel`, `onChangeUrl` (+2) | `src/renderer/features/slack/SlackComposerPopovers.tsx` |
| **SlackMentionPopover** | 1 | — | `activeMention`, `mentionTargetsCount`, `mentionDirectoryCounts`, `loadingMentionTargets`, `visibleMentionOptions`, `safeMentionIndex` (+4) | `src/renderer/features/slack/SlackComposerPopovers.tsx` |
| **SlackMessageThread** | 1 | — | `api`, `todo`, `contextExpanded`, `contextState`, `cachedContext`, `sessionReactions` (+17) | `src/renderer/features/slack/SlackMessageThread.tsx` |
| **SlackReactionBar** | 1 | — | `todo`, `reactionOptions`, `customEmojiMap`, `hasCustomEmojiImages`, `loadingReactions`, `submittingReaction` (+7) | `src/renderer/features/slack/SlackReactionBar.tsx` |
| **SlackReplyComposer** | 1 | — | `api`, `todo`, `cachedContextMessages`, `mentionTargets`, `mentionDirectoryCounts`, `loadingMentionTargets` (+17) | `src/renderer/features/slack/SlackReplyComposer.tsx` |
| **SlackSettingsSection** | 1 | — | `slackEnvPath`, `slackSyncHours`, `slackAgyModel`, `slackAgyEffort`, `slackAgyStylePrompt?`, `slackMutedChannelIds?` (+16) | `src/renderer/features/settings/sections/SlackSettingsSection.tsx` |
| **SlackTodoSidebar** | 1 | `onRequestBatchGroupAction?: ( group: TodoChannelGroup, targetStatus: 'done' \| 'ignored', ) => void` | `listenerState`, `activeFilter`, `activeEnvDisplayPath`, `listState`, `rawItems`, `filteredItems` (+18) | `src/renderer/features/slack/SlackTodoSidebar.tsx` |
| **SpacefoldAmbientCanvas** | 1 | — | `className?`, `paused?` | `src/renderer/components/ui/SpacefoldAmbientCanvas.tsx` |
| **SpacefoldModal** | 1 | `footer?: ReactNode` | `title`, `subtitle?`, `onClose`, `busy?`, `maxWidthClass?`, `children` | `src/renderer/components/ui/SpacefoldModal.tsx` |
| **SpacefoldPortalOverlay** | 1 | — | — | `src/renderer/components/ui/SpacefoldPortalTransition.tsx` |
| **SpacefoldToast** | 1 | — | `toasts`, `onDismiss`, `onPauseToast?`, `onResumeToast?` | `src/renderer/components/ui/SpacefoldToast.tsx` |
| **SlackInboxView** | 0 | — | `api`, `isActive?`, `listenerState`, `preferences?`, `slackEnvPath?`, `slackSyncHours?` (+12) | `src/renderer/features/slack/SlackInboxView.tsx` |
| **TerminalWorkspace** | 0 | — | `api`, `sessions`, `activeSessionId`, `onlinePeers`, `preferences`, `isViewVisible` (+7) | `src/renderer/features/terminal/TerminalWorkspace.tsx` |

## 2. 自定义 Hooks 索引（共 10 处）

| Hooks | 引用次数 | 文件路径 |
| :--- | :---: | :--- |
| `useLocalStorageFlag` | 5 | `src/renderer/lib/useLocalStorageFlag.ts` |
| `useDismissableLayer` | 4 | `src/renderer/lib/useDismissableLayer.ts` |
| `useSlackComposer` | 3 | `src/renderer/features/slack/hooks/useSlackComposer.ts` |
| `useIsDarkTheme`, `usePrefersReducedMotion` | 3 | `src/renderer/lib/theme.ts` |
| `useSlackInboxActions` | 2 | `src/renderer/features/slack/hooks/useSlackInboxActions.ts` |
| `useSlackInboxData` | 2 | `src/renderer/features/slack/hooks/useSlackInboxData.ts` |
| `useToastStack` | 2 | `src/renderer/hooks/useToastStack.ts` |
| `useLocalImStore` | 1 | `src/renderer/features/im/useLocalImStore.ts` |
| `useSshSessions` | 1 | `src/renderer/hooks/useSshSessions.ts` |
| `useSystemEngines` | 1 | `src/renderer/hooks/useSystemEngines.ts` |

## 3. 高频共享模块与工具（共 44 处）

| 导出符号（前 6 项） | 引用次数 | 文件路径 |
| :--- | :---: | :--- |
| `ThemeModeSchema`, `PeerCustomConfigSchema`, `PortPresetSchema`, `AGY_EFFORT_OPTIONS`, `AGY_EFFORT_VALUES`, `AGY_MODEL_OPTIONS` (+162) | 73 | `src/shared/types.ts` |
| `CosmicIcon`, `CosmicGlyph`, `CosmicIconProps`, `SpacefoldAmbientCanvas`, `ABYSS_VOID_FRAG_SHADER`, `SpacefoldAmbientCanvasProps` (+33) | 41 | `src/renderer/components/ui/index.ts` |
| `getBridgeState`, `getErrorMessage`, `formatEngineLabel`, `formatRustDeskEngineLabel`, `resolveDeviceGlyph`, `getPeerDisplayName` (+3) | 29 | `src/renderer/lib/bridge.ts` |
| `assertNever` | 25 | `src/renderer/lib/exhaustive.ts` |
| `DEFAULT_SLACK_ENV_DISPLAY_PATH`, `SLACK_SYNC_HOUR_OPTIONS`, `DEFAULT_SLACK_SYNC_HOURS`, `formatSlackSyncHoursLabel`, `AGY_EFFORT_VALUES`, `AGY_EFFORT_OPTIONS` (+7) | 12 | `src/shared/constants.ts` |
| `SOURCE_FILTER_OPTIONS`, `EMPTY_CONTEXT_MESSAGES`, `EMPTY_REACTION_LIST`, `FILTER_TABS`, `DEFAULT_REACTION_OPTIONS`, `SNOOZE_OPTIONS` (+8) | 11 | `src/renderer/features/slack/slack-ui-utils.ts` |
| `IPC_CHANNELS` | 11 | `src/shared/ipc-channels.ts` |
| `configureTrustedIpcOrigin`, `parseTrustedDevServerOrigin`, `isTrustedIpcUrl`, `assertTrustedIpcEvent`, `handleTrustedIpc` | 10 | `src/main/ipc/origin-guard.ts` |
| `DEFAULT_SLACK_ENV_PATH`, `DEFAULT_SLACK_INBOX_DB_PATH`, `redactSlackTokens`, `parseDotEnv`, `isValidAppToken`, `isValidUserToken` (+4) | 10 | `src/main/slack/env.ts` |
| `IM_FOLDERS`, `IM_EFFORT_LABELS`, `IM_BACKEND_LABELS`, `chatScopeKey`, `isChatProtected`, `isChatMuted` (+21) | 9 | `src/renderer/features/im/im-ui-utils.ts` |
| `SLACK_EMOJI_MAP`, `CURATED_SLACK_REACTIONS`, `stripEmojiSkinTone`, `canonicalReactionKey`, `resolveSlackEmojiGlyph`, `formatReactionAccessibleLabel` | 9 | `src/shared/slack-emoji.ts` |
| `isValidIpAddress`, `formatIpForUrl`, `isValidSshUsername`, `normalizeHttpPath`, `validateExternalUrl`, `shellSingleQuote` (+1) | 8 | `src/main/services/net-validation.ts` |
| `DEFAULT_LOCAL_IM_URL`, `LOCAL_IM_MAX_ATTACHMENT_BYTES`, `validateLocalImUrl`, `LocalImUrlSchema`, `LocalImFolderSchema`, `LocalImChatFolderSchema` (+61) | 7 | `src/shared/local-im-types.ts` |
| `classifyAllowedSlackFileUrl`, `extractSlackFilesFromRaw`, `isSafeSlackFileUrl`, `STRICT_PREVIEW_IMAGE_MIMES`, `StoredSlackFileAttachmentSchema`, `toPublicSlackFileAttachment` (+51) | 6 | `src/main/slack/api/schemas.ts` |
| `escapeRegex`, `buildDirectMentionRegex`, `inferChannelType`, `parseSlackTsToMicros`, `parseSlackTsToMs`, `buildDmScopeKey` (+4) | 6 | `src/main/slack/filter.ts` |
| `needsTodoDisplayBackfill`, `parseSnoozeUntil`, `enrichSlackMentionLabelsLocally` | 6 | `src/main/slack/store.ts` |
| `MAX_PREVIEW_FILE_BYTES`, `MAX_PREVIEW_REDIRECTS` | 5 | `src/main/slack/api/http-client.ts` |
| `formatShortcutLabel`, `isEditableKeyboardTarget` | 4 | `src/renderer/lib/shortcuts.ts` |
| `normalizeSafeSlackLinkUrl`, `applySlackFormatCommand`, `applySlackLinkInsert`, `handleSlackRichEnter`, `handleSlackRichPaste`, `normalizeToSlackMrkdwn` (+2) | 4 | `src/shared/slack-rich-text.ts` |
| `DEFAULT_AGY_ASSIST_MODEL`, `DEFAULT_AGY_ASSIST_EFFORT`, `DEFAULT_AGY_TIMEOUT_MS`, `MAX_AGY_CLI_BUFFER_BYTES`, `resolveAgyBinaryPath`, `buildSlackAssistPrompt` (+1) | 3 | `src/main/services/agy-assist.ts` |
| `BoundedTtlCache`, `buildPresetReactionOptions`, `buildSlackPermalink`, `CACHE_MAX_ENTRIES`, `CACHE_TTL_MS`, `classifyAllowedSlackFileUrl` (+37) | 3 | `src/main/slack/api.ts` |
| `MAX_EXTRACTED_FILES_PER_MESSAGE`, `STRICT_PREVIEW_IMAGE_MIMES`, `StoredSlackFileAttachmentSchema`, `classifyAllowedSlackFileUrl`, `isSafeSlackFileUrl`, `toPublicSlackFileAttachment` (+1) | 3 | `src/main/slack/files.ts` |
| `createFullscreenProgram` | 3 | `src/renderer/lib/webgl.ts` |
| `DEFAULT_AGY_MOBILE_APP_DATA_DIR` | 2 | `src/main/services/agy-acp-bridge.ts` |
| `parseDesktopAnnotationPbtxt`, `isDesktopStatusRunning`, `isValidDesktopConversationId`, `stripDesktopUserBoilerplate` | 2 | `src/main/services/agy-desktop-history.ts` |
| `PMSET_PATH`, `CAFFEINATE_PATH`, `PMSET_TIMEOUT_MS`, `CAFFEINATE_WAKE_TIMEOUT_MS`, `parsePmsetBatteryOutput` | 2 | `src/main/services/mac-power-control.ts` |
| `MAC_WINDOW_JXA_TIMEOUT_MS`, `LIST_APPS_JXA_SCRIPT`, `LIST_WINDOW_TITLES_JXA_SCRIPT`, `FOCUS_APP_JXA_SCRIPT`, `APPLY_WINDOW_LAYOUT_JXA_SCRIPT` | 2 | `src/main/services/mac-window-control.ts` |
| `isAllowedCompanionHostHeader`, `isTailnetIpv4`, `isLoopbackIp`, `resolveMacComputerName` | 2 | `src/main/services/mobile-companion.ts` |
| `MAX_DROP_ITEMS`, `MAX_DROP_FILE_BYTES`, `MAX_DROP_TEXT_BYTES`, `detectDropMime`, `isImageMime`, `isLikelyHttpUrl` (+4) | 2 | `src/main/services/mobile-drop-store.ts` |
| `resolveResourceSubdir` | 2 | `src/main/services/resource-paths.ts` |
| `MAX_ENVELOPE_DEDUP`, `STABILITY_RESET_MS`, `FAST_RECONNECT_MS`, `BASE_BACKOFF_MS`, `MAX_BACKOFF_MS`, `WAKE_CHECK_INTERVAL_MS` (+7) | 2 | `src/main/slack/listener.ts` |
| `WINDOW_BG_DARK`, `WINDOW_BG_LIGHT`, `isWithinDndWindow`, `resolveWindowTheme` | 2 | `src/main/window-tray.ts` |
| `extractContextMentionIds`, `detectActiveMentionQuery`, `filterMentionCandidates`, `applyMentionSelection`, `insertMentionTriggerAtCursor`, `countMentionOccurrencesBefore` (+2) | 2 | `src/renderer/features/slack/slack-mentions.ts` |
| `loadCachedSlackDoctor`, `saveCachedSlackDoctor`, `clearCachedSlackDoctor` | 2 | `src/renderer/lib/slack-doctor-cache.ts` |
| `validateDesktopUpdateUrl`, `compareSemver`, `resolvePackagedAppBundlePath`, `readEmbeddedRuntimeFingerprint`, `selectDesktopUpdateMode`, `assertExtractedTreeContained` | 1 | `src/main/services/desktop-updater.ts` |
| `MobileUpdateManifestSchema`, `defaultMobileUpdatesDir`, `readLatestMobileUpdate` | 1 | `src/main/services/mobile-update-store.ts` |
| `EMBEDDED_SUPPORT_DIR`, `EMBEDDED_HOST_APP`, `EMBEDDED_SERVICE_LABEL`, `EMBEDDED_SERVER_LABEL`, `EMBEDDED_SERVICE_PLIST_PATH`, `EMBEDDED_SERVER_PLIST_PATH` (+14) | 1 | `src/main/services/rustdesk.ts` |
| `SSH_OUTPUT_FLUSH_INTERVAL_MS`, `SSH_OUTPUT_MAX_BUFFER_BYTES`, `MAX_TUNNEL_STDERR_BYTES`, `appendBoundedStderr`, `resolvePtyHelperPath` | 1 | `src/main/services/ssh-pty.ts` |
| `EMBEDDED_SOCKET_PATH`, `EMBEDDED_LAUNCH_DAEMON_LABEL`, `EMBEDDED_PLIST_PATH`, `EMBEDDED_STATE_DIR`, `EMBEDDED_INSTALLED_BIN_DIR`, `EMBEDDED_LOG_DIR` (+5) | 1 | `src/main/services/tailscale.ts` |
| `runSlackDoctor` | 1 | `src/main/slack/api/doctor.ts` |
| `buildPresetReactionOptions` | 1 | `src/main/slack/api/reactions.ts` |
| `MAX_FILE_PREVIEW_CACHE_ENTRIES`, `MAX_FILE_PREVIEW_CACHE_BYTES` | 1 | `src/main/slack/inbox-service.ts` |
| `SPACEFOLD_ORB_FRAG_SHADER`, `subscribeOrbRender`, `resetSharedOrbRendererForTest` | 1 | `src/renderer/lib/orb-renderer.ts` |
| `MAX_QR_BYTE_LENGTH`, `encodeQrMatrix`, `qrMatrixToSvgPath` | 1 | `src/renderer/lib/qr-svg.ts` |
