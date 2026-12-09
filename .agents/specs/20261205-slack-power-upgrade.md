# Spec Contract: Slack Module Full-Stack Upgrade (Desktop + Mobile)

**Date**: 2026-12-05
**Repos**:
- Desktop (Mac Electron): `spacefold-desk`
- Mobile (Android Flutter): `remotedesk`

## Scope (All 4 Categories)

### 1. Information Fidelity & Daily Efficiency
1. **Inline Image & Attachment Previews (No Token Leak)**:
   - Ingest & context fetch extract `files[]` metadata (`id`, `name`, `mimetype`, `size`, `isImage`) and store private URLs (`thumb_720`/`thumb_480`/`url_private`) exclusively server-side (SQLite `files_json` + bounded `contextFileCache`). Public `SlackTodoItem.files` and `SlackContextMessage.files` omit private URLs.
   - Main-process proxy (`fetchSlackFilePreview` IPC returning base64 `dataUrl`, plus `GET /api/v1/slack/files/preview?todoId=&fileId=` Bearer-authenticated binary route on Mobile Companion):
     - Resolves `{ todoId, fileId }` exclusively from server-side SQLite + `contextFileCache` (NEVER accepts client-supplied URLs).
     - Enforces HTTPS + host allowlist (`files.slack.com`, `*.slack.com`, `*.slack-edge.com`), manual redirect check (<= 3 hops, strips `Authorization` on `*.slack-edge.com`, rejects all other hosts), strict image MIME allowlist (`image/png`, `image/jpeg`, `image/gif`, `image/webp`), magic-byte verification, and 4 MB hard byte cap.
     - Bounded in-memory LRU cache (max 32 images, 24 MB cap).
   - Desktop (`SlackMessageThread`) & Mobile (`SlackTodoDetailPage`): render inline image thumbnails + tap/click fullscreen lightbox modal + non-image file chips (filename + size).
2. **Existing Message Emoji Reactions + Toggle Remove (`reactions.remove`)**:
   - Extract `reactions[]` (`emoji`, `count`, `reactedByMe`, optional custom `imageUrl`) on sync, context fetch, and local updates; persist target message reactions in SQLite `reactions_json`.
   - Extend `reactSlackTodo` / `POST /api/v1/slack/todos/:id/react` with `remove?: boolean` (default `false`) and `targetTs?: string` (default `todo.messageTs`), preserving `confirmed: true` guard.
   - `remove: true` calls `reactions.remove` (`no_reaction` treated as idempotent success) and does NOT auto-mark todo done; clicking an already-reacted pill toggles it off, clicking an unreacted pill adds it.
3. **Local Instant Search + Source Filter + Batch Channel Clear**:
   - Left sidebar (Desktop `SlackTodoSidebar`) & Mobile (`SlackInboxPage`): compact search input (Desktop `⌘F` / `/` focus) matching sender/channel/body, plus source filter pills (`全部 / 私信 / @我`).
   - Channel group headers expose batch `整组完成` / `忽略` with confirmation modal (`SpacefoldModal` on Desktop, AlertDialog on Mobile) and Undo Toast restoring previous statuses via `batchUpdateSlackTodoStatus` / `POST /api/v1/slack/todos/batch-status`.
4. **Cross-Device Persisted Drafts + `@mention` Sync**:
   - SQLite table `todo_drafts (todo_id INTEGER PRIMARY KEY, draft_text TEXT NOT NULL, picked_mentions_json TEXT NOT NULL, updated_at INTEGER NOT NULL)`.
   - IPC (`listSlackDrafts`, `saveSlackDraft`) + Mobile Companion REST (`GET /api/v1/slack/drafts`, `PUT /api/v1/slack/drafts/:todoId`, `DELETE /api/v1/slack/drafts/:todoId`) + live `draft_updated` push event (IPC + SSE).
   - Successful `replyTodo` automatically clears `todo_drafts` for that `todoId` and broadcasts `draft_updated: null`.

### 2. Advanced AGY Writing & Reading
1. **Long-Thread 3-Bullet Summary ("AGY 摘要")**:
   - Add `action: 'summarize'` (read-only; does not require non-empty `draftText`; never overwrites composer; never sends to Slack) producing 3 concise Chinese bullets (`争论点 / 现状 / 需拍板项`) displayed in a collapsible local summary card inside context view on Desktop & Mobile.
2. **AGY Streaming Output + Tone Presets**:
   - Run `agy --disable-slash-commands --sandbox --model ... --effort ... --print-timeout ... --input-format text --output-format stream-json` via `spawn`, parsing verified NDJSON lines (`event === 'step_update'` with `step_update.step_type === 'agent_response'` and `text_delta`, plus `event === 'result'`).
   - Broadcast incremental `assist_stream` events over `SLACK_EVENT` IPC & Mobile Companion SSE so Desktop & Mobile show live streaming draft/summary text as tokens arrive.
   - Add compact tone presets (`default`, `concise` 简短确认, `polite_decline` 礼貌推迟, `ask_details` 追问细节, `pro_en` 专业英文) alongside AGY action controls.
3. **Personal Reply Style Memory (`slackAgyStylePrompt`)**:
   - Persisted in `DeskPreferences` (`max 1000 chars`), editable in `SettingsView -> Slack 与 AGY`, safely injected into AGY prompt template as passive `<user_style_preference>` instructions.

### 3. Noise Reduction & Live Message Lifecycle
1. **Socket Mode `message_changed` & `message_deleted` Sync**:
   - Handle `subtype === 'message_changed'`: update existing todo's `text`, `display_text`, `files_json`, `edited_at`, `updated_at` in SQLite and emit `todos_updated`.
   - Handle `subtype === 'message_deleted'`: set `is_deleted = 1`, `updated_at` in SQLite and emit `todos_updated`; Desktop & Mobile render an explicit "原消息已在 Slack 中撤回" banner and disable accidental reply.
2. **Visual Channel/Bot Mute, Allowed Bots & Notification DND**:
   - Persist `slackMutedChannelIds`, `slackMutedChannelNames`, `slackMutedBotIds`, `slackAllowedBotIds`, `slackNotifyDmOnly`, `slackDndStart`, `slackDndEnd` in `DeskPreferences`.
   - Wire into `evaluateSlackMessage` (`mutedChannelIds`, `mutedBotIds`, merged `allowedBotIds` from env + prefs) during both realtime Socket Mode and manual sync, and into `WindowTrayController.showSlackNotification` (DM-only filter + DND HH:MM window supporting midnight wrap e.g. `22:00`–`08:30`).
   - Quick "静音此频道" / "屏蔽此 Bot" actions on message header + management UI in `SettingsView -> Slack 与 AGY`.
3. **Flexible Snooze Presets & Custom Time**:
   - Expand `parseSnoozeUntil` with `'today_18'` (today 18:00 if >5m ahead, else tomorrow 18:00) and `'tomorrow_0930'` (tomorrow 09:30), plus existing `'30m'`, `'1h'`, `'tomorrow'`, and custom epoch ms / ISO timestamps.
   - Desktop & Mobile snooze menus offer `30 分钟 / 1 小时 / 今天 18:00 / 明早 09:30 / 自定义时间…`.

### 4. Mobile Parity & Polish
1. **Mobile Compact Formatting Toolbar**:
   - Add compact inline formatting strip (`B`, `I`, `S`, `code`, `codeblock`, `link`) + live mrkdwn preview toggle to `SlackTodoDetailPage`.
2. **Mobile Optional Android Background Notification Service**:
   - Opt-in toggle (`后台消息提醒`) in `SlackInboxPage` persisted in `SlackCompanionStore`.
   - Dedicated Android Kotlin `MethodChannel('com.spacefold.mobile/slack_notifications')` (`SlackNotificationChannel.kt`) + lightweight `SlackKeepAliveService.kt` (`foregroundServiceType="specialUse"`), requesting `POST_NOTIFICATIONS` on Android 13+, posting incoming `@mention`/DM alerts, and deep-linking tapped notifications directly into `SlackTodoDetailPage(todoId)` via `MainActivity.onNewIntent`.
3. **Desktop Companion Polish**:
   - Add `SpacefoldModal` confirmation for single-device 「吊销」 in `SlackSettingsSection.tsx`.
   - Resolve macOS localized `ComputerName` via `scutil --get ComputerName` (async cached, fallback `os.hostname()`) in `mobile-companion.ts`.

## Non-Negotiable Invariants
- `confirmed: true` literal guard on `replyTodo` and `reactTodo` (both add and remove).
- `retries: 0` on mutating Slack API writes (`chat.postMessage`, `reactions.add`, `reactions.remove`).
- Tailnet `100.64.0.0/10` fail-closed bind & `0o600` SHA-256 token storage unchanged.
- Zero purple hex/classes, zero `animate-spin`/`animate-pulse`, zero `/opacity` on pre-alpha `bg-sf-*`.
- Zero personal absolute home path or real Slack token leaks.
