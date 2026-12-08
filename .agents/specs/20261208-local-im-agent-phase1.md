# Phase 1 Spec: `local-im-agent` Telegram-Style Agent IM & Spacefold Desk Native Integration

## Locked Product Decisions
1. **Engine & UI split**: Core IM engine, WAL SQLite store (`im.db`), `pts` sync protocol, and `LocalImAdapter` live in `local-im-agent`. Native UI lives inside `spacefold-desk` (Electron/React — zero WebView).
2. **Conversation model**: Hybrid Telegram model — Folders (`all | chats | topics | channels`), independent Assistant DMs (`dm`), optional multi-Topic Forum groups (`forum` + `im_topics`), and 4 built-in Proactive Push Channels (`channel:briefing`, `channel:alerts`, `channel:cron`, `channel:intel`).
3. **Daemon lifecycle (Decision 2A)**: `local-im-agent` runs as an external persistent local process; `spacefold-desk` auto-connects over loopback (`127.0.0.1`), reconnects automatically, and exposes URL/Token config & live status in Settings.
4. **Mobile roadmap compatibility (Decision 1A)**: `spacefold-desk` `MobileCompanionServer` proxies `/api/v1/im/*` and multiplexes `im_pts` / `im_stream` events onto the existing `/api/v1/bridge/events` SSE so Phase 2 mobile (`[设备 | 收件箱 | IM | AGY]`) needs zero extra ports or second pairing.
5. **Security & public-repo hygiene**:
   - `local-im-agent` IM API strictly serves loopback (`127.0.0.1` / `[::1]`) and enforces `timingSafeEqual` Bearer token auth when `LOCAL_IM_TOKEN` or `ADMIN_TOKEN` is configured; always rejects cross-site browser `Origin` / `Sec-Fetch-Site`.
   - `spacefold-desk` `LocalImBridgeService` fail-closed rejects any non-loopback `localImUrl` or non-`http:` scheme, encrypts `localImToken` via Electron `safeStorage` (or `0600` secret file fallback in tests) and never exposes plaintext token to renderer or logs.
   - Zero personal names, tokens, or hardcoded user home paths anywhere in tracked files.

---

## Shared Wire Protocol (`/api/im/v1/*` ↔ `spacefold-desk` `/api/v1/im/*`)

### Core Types (`src/shared/local-im-types.ts`)
- `LocalImFolder = 'all' | 'chats' | 'topics' | 'channels'`
- `LocalImChatKind = 'dm' | 'forum' | 'channel'`
- `LocalImMessageKind = 'text' | 'stream' | 'approval' | 'picker' | 'file' | 'alert' | 'system'`
- `LocalImReactionState = 'working' | 'queued' | 'done' | 'error' | null`
- `LocalImMessageStatus = 'sending' | 'sent' | 'streaming' | 'final' | 'failed' | 'aborted'`
- `LocalImBackend = 'antigravity' | 'codex'`
- `LocalImEffort = 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra'`

Entities:
- `LocalImChat`: `{ id, kind, title, subtitle?, avatarGlyph?, folder: 'chats' | 'topics' | 'channels', pinnedRank: number, mutedUntil: number | null, defaultBackend?, defaultModel?, defaultEffort?, workspacePath?, personaKey?, sessionKey?, unreadCount: number, readSeq: number, lastSeq: number, lastMessagePreview?, lastMessageAt?, draftText?, draftReplyToId?: string | null, isRunning: boolean, hasPendingApproval: boolean, topicCount?: number, createdAt: string, updatedAt: string }`
- `LocalImTopic`: `{ id, chatId, title, iconGlyph?, status: 'open' | 'closed', pinnedRank: number, sessionKey: string, unreadCount: number, readSeq: number, lastSeq: number, lastMessagePreview?, lastMessageAt?, draftText?, draftReplyToId?: string | null, isRunning: boolean, hasPendingApproval: boolean, createdAt: string, updatedAt: string }`
- `LocalImAttachment`: `{ id, messageId?: string, kind: 'image' | 'file' | 'audio' | 'video', name: string, mimeType: string, sizeBytes: number, sha256?: string, width?: number, height?: number, url: string, thumbUrl?: string }`
- `LocalImQuotedMessage`: `{ id: string, senderRole: 'user' | 'assistant' | 'system', senderName?: string, preview: string }`
- `LocalImCardData`: `{ traceSteps?: Array<{ id: string; title: string; status: 'in_progress' | 'complete' | 'error'; durationSeconds?: number }>, footerText?: string, retryKey?: string, approval?: { sessionKey: string; status: 'pending' | 'approved' | 'rejected'; decidedAt?: string; decidedBy?: string }, picker?: { kind: 'model' | 'effort'; sessionKey: string; activeBackend: LocalImBackend; activeEffort?: string; choices?: Array<{ backend: LocalImBackend; slug: string; label: string; active: boolean }>; efforts: string[] }, showStopButton?: boolean }`
- `LocalImMessage`: `{ id: string, seq: number, chatId: string, topicId?: string | null, clientMsgId?: string | null, senderRole: 'user' | 'assistant' | 'system', senderName?: string, msgKind: LocalImMessageKind, textMd: string, card?: LocalImCardData | null, replyToId?: string | null, replyTo?: LocalImQuotedMessage | null, attachments: LocalImAttachment[], reactionState: LocalImReactionState, status: LocalImMessageStatus, createdAt: string, editedAt?: string | null }`
- `LocalImSessionRuntime`: `{ sessionKey: string, backend: LocalImBackend, model?: string, effort?: LocalImEffort, workspacePath: string, personaKey?: string, status: 'idle' | 'running' | 'awaiting_approval' | 'completed' | 'failed', approvalState: 'none' | 'awaiting_approval' | 'approved', availableBackends: LocalImBackend[], availableModels: Record<LocalImBackend, Array<{ slug: string; label: string; shortLabel?: string }>>, availableEfforts: Record<LocalImBackend, LocalImEffort[]>, cdAllowedRoots: string[] }`
- `LocalImStatus`: `{ connected: boolean, url: string, hasToken: boolean, version?: string, latestPts: number, unreadTotal: number, activeRunsCount: number, error?: string | null, defaultBackend?: LocalImBackend, defaultModel?: string, defaultEffort?: LocalImEffort }`

### HTTP Endpoints (served on `local-im-agent` at `/api/im/v1/*`, proxied on `spacefold-desk` MobileCompanionServer at `/api/v1/im/*`)
- `GET /status`
- `GET /sync?sincePts=<n>` -> `{ latestPts, fullResyncRequired, events: LocalImPtsEvent[], snapshot?: { chats: LocalImChat[], topics: LocalImTopic[] } }`
- `GET /chats?folder=<all|chats|topics|channels>` -> `{ latestPts, chats: LocalImChat[] }`
- `POST /chats` -> `{ kind: 'dm' | 'forum', title, subtitle?, avatarGlyph?, defaultBackend?, defaultModel?, defaultEffort?, workspacePath?, personaKey? }` -> `{ chat, pts }`
- `PATCH /chats/:chatId` -> `{ title?, subtitle?, pinnedRank?, mutedUntil?, defaultBackend?, defaultModel?, defaultEffort?, workspacePath?, personaKey? }` -> `{ chat, pts }`
- `DELETE /chats/:chatId` -> `{ ok: true, pts }` (rejects deleting `assistant:main` and `channel:*`)
- `GET /chats/:chatId/topics` -> `{ topics: LocalImTopic[] }`
- `POST /chats/:chatId/topics` -> `{ title, iconGlyph? }` -> `{ topic, pts }`
- `PATCH /chats/:chatId/topics/:topicId` -> `{ title?, status?, pinnedRank? }` -> `{ topic, pts }`
- `GET /chats/:chatId/session?topicId=<id>` -> `{ session: LocalImSessionRuntime }`
- `GET /chats/:chatId/messages?topicId=<id>&beforeSeq=<n>&limit=<n>` -> `{ messages: LocalImMessage[], hasMore: boolean, latestPts: number, session: LocalImSessionRuntime }`
- `POST /chats/:chatId/messages` -> `{ text, topicId?, clientMsgId, replyToId?, attachmentIds? }` -> `{ message: LocalImMessage, deduplicated: boolean, pts: number }`
- `POST /chats/:chatId/actions` -> discriminated union:
  - `{ type: 'approval', approved: boolean, messageId?: string, topicId?: string }`
  - `{ type: 'model_select', backend: LocalImBackend, model?: string, switchBackend?: boolean, messageId?: string, topicId?: string }`
  - `{ type: 'effort_select', backend: LocalImBackend, effort?: LocalImEffort, messageId?: string, fromModelPanel?: boolean, topicId?: string }`
  - `{ type: 'stop', topicId?: string }`
  - `{ type: 'retry', retryKey: string, topicId?: string }`
  - `{ type: 'workspace_set', workspacePath: string, topicId?: string }`
- `PUT /chats/:chatId/read` -> `{ topicId?, readSeq }` -> `{ unreadCount, pts }`
- `PUT /chats/:chatId/draft` -> `{ topicId?, text, replyToId? }` -> `{ ok: true, pts }`
- `POST /attachments` -> JSON `{ name, mimeType, dataBase64 }` or raw binary with `X-Filename` & `Content-Type` (max 16 MiB) -> `{ attachment: LocalImAttachment }`
- `GET /attachments/:attachmentId` -> streams validated file bytes (`X-Content-Type-Options: nosniff`)
- `GET /search?q=<query>&chatId=<optional>&limit=<n>` -> `{ results: Array<{ message: LocalImMessage, chatId: string, chatTitle: string, topicId?: string | null, topicTitle?: string, snippet: string }> }`
- `GET /events` -> SSE stream emitting:
  - `event: im_ready` (`{ latestPts }`)
  - `event: im_pts` (`{ pts, eventType, chatId, topicId?, payload }`)
  - `event: im_stream` (`{ chatId, topicId?, messageId, textMd, traceSteps?, status, activeTool? }`)

### Seeded Default Chats (`local-im-agent`)
- `assistant:main` (`dm`, folder `chats`, `pinnedRank: 100`, `主助手`)
- `channel:briefing` (`channel`, folder `channels`, `早报频道`)
- `channel:alerts` (`channel`, folder `channels`, `pinnedRank: 50`, `系统告警`)
- `channel:cron` (`channel`, folder `channels`, `定时任务`)
- `channel:intel` (`channel`, folder `channels`, `情报雷达`)

---

## Disjoint Worker Ownership (Phase 1)
1. **`author-engine`** (`local-im-agent` exclusively):
   - `src/core/types.ts` (add `"localim"` to `ChannelPlatform`, `LocalImChannelConfig`)
   - `src/config.ts` (parse `LOCAL_IM_*` env, enabled by default unless `LOCAL_IM_ENABLED=false`)
   - `src/channels/localim/*` (`localImStore.ts`, `localImAdapter.ts`, `localImRoutes.ts`, `index.ts`)
   - `src/admin/adminServer.ts` & `src/admin/adminTypes.ts` (mount `/api/im/v1/*` routes cleanly, add `"localim"` to `CHANNEL_PLATFORMS`)
   - `src/index.ts` (instantiate & start `LocalImStore` + `LocalImAdapter`, register in `orchestrator`, wire proactive channel mirroring for alerts/briefings/cron/intel)
   - `test/localIm*.test.ts` (focused unit & HTTP/SSE integration tests)
2. **`author-desk-bridge`** (`spacefold-desk` backend + shared + preload + settings):
   - `src/shared/local-im-types.ts`, `src/shared/types.ts`, `src/shared/ipc-channels.ts`
   - `src/main/services/local-im-bridge.ts`, `src/main/services/local-im-bridge.test.ts`
   - `src/main/ipc/local-im.ts`, `src/main/ipc/index.ts`, `src/main/index.ts`, `src/main/window-tray.ts`
   - `src/main/services/preferences.ts`, `src/main/services/mobile-companion.ts`, `src/main/services/mobile-companion.test.ts`
   - `src/preload/index.ts`
   - `src/renderer/features/settings/GeneralSettingsSection.tsx` (or `LocalImSettingsCard` embedded cleanly in Settings)
3. **`author-desk-ui`** (`spacefold-desk` renderer IM UI):
   - `src/renderer/features/im/*` (3-column Telegram-style Agent IM view, folders rail, chats & topics list, message stream with streaming/trace accordion/approval card/inline picker/quote-reply/attachments/`file:///` chips + artifact preview modal, `/` command palette, context pill header, new assistant/forum/topic modal, search bar, all 4 states Loading/Empty/Error/Normal, Obsidian & Porcelain monochrome tokens — ZERO purple, ZERO nested `backdrop-blur`)
   - `src/renderer/App.tsx` (add `im` nav tab `Agent IM` `⌘4`, shift Settings to `⌘5`, unread badge, lazy load `LocalImView`)
   - `src/renderer/components/ui/CosmicIcon.tsx` (if adding 1 crisp monochrome glyph for Agent IM)
   - `src/renderer/features/im/*.test.tsx` (focused component/state tests)
