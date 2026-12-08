import { execFile } from 'node:child_process';
import {
  createHash,
  randomBytes,
  randomInt,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { createReadStream, readFileSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { homedir, hostname } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import {
  AgyCreateSessionInputSchema,
  AgyEffortLevelSchema,
  AgyForkDesktopInputSchema,
  AgyPermissionRespondInputSchema,
  AgyPromptInputSchema,
  AgySessionConfigInputSchema,
  DEFAULT_MOBILE_COMPANION_PORT,
  LOCAL_IM_MAX_ATTACHMENT_BYTES,
  LocalImActionPayloadSchema,
  LocalImChannelActionPayloadSchema,
  LocalImCreateChatInputSchema,
  LocalImCreateTopicBodySchema,
  LocalImFolderSchema,
  LocalImIdSchema,
  LocalImManagedChannelIdSchema,
  LocalImMarkReadBodySchema,
  LocalImPatchChatBodySchema,
  LocalImPatchTopicBodySchema,
  LocalImSaveDraftBodySchema,
  LocalImSendMessageBodySchema,
  LocalImUploadAttachmentInputSchema,
  MAX_AGY_PROMPT_BODY_BYTES,
  MAX_KEEP_AWAKE_MINUTES,
  MacWindowLayoutSchema,
  MobileDropFileActionSchema,
  MobileDropTextActionSchema,
  SlackAgyConfigInputSchema,
  SlackAgyModelInputSchema,
  SlackPickedMentionSchema,
  SlackPreferencesPatchSchema,
  SlackReplyAssistActionSchema,
  SlackReplyAssistContextItemSchema,
  SlackReplyAssistToneSchema,
  SlackTodoFilterSchema,
  SlackTodoStatusSchema,
  createEmptySlackCounts,
  type ActionResult,
  type AgyCreateSessionInput,
  type AgyDirectoryListing,
  type AgyEffortLevel,
  type AgyFilePreview,
  type AgyPermissionDecision,
  type AgyPromptInput,
  type AgyPushEvent,
  type AgySessionConfigInput,
  type AgySessionDetail,
  type AgySessionSummary,
  type AgyStatus,
  type LocalImActionInput,
  type LocalImActionResponseData,
  type LocalImChannelActionResponseData,
  type LocalImChannelFeed,
  type LocalImCreateChatData,
  type LocalImCreateChatInput,
  type LocalImCreateTopicData,
  type LocalImCreateTopicInput,
  type LocalImDeleteChatData,
  type LocalImFolder,
  type LocalImGetChannelFeedInput,
  type LocalImGetMessagesData,
  type LocalImGetMessagesInput,
  type LocalImGetSessionData,
  type LocalImGetSessionInput,
  type LocalImListChatsData,
  type LocalImListTopicsData,
  type LocalImMarkReadData,
  type LocalImMarkReadInput,
  type LocalImPatchChatData,
  type LocalImPatchChatInput,
  type LocalImPatchTopicData,
  type LocalImPatchTopicInput,
  type LocalImPushEvent,
  type LocalImResult,
  type LocalImRunChannelActionInput,
  type LocalImSaveDraftData,
  type LocalImSaveDraftInput,
  type LocalImSearchData,
  type LocalImSearchInput,
  type LocalImSendMessageData,
  type LocalImSendMessageInput,
  type LocalImStatus,
  type LocalImSyncResponse,
  type LocalImUploadAttachmentData,
  type LocalImUploadAttachmentInput,
  type MobileBridgePushEvent,
  type MobileClipboardKind,
  type MobileClipboardSource,
  type MobileClipboardState,
  type MobileCompanionStatus,
  type MobileDropActionResult,
  type MobileDropBatchSendResult,
  type MobileDropFileAction,
  type MobileDropItem,
  type MobileDropSendTextInput,
  type MobileDropTextAction,
  type MobilePairedDevice,
  type MobilePairingResult,
  type MobilePairingSession,
  type SlackActionResult,
  type SlackAgyConfigInput,
  type SlackContextResult,
  type SlackDraftsResult,
  type SlackFrequentReactionsResult,
  type SlackListResult,
  type SlackListenerState,
  type SlackMentionTargetsResult,
  type SlackPreferencesPatch,
  type SlackPushEvent,
  type SlackReplyAssistResult,
  type SlackSyncHours,
  type SlackTodoCounts,
} from '../../shared/types';
import { redactSlackTokens } from '../slack/env';
import type {
  AgyBridgeResult,
  AgyConfigUpdatedData,
  AgyPermissionRespondedData,
  AgyPromptAcceptedData,
} from './agy-acp-bridge';
import type {
  BuildDesktopForkContextResult,
  GetDesktopMessagesResult,
  ListDesktopSessionsOptions,
  ListDesktopSessionsResult,
} from './agy-desktop-history';
import {
  isUnsafeInlineAttachmentMime,
  type LocalImAttachmentDownloadResult,
  type LocalImAttachmentStreamResult,
} from './local-im-bridge';
import { MacPowerControl, type MacPowerControlLike } from './mac-power-control';
import { MacWindowControl, type MacWindowControlLike } from './mac-window-control';
import {
  MAX_DROP_TEXT_BYTES,
  MobileDropStore,
  buildContentDisposition,
  defaultMobileDropStorageDir,
} from './mobile-drop-store';
import { defaultMobileUpdatesDir, readLatestMobileUpdate } from './mobile-update-store';
import { validateExternalUrl } from './net-validation';

const execFileAsync = promisify(execFile);

const DEVICES_FILENAME = 'mobile-companion-devices.json';
const TSNET_LOOPBACK_IPV4_HOST_RE = /^127\.0\.0\.1:(\d{1,5})$/;
const TSNET_LOOPBACK_IPV6_HOST_RE = /^\[::1\]:(\d{1,5})$/;

/**
 * Validates HTTP `Host` headers against the companion bind address while allowing pure IP-literal
 * loopback forwarding headers (`127.0.0.1:<1..65535>` / `[::1]:<1..65535>`) produced by embedded
 * mobile `tsnet` local TCP port forwarding (after Tailnet 100.64.0.0/10 source-IP and anti-browser
 * `Origin`/`Sec-Fetch-Site` guards have already passed). Never permits DNS hostnames such as
 * `localhost` or attacker domains in production (`allowLoopbackForTest: false`), blocking DNS
 * rebinding completely.
 */
export function isAllowedCompanionHostHeader(
  rawHost: string | undefined,
  options: {
    readonly bindHost: string | null;
    readonly boundPort: number;
    readonly allowLoopbackForTest: boolean;
  },
): boolean {
  if (!rawHost) {
    return false;
  }
  const trimmed = rawHost.trim().toLowerCase();
  if (trimmed.length === 0 || /[\s/\\@?#]/.test(trimmed)) {
    return false;
  }

  // Allow exact pure IP-literal loopback forward headers (`127.0.0.1:<port>` or `[::1]:<port>`)
  // emitted by mobile embedded `tsnet` EnsureForward transparent TCP tunnels.
  const tsnetMatch =
    TSNET_LOOPBACK_IPV4_HOST_RE.exec(trimmed) ?? TSNET_LOOPBACK_IPV6_HOST_RE.exec(trimmed);
  if (tsnetMatch) {
    const portNum = Number(tsnetMatch[1]);
    return Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535;
  }

  let parsed: URL;
  try {
    parsed = new URL(`http://${trimmed}`);
  } catch {
    return false;
  }
  if (
    parsed.username !== '' ||
    parsed.password !== '' ||
    parsed.pathname !== '/' ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    return false;
  }
  const hostname = stripIpv4MappedPrefix(parsed.hostname.replace(/^\[|\]$/g, ''));
  const expectedHost = options.bindHost
    ? stripIpv4MappedPrefix(options.bindHost).toLowerCase()
    : null;
  if (!expectedHost) {
    return false;
  }
  const hostMatches =
    hostname === expectedHost ||
    (options.allowLoopbackForTest &&
      isLoopbackIp(expectedHost) &&
      (hostname === 'localhost' || isLoopbackIp(hostname)));
  if (!hostMatches) {
    return false;
  }
  const actualPort = parsed.port.length > 0 ? Number(parsed.port) : 80;
  return actualPort === options.boundPort;
}
const PAIRING_TTL_MS = 5 * 60 * 1000;
const MAX_PAIR_FAILURES = 5;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_CLIPBOARD_TEXT_BYTES = 256 * 1024;
const MAX_CLIPBOARD_RESTORE_TEXT_BYTES = 1024 * 1024;
const MAX_CLIPBOARD_RESTORE_MS = 3_000;
const MAX_CLIPBOARD_IMAGE_BYTES = 16 * 1024 * 1024;
const DEFAULT_CLIPBOARD_POLL_MS = 1_000;
const ALLOWED_CLIPBOARD_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);
const MAX_SSE_CLIENTS = 16;
const MAX_SSE_WRITE_BUFFER_BYTES = 512 * 1024;
const SSE_KEEPALIVE_INITIAL_DELAY_MS = 15_000;
const DEFAULT_SSE_HEARTBEAT_MS = 25_000;
const DEFAULT_RETRY_INTERVAL_MS = 5_000;
const DEFAULT_PAIR_RATE_LIMIT_WINDOW_MS = 60_000;
const DEFAULT_PAIR_RATE_LIMIT_MAX = 20;
const MAX_RATE_LIMIT_TRACKED_IPS = 256;
const LAST_USED_PERSIST_THROTTLE_MS = 60_000;
const TAILNET_BIND_ERROR_MESSAGE = '未检测到 Tailnet 100.x 网卡地址，请先连接 Tailscale';

const DECIMAL_OCTET_RE = /^(?:0|[1-9]\d{0,2})$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

const StoredMobileDeviceSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(80),
  tokenHash: z.string().regex(SHA256_HEX_RE),
  createdAt: z.number(),
  lastUsedAt: z.number().nullable(),
});

const StoredDevicesFileSchema = z.object({
  version: z.literal(1),
  devices: z.array(StoredMobileDeviceSchema),
});

type StoredMobileDeviceRecord = z.infer<typeof StoredMobileDeviceSchema>;

const PairRequestBodySchema = z.object({
  code: z.string().regex(/^\d{6}$/, '配对码必须为 6 位数字'),
  deviceName: z.string().trim().min(1, '设备名称不能为空').max(80, '设备名称过长'),
});

const TodoStatusBodySchema = z.object({
  status: SlackTodoStatusSchema,
  until: z
    .string()
    .nullish()
    .transform((v) => v ?? undefined),
  note: z
    .string()
    .max(300)
    .nullish()
    .transform((v) => v ?? undefined),
});

const BatchStatusBodySchema = z.object({
  todoIds: z.array(z.number().int().positive()).min(1).max(200),
  status: SlackTodoStatusSchema,
  until: z
    .string()
    .nullish()
    .transform((v) => v ?? undefined),
  note: z
    .string()
    .max(300)
    .nullish()
    .transform((v) => v ?? undefined),
});

const SaveDraftBodySchema = z.object({
  draftText: z.string().max(4000),
  pickedMentions: z
    .array(SlackPickedMentionSchema)
    .max(64)
    .nullish()
    .transform((v) => v ?? []),
});

const SyncBodySchema = z.object({
  hours: z
    .number()
    .positive()
    .max(168)
    .nullish()
    .transform((v) => v ?? undefined),
});

const ReplyBodySchema = z.object({
  text: z.string().trim().min(1, '回复内容不能为空').max(4000, '回复内容过长'),
  sendToMainChannel: z.boolean().default(false),
  confirmed: z.literal(true),
});

const ReactBodySchema = z.object({
  emoji: z.string().trim().min(1, '表情名称不能为空').max(64, '表情名称过长'),
  markDone: z.boolean().default(true),
  remove: z.boolean().default(false),
  targetTs: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .nullish()
    .transform((v) => v ?? undefined),
  confirmed: z.literal(true),
});

const AssistBodySchema = z.object({
  todoId: z.number().int().positive(),
  action: SlackReplyAssistActionSchema,
  draftText: z
    .string()
    .max(4000)
    .nullish()
    .transform((v) => v ?? ''),
  contextMessages: z
    .array(SlackReplyAssistContextItemSchema)
    .max(20)
    .nullish()
    .transform((v) => v ?? []),
  tone: SlackReplyAssistToneSchema.nullish().transform((v) => v ?? undefined),
  requestId: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .nullish()
    .transform((v) => v ?? undefined),
  model: SlackAgyModelInputSchema.nullish().transform((v) => v ?? undefined),
  effort: AgyEffortLevelSchema.nullish().transform((v) => v ?? undefined),
});

const BridgeClipboardTextBodySchema = z.object({
  text: z.string(),
  restorePreviousAfterMs: z
    .number()
    .int()
    .min(0)
    .max(MAX_CLIPBOARD_RESTORE_MS)
    .nullish()
    .transform((v) => v ?? undefined),
});

const BridgeKeepAwakeBodySchema = z.object({
  enabled: z.boolean(),
  durationMinutes: z
    .number()
    .int()
    .min(1)
    .max(MAX_KEEP_AWAKE_MINUTES)
    .nullish()
    .transform((v) => v ?? undefined),
});

const BridgeWindowFocusBodySchema = z
  .object({
    bundleId: z
      .string()
      .trim()
      .min(1)
      .max(256)
      .nullish()
      .transform((v) => v ?? undefined),
    pid: z
      .number()
      .int()
      .positive()
      .nullish()
      .transform((v) => v ?? undefined),
    appName: z
      .string()
      .trim()
      .min(1)
      .max(256)
      .nullish()
      .transform((v) => v ?? undefined),
    windowTitle: z
      .string()
      .max(512)
      .nullish()
      .transform((v) => v ?? undefined),
    layout: MacWindowLayoutSchema.nullish().transform((v) => v ?? 'none'),
  })
  .refine(
    (v) => v.bundleId !== undefined || v.pid !== undefined || v.appName !== undefined,
    '必须提供 bundleId、pid 或 appName 之一',
  );

const BridgeCreateTextDropBodySchema = z.object({
  kind: z.enum(['text', 'url']).default('text'),
  text: z.string().trim().min(1, '发送内容不能为空'),
  action: MobileDropTextActionSchema.nullish().transform((v) => v ?? 'inbox'),
});

/**
 * Strictly checks whether an IP literal belongs to Tailscale's CGNAT range 100.64.0.0/10
 * (100.64.0.0 through 100.127.255.255). Compatible with IPv4-mapped IPv6 (`::ffff:100.x.x.x`).
 */
export function isTailnetIpv4(rawIp: string): boolean {
  if (typeof rawIp !== 'string' || rawIp.length === 0 || rawIp !== rawIp.trim()) {
    return false;
  }
  const normalized = stripIpv4MappedPrefix(rawIp);
  const parts = normalized.split('.');
  if (parts.length !== 4) {
    return false;
  }
  const octets: number[] = [];
  for (const part of parts) {
    if (!DECIMAL_OCTET_RE.test(part)) {
      return false;
    }
    const num = Number(part);
    if (!Number.isInteger(num) || num < 0 || num > 255) {
      return false;
    }
    octets.push(num);
  }
  const [o0, o1] = octets;
  if (o0 === undefined || o1 === undefined) {
    return false;
  }
  return o0 === 100 && o1 >= 64 && o1 <= 127;
}

/**
 * Checks whether an IP literal is a local loopback address (`127.0.0.1`, `::1`, or `::ffff:127.0.0.1`).
 */
export function isLoopbackIp(rawIp: string): boolean {
  if (typeof rawIp !== 'string' || rawIp.length === 0 || rawIp !== rawIp.trim()) {
    return false;
  }
  const lowered = rawIp.toLowerCase();
  return lowered === '127.0.0.1' || lowered === '::1' || lowered === '::ffff:127.0.0.1';
}

function stripIpv4MappedPrefix(rawIp: string): string {
  if (rawIp.length > 7 && rawIp.slice(0, 7).toLowerCase() === '::ffff:') {
    return rawIp.slice(7);
  }
  return rawIp;
}

function normalizeClientIpKey(rawIp: string): string {
  return stripIpv4MappedPrefix(rawIp).toLowerCase();
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function sha256Digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function parsePositiveTodoId(raw: string): number | null {
  if (!/^[1-9]\d{0,12}$/.test(raw)) {
    return null;
  }
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

function parseBooleanQueryFlag(value: string | null): boolean {
  return value === '1' || value === 'true';
}

function defaultMacName(): string {
  const host = hostname().replace(/\.local$/i, '').trim();
  return host.length > 0 ? host : 'Spacefold Mac';
}

export interface ResolveMacComputerNameOptions {
  readonly platform?: NodeJS.Platform;
  readonly runScutil?: () => Promise<string>;
  readonly fallback?: () => string;
}

/**
 * Resolves the localized macOS ComputerName via `scutil --get ComputerName` (async, 1500ms timeout),
 * falling back to `os.hostname()` on non-macOS platforms or any execution failure.
 */
export async function resolveMacComputerName(
  options?: ResolveMacComputerNameOptions,
): Promise<string> {
  const platform = options?.platform ?? process.platform;
  const fallback = options?.fallback ?? defaultMacName;
  if (platform !== 'darwin') {
    return fallback();
  }
  try {
    const raw = options?.runScutil
      ? await options.runScutil()
      : (
          await execFileAsync('/usr/sbin/scutil', ['--get', 'ComputerName'], {
            timeout: 1500,
          })
        ).stdout;
    const trimmed = raw.trim();
    return trimmed.length > 0 ? trimmed : fallback();
  } catch {
    return fallback();
  }
}

let cachedSystemMacNamePromise: Promise<string> | null = null;

function resolveCachedMacComputerName(): Promise<string> {
  if (cachedSystemMacNamePromise === null) {
    cachedSystemMacNamePromise = resolveMacComputerName().catch(() => defaultMacName());
  }
  return cachedSystemMacNamePromise;
}

export interface MobileCompanionSlackPreferences {
  readonly slackAgyStylePrompt: string;
  readonly slackMutedChannelIds: string[];
  readonly slackMutedChannelNames: Record<string, string>;
  readonly slackMutedBotIds: string[];
  readonly slackAllowedBotIds: string[];
  readonly slackNotifyDmOnly: boolean;
  readonly slackDndStart: string;
  readonly slackDndEnd: string;
}

function createDefaultMobileSlackPreferences(): MobileCompanionSlackPreferences {
  return {
    slackAgyStylePrompt: '',
    slackMutedChannelIds: [],
    slackMutedChannelNames: {},
    slackMutedBotIds: [],
    slackAllowedBotIds: [],
    slackNotifyDmOnly: false,
    slackDndStart: '',
    slackDndEnd: '',
  };
}

export type SlackFilePreviewBytesResult =
  | {
      readonly ok: true;
      readonly bytes: Buffer;
      readonly mimetype: string;
      readonly name: string;
      readonly size: number;
    }
  | {
      readonly ok: false;
      readonly message: string;
    };

function classifyFilePreviewErrorStatus(message: string): number {
  if (/不存在|未找到|not found/i.test(message)) {
    return 404;
  }
  if (/超过|上限|过大|too large/i.test(message)) {
    return 413;
  }
  if (/无效|不支持|格式|非图片|拒绝|允许/i.test(message)) {
    return 400;
  }
  return 502;
}

export interface MobileCompanionSlackServiceLike {
  getListenerState(): SlackListenerState;
  listTodos(rawFilter: unknown): SlackListResult;
  getTodoById?(rawTodoId: unknown): SlackActionResult;
  getTodoContext(rawTodoId: unknown): Promise<SlackContextResult>;
  fetchFilePreviewBytes(rawInput: unknown): Promise<SlackFilePreviewBytesResult>;
  updateTodoStatus(rawInput: unknown): SlackActionResult;
  batchUpdateStatus(rawInput: unknown): SlackActionResult;
  listDrafts(): SlackDraftsResult;
  saveDraft(rawInput: unknown): ActionResult;
  deleteDraft(rawTodoId: unknown): ActionResult;
  syncTodos(rawHours?: unknown): Promise<SlackActionResult>;
  replyTodo(rawInput: unknown): Promise<SlackActionResult>;
  reactTodo(rawInput: unknown): Promise<SlackActionResult>;
  getFrequentReactions(rawInput?: unknown): Promise<SlackFrequentReactionsResult>;
  listMentionTargets(rawInput?: unknown): Promise<SlackMentionTargetsResult>;
  assistReply(rawInput: unknown): Promise<SlackReplyAssistResult>;
  cancelAssist(): ActionResult;
}

export interface BridgeClipboardImageData {
  readonly pngBytes: Buffer;
  readonly width: number;
  readonly height: number;
}

export type BridgeClipboardWriteImageResult =
  | { readonly ok: true; readonly width: number; readonly height: number }
  | { readonly ok: false; readonly message: string };

export interface BridgeClipboardAdapter {
  readText(): string;
  writeText(text: string): void;
  readImage(): BridgeClipboardImageData | null;
  writeImage(rawBytes: Buffer): BridgeClipboardWriteImageResult;
  /** Optional cheap pasteboard change token to skip redundant PNG re-encoding during polling. */
  getChangeToken?(): string | null;
}

function createNoopClipboardAdapter(): BridgeClipboardAdapter {
  return {
    readText: () => '',
    writeText: () => undefined,
    readImage: () => null,
    writeImage: () => ({ ok: false, message: '剪贴板适配器未就绪' }),
  };
}

function clampUtf8Text(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return text;
  }
  const buf = Buffer.from(text, 'utf8').subarray(0, maxBytes);
  return buf.toString('utf8');
}

function normalizeHeaderMime(rawHeader: string | string[] | undefined): string {
  const first = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
  if (!first) return '';
  return first.split(';')[0]?.trim().toLowerCase() ?? '';
}

function firstHeaderString(rawHeader: string | string[] | undefined): string | undefined {
  if (typeof rawHeader === 'string') return rawHeader;
  if (Array.isArray(rawHeader) && typeof rawHeader[0] === 'string') return rawHeader[0];
  return undefined;
}

function formatClipboardImageFileName(nowMs: number): string {
  const d = new Date(nowMs);
  const pad = (n: number): string => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return `clipboard-${stamp}.png`;
}

interface ClipboardSnapshot {
  readonly kind: MobileClipboardKind;
  readonly fingerprint: string;
  readonly text?: string;
  readonly textLength?: number;
  readonly imageBytes?: number;
  readonly pngBytes?: Buffer;
}

type PreviousClipboardPayload =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'image'; readonly pngBytes: Buffer }
  | { readonly kind: 'empty' };

interface PendingClipboardRestore {
  readonly timer: ReturnType<typeof setTimeout>;
  readonly expectedRev: number;
  readonly expectedFingerprint: string;
  readonly previous: PreviousClipboardPayload;
}

export interface AgyAcpBridgeLike {
  getStatus(): Promise<AgyStatus>;
  listDirectories(
    rawPath?: string,
  ): Promise<AgyBridgeResult<{ readonly listing: AgyDirectoryListing }>>;
  readFilePreview(
    rawPath: string,
    options?: { readonly startLine?: number; readonly endLine?: number },
  ): Promise<AgyBridgeResult<{ readonly file: AgyFilePreview }>>;
  listInteractiveSessions(): Promise<AgySessionSummary[]>;
  createSession(
    input: AgyCreateSessionInput,
  ): Promise<AgyBridgeResult<{ readonly session: AgySessionDetail }>>;
  getSessionDetail(
    sessionId: string,
  ): Promise<AgyBridgeResult<{ readonly session: AgySessionDetail }>>;
  sendPrompt(
    sessionId: string,
    input: AgyPromptInput,
  ): Promise<AgyBridgeResult<AgyPromptAcceptedData>>;
  cancelSession(
    sessionId: string,
  ): Promise<AgyBridgeResult<{ readonly sessionId: string; readonly cancelled: boolean }>>;
  closeSession(
    sessionId: string,
  ): Promise<AgyBridgeResult<{ readonly sessionId: string }>>;
  updateSessionConfig(
    sessionId: string,
    input: AgySessionConfigInput,
  ): Promise<AgyBridgeResult<AgyConfigUpdatedData>>;
  respondPermission(
    sessionId: string,
    permissionId: string,
    decision: AgyPermissionDecision,
  ): Promise<AgyBridgeResult<AgyPermissionRespondedData>>;
}

export interface AgyDesktopHistoryLike {
  listSessions(options?: ListDesktopSessionsOptions): Promise<ListDesktopSessionsResult>;
  getSessionMessages(
    conversationId: string,
    options?: { readonly limit?: number; readonly beforeStep?: number },
  ): Promise<GetDesktopMessagesResult>;
  buildForkContext(conversationId: string): Promise<BuildDesktopForkContextResult>;
}

export interface LocalImBridgeLike {
  refreshStatus(): Promise<LocalImStatus>;
  sync(sincePts: number): Promise<LocalImResult<LocalImSyncResponse>>;
  listChats(folder?: LocalImFolder): Promise<LocalImResult<LocalImListChatsData>>;
  createChat(input: LocalImCreateChatInput): Promise<LocalImResult<LocalImCreateChatData>>;
  patchChat(input: LocalImPatchChatInput): Promise<LocalImResult<LocalImPatchChatData>>;
  deleteChat(chatId: string): Promise<LocalImResult<LocalImDeleteChatData>>;
  listTopics(chatId: string): Promise<LocalImResult<LocalImListTopicsData>>;
  createTopic(input: LocalImCreateTopicInput): Promise<LocalImResult<LocalImCreateTopicData>>;
  patchTopic(input: LocalImPatchTopicInput): Promise<LocalImResult<LocalImPatchTopicData>>;
  getSession(input: LocalImGetSessionInput): Promise<LocalImResult<LocalImGetSessionData>>;
  getMessages(input: LocalImGetMessagesInput): Promise<LocalImResult<LocalImGetMessagesData>>;
  sendMessage(input: LocalImSendMessageInput): Promise<LocalImResult<LocalImSendMessageData>>;
  sendAction(input: LocalImActionInput): Promise<LocalImResult<LocalImActionResponseData>>;
  markRead(input: LocalImMarkReadInput): Promise<LocalImResult<LocalImMarkReadData>>;
  saveDraft(input: LocalImSaveDraftInput): Promise<LocalImResult<LocalImSaveDraftData>>;
  uploadAttachment(
    input: LocalImUploadAttachmentInput,
  ): Promise<LocalImResult<LocalImUploadAttachmentData>>;
  uploadAttachmentBuffer(input: {
    readonly name: string;
    readonly mimeType: string;
    readonly buffer: Buffer;
  }): Promise<LocalImResult<LocalImUploadAttachmentData>>;
  downloadAttachment(attachmentId: string): Promise<LocalImAttachmentDownloadResult>;
  openAttachmentStream(
    attachmentId: string,
    options?: { readonly thumb?: boolean; readonly signal?: AbortSignal },
  ): Promise<LocalImAttachmentStreamResult>;
  search(input: LocalImSearchInput): Promise<LocalImResult<LocalImSearchData>>;
  getChannelFeed(
    input: LocalImGetChannelFeedInput,
  ): Promise<LocalImResult<{ readonly feed: LocalImChannelFeed }>>;
  runChannelAction(
    input: LocalImRunChannelActionInput,
  ): Promise<LocalImResult<LocalImChannelActionResponseData>>;
}

export interface MobileCompanionServerOptions {
  readonly userDataPath: string;
  readonly mobileUpdatesDir?: string;
  readonly dropStore?: MobileDropStore;
  readonly macWindowControl?: MacWindowControlLike;
  readonly macPowerControl?: MacPowerControlLike;
  readonly agyAcpBridge?: AgyAcpBridgeLike;
  readonly agyDesktopHistory?: AgyDesktopHistoryLike;
  readonly localImBridge?: LocalImBridgeLike;
  readonly agyFallbackHomeDir?: string;
  readonly clipboardAdapter?: BridgeClipboardAdapter;
  readonly openExternalUrl?: (url: string) => Promise<void>;
  readonly onBridgeEvent?: (event: MobileBridgePushEvent) => void;
  readonly onMobileDropReceived?: (
    item: MobileDropItem,
    action: MobileDropTextAction | MobileDropFileAction,
  ) => void;
  readonly clipboardPollIntervalMs?: number;
  readonly port?: number;
  readonly enabled?: boolean;
  readonly macName?: string;
  readonly resolveMacName?: () => Promise<string | null>;
  readonly resolveBindHost: () => Promise<string | null>;
  readonly slackInboxService: MobileCompanionSlackServiceLike;
  readonly runTrackedSlackOp?: <T>(operation: () => Promise<T>) => Promise<T>;
  readonly getAgyConfig: () => { model: string; effort: AgyEffortLevel };
  readonly updateAgyConfig: (
    input: SlackAgyConfigInput,
  ) => Promise<{ model: string; effort: AgyEffortLevel }>;
  readonly getSlackPrefs?: () => MobileCompanionSlackPreferences;
  readonly updateSlackPrefs?: (
    patch: SlackPreferencesPatch,
  ) => Promise<MobileCompanionSlackPreferences>;
  readonly getSyncHours: () => SlackSyncHours;
  readonly getCounts: () => SlackTodoCounts | null;
  readonly now?: () => number;
  readonly allowLoopbackForTest?: boolean;
  readonly resolveClientIp?: (req: IncomingMessage) => string | undefined;
  readonly sseHeartbeatMs?: number;
  readonly retryIntervalMs?: number;
  readonly pairRateLimitWindowMs?: number;
  readonly pairRateLimitMax?: number;
}

interface ActivePairingState {
  readonly session: MobilePairingSession;
  failedAttempts: number;
}

type SseChannelKind = 'slack' | 'bridge';

interface SseClientEntry {
  readonly id: string;
  readonly deviceId: string;
  readonly channel: SseChannelKind;
  readonly res: ServerResponse;
}

class PayloadTooLargeError extends Error {
  constructor(message = '请求体超过 256 KB 上限') {
    super(message);
    this.name = 'PayloadTooLargeError';
  }
}

class InvalidJsonError extends Error {
  constructor() {
    super('请求体 JSON 格式无效');
    this.name = 'InvalidJsonError';
  }
}

/**
 * Tailnet-only (100.64.0.0/10) HTTP + SSE companion bridge for Spacefold Mobile.
 * Enforces fail-closed IP binding & source verification, single-use 6-digit pairing codes,
 * SHA-256 hashed 256-bit device bearer tokens (0o600 atomic storage), and delegates all
 * Slack mutations through SlackInboxService to preserve every desktop safety invariant.
 */
export class MobileCompanionServer {
  private readonly devicesFilePath: string;
  private readonly mobileUpdatesDir: string;
  private readonly dropStore: MobileDropStore;
  private readonly macWindowControl: MacWindowControlLike;
  private readonly macPowerControl: MacPowerControlLike;
  private readonly agyAcpBridge?: AgyAcpBridgeLike;
  private readonly agyDesktopHistory?: AgyDesktopHistoryLike;
  private readonly localImBridge?: LocalImBridgeLike;
  private readonly agyFallbackHomeDir: string;
  private readonly ownsMacPowerControl: boolean;
  private readonly clipboardAdapter: BridgeClipboardAdapter;
  private readonly openExternalUrlFn: (url: string) => Promise<void>;
  private readonly onBridgeEvent?: (event: MobileBridgePushEvent) => void;
  private readonly onMobileDropReceived?: (
    item: MobileDropItem,
    action: MobileDropTextAction | MobileDropFileAction,
  ) => void;
  private readonly clipboardPollIntervalMs: number;
  private readonly configuredPort: number;
  private macName: string;
  private readonly macNameReady: Promise<void>;
  private readonly resolveBindHost: () => Promise<string | null>;
  private readonly slackInboxService: MobileCompanionSlackServiceLike;
  private readonly runTrackedSlackOp: <T>(operation: () => Promise<T>) => Promise<T>;
  private readonly getAgyConfig: () => { model: string; effort: AgyEffortLevel };
  private readonly updateAgyConfig: (
    input: SlackAgyConfigInput,
  ) => Promise<{ model: string; effort: AgyEffortLevel }>;
  private readonly getSlackPrefs?: () => MobileCompanionSlackPreferences;
  private readonly updateSlackPrefs?: (
    patch: SlackPreferencesPatch,
  ) => Promise<MobileCompanionSlackPreferences>;
  private readonly getSyncHours: () => SlackSyncHours;
  private readonly getCounts: () => SlackTodoCounts | null;
  private readonly now: () => number;
  private readonly allowLoopbackForTest: boolean;
  private readonly resolveClientIp: (req: IncomingMessage) => string | undefined;
  private readonly sseHeartbeatMs: number;
  private readonly retryIntervalMs: number;
  private readonly pairRateLimitWindowMs: number;
  private readonly pairRateLimitMax: number;

  private enabled: boolean;
  private disposed = false;
  private server: Server | null = null;
  private bindHost: string | null = null;
  private boundPort: number | null = null;
  private lastError: string | null = null;
  private activePairing: ActivePairingState | null = null;
  private retryTimer: ReturnType<typeof setInterval> | null = null;
  private sseHeartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private clipboardPollTimer: ReturnType<typeof setInterval> | null = null;
  private pendingClipboardRestore: PendingClipboardRestore | null = null;
  private clipboardRev = 0;
  private clipboardUpdatedAt = 0;
  private clipboardFingerprint = '';
  private clipboardInitialized = false;
  private cachedClipboardProbeToken: string | null = null;
  private cachedClipboardSnapshot: ClipboardSnapshot | null = null;
  private devices = new Map<string, StoredMobileDeviceRecord>();
  private readonly lastUsedPersistedAt = new Map<string, number>();
  private readonly sseClients = new Map<string, SseClientEntry>();
  private readonly pairRateHits = new Map<string, number[]>();

  private lifecycleQueue: Promise<void> = Promise.resolve();
  private persistQueue: Promise<void> = Promise.resolve();

  constructor(options: MobileCompanionServerOptions) {
    this.devicesFilePath = join(options.userDataPath, DEVICES_FILENAME);
    this.mobileUpdatesDir = options.mobileUpdatesDir ?? defaultMobileUpdatesDir();
    this.dropStore =
      options.dropStore ??
      new MobileDropStore({
        storageDir: defaultMobileDropStorageDir(options.userDataPath),
        now: options.now,
      });
    this.macWindowControl = options.macWindowControl ?? new MacWindowControl();
    this.ownsMacPowerControl = options.macPowerControl === undefined;
    this.macPowerControl = options.macPowerControl ?? new MacPowerControl({ now: options.now });
    this.agyAcpBridge = options.agyAcpBridge;
    this.agyDesktopHistory = options.agyDesktopHistory;
    this.localImBridge = options.localImBridge;
    this.agyFallbackHomeDir = options.agyFallbackHomeDir ?? homedir();
    this.clipboardAdapter = options.clipboardAdapter ?? createNoopClipboardAdapter();
    this.openExternalUrlFn = options.openExternalUrl ?? (async () => undefined);
    this.onBridgeEvent = options.onBridgeEvent;
    this.onMobileDropReceived = options.onMobileDropReceived;
    this.clipboardPollIntervalMs = options.clipboardPollIntervalMs ?? DEFAULT_CLIPBOARD_POLL_MS;
    this.configuredPort = options.port ?? DEFAULT_MOBILE_COMPANION_PORT;
    this.enabled = options.enabled ?? false;
    const explicitMacName = options.macName?.trim();
    this.macName = explicitMacName && explicitMacName.length > 0 ? explicitMacName : defaultMacName();
    this.resolveBindHost = options.resolveBindHost;
    this.slackInboxService = options.slackInboxService;
    this.runTrackedSlackOp = options.runTrackedSlackOp ?? ((op) => op());
    this.getAgyConfig = options.getAgyConfig;
    this.updateAgyConfig = options.updateAgyConfig;
    this.getSlackPrefs = options.getSlackPrefs;
    this.updateSlackPrefs = options.updateSlackPrefs;
    this.getSyncHours = options.getSyncHours;
    this.getCounts = options.getCounts;
    this.now = options.now ?? (() => Date.now());
    this.allowLoopbackForTest = options.allowLoopbackForTest === true;
    this.resolveClientIp = options.resolveClientIp ?? ((req) => req.socket.remoteAddress);
    this.sseHeartbeatMs = options.sseHeartbeatMs ?? DEFAULT_SSE_HEARTBEAT_MS;
    this.retryIntervalMs = options.retryIntervalMs ?? DEFAULT_RETRY_INTERVAL_MS;
    this.pairRateLimitWindowMs =
      options.pairRateLimitWindowMs ?? DEFAULT_PAIR_RATE_LIMIT_WINDOW_MS;
    this.pairRateLimitMax = options.pairRateLimitMax ?? DEFAULT_PAIR_RATE_LIMIT_MAX;

    if (explicitMacName && explicitMacName.length > 0) {
      this.macNameReady = Promise.resolve();
    } else {
      const resolver = options.resolveMacName ?? resolveCachedMacComputerName;
      this.macNameReady = Promise.resolve()
        .then(() => resolver())
        .then((resolved) => {
          const trimmed = resolved?.trim();
          if (!this.disposed && trimmed && trimmed.length > 0) {
            this.macName = trimmed;
          }
        })
        .catch(() => undefined);
    }

    this.loadDevicesSync();
  }

  get devicesPath(): string {
    return this.devicesFilePath;
  }

  getStatus(): MobileCompanionStatus {
    this.pruneExpiredPairing();
    const pairedDevices: MobilePairedDevice[] = Array.from(this.devices.values())
      .map((record) => ({
        id: record.id,
        name: record.name,
        createdAt: record.createdAt,
        lastUsedAt: record.lastUsedAt,
      }))
      .sort((a, b) => b.createdAt - a.createdAt);

    return {
      enabled: this.enabled,
      running: this.server !== null && this.server.listening,
      bindHost: this.bindHost,
      port: this.getActivePort(),
      macName: this.macName,
      error: this.lastError,
      pairedDevices,
      activePairing: this.activePairing ? { ...this.activePairing.session } : null,
      connectedClients: this.sseClients.size,
    };
  }

  async setEnabled(enabled: boolean): Promise<MobileCompanionStatus> {
    await this.enqueueLifecycle(async () => {
      if (this.disposed) {
        return;
      }
      this.enabled = enabled;
      if (enabled) {
        await this.startInternal();
      } else {
        this.clearRetryTimer();
        this.lastError = null;
        await this.stopInternal();
      }
    });
    return this.getStatus();
  }

  async reconcile(): Promise<MobileCompanionStatus> {
    if (this.enabled && !this.disposed) {
      await this.start();
    }
    return this.getStatus();
  }

  async handleSystemResume(): Promise<MobileCompanionStatus> {
    this.disconnectAllSseClients();
    return this.reconcile();
  }

  async start(): Promise<MobileCompanionStatus> {
    await this.enqueueLifecycle(async () => {
      if (this.disposed) {
        return;
      }
      await this.startInternal();
    });
    return this.getStatus();
  }

  async stop(): Promise<MobileCompanionStatus> {
    await this.enqueueLifecycle(async () => {
      this.clearRetryTimer();
      await this.stopInternal();
    });
    return this.getStatus();
  }

  async createPairingSession(): Promise<MobilePairingResult> {
    if (!this.enabled) {
      return {
        ok: false,
        message: '请先开启移动端联机服务',
        status: this.getStatus(),
      };
    }

    if (!this.isRunning()) {
      await this.start();
    }

    if (!this.isRunning() || this.bindHost === null) {
      return {
        ok: false,
        message: this.lastError ?? TAILNET_BIND_ERROR_MESSAGE,
        status: this.getStatus(),
      };
    }

    await this.macNameReady;

    const code = String(randomInt(100000, 1000000));
    const port = this.getActivePort();
    const host = this.bindHost;
    const expiresAt = this.now() + PAIRING_TTL_MS;
    const uri =
      `spacefold-pair://v1?host=${encodeURIComponent(host)}` +
      `&port=${port}` +
      `&code=${code}` +
      `&name=${encodeURIComponent(this.macName)}`;

    const session: MobilePairingSession = {
      code,
      host,
      port,
      macName: this.macName,
      uri,
      expiresAt,
    };

    this.activePairing = {
      session,
      failedAttempts: 0,
    };

    return {
      ok: true,
      pairing: { ...session },
      status: this.getStatus(),
    };
  }

  async revokeDevice(deviceId: string): Promise<MobileCompanionStatus> {
    const trimmed = deviceId.trim();
    if (trimmed.length === 0) {
      return this.getStatus();
    }
    const existed = this.devices.delete(trimmed);
    this.lastUsedPersistedAt.delete(trimmed);
    this.disconnectSseClientsForDevice(trimmed);
    if (existed) {
      await this.persistDevices();
    }
    return this.getStatus();
  }

  async revokeAllDevices(): Promise<MobileCompanionStatus> {
    const hadDevices = this.devices.size > 0;
    this.devices.clear();
    this.lastUsedPersistedAt.clear();
    this.disconnectAllSseClients();
    if (hadDevices) {
      await this.persistDevices();
    }
    return this.getStatus();
  }

  private notifyDesktopBridgeEvent(event: MobileBridgePushEvent): void {
    try {
      this.onBridgeEvent?.(event);
    } catch {
      // Isolate desktop listener errors from companion HTTP/SSE paths
    }
  }

  private emitCompanionStatusChanged(): void {
    this.notifyDesktopBridgeEvent({
      type: 'companion_status_changed',
      connectedClients: this.sseClients.size,
      running: this.isRunning(),
    });
  }

  broadcastSlackEvent(event: SlackPushEvent): void {
    if (this.sseClients.size === 0) {
      return;
    }
    const payload = `event: slack\ndata: ${JSON.stringify(event)}\n\n`;
    this.writeSsePayload(payload);
  }

  broadcastBridgeEvent(event: MobileBridgePushEvent): void {
    this.notifyDesktopBridgeEvent(event);
    if (
      event.type === 'companion_status_changed' ||
      event.type === 'preferences_updated' ||
      event.type === 'tunnels_updated'
    ) {
      return;
    }
    if (this.sseClients.size === 0) {
      return;
    }
    const payload = `event: bridge\ndata: ${JSON.stringify(event)}\n\n`;
    this.writeSsePayload(payload);
  }

  broadcastAgyEvent(event: AgyPushEvent): void {
    if (this.sseClients.size === 0) {
      return;
    }
    const payload = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
    // Filter AGY streaming events to /api/v1/bridge/events clients only (never duplicate onto /api/v1/slack/events)
    this.writeSsePayload(payload, (entry) => entry.channel === 'bridge');
  }

  broadcastImEvent(event: LocalImPushEvent): void {
    if (
      event.type !== 'im_pts' &&
      event.type !== 'im_stream' &&
      event.type !== 'im_status'
    ) {
      return;
    }
    if (this.sseClients.size === 0) {
      return;
    }
    const payload = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
    // Multiplex IM events strictly onto /api/v1/bridge/events clients (never onto /api/v1/slack/events)
    this.writeSsePayload(payload, (entry) => entry.channel === 'bridge');
  }

  listDrops(): MobileDropItem[] {
    return this.dropStore.listItems();
  }

  async sendDesktopTextDrop(input: MobileDropSendTextInput): Promise<MobileDropActionResult> {
    const result = await this.dropStore.createTextDrop({
      direction: 'mac_to_mobile',
      text: input.text,
      kind: input.kind,
      title: input.title,
    });
    if (!result.ok) {
      return { ok: false, message: result.message };
    }
    this.broadcastBridgeEvent({ type: 'drop_created', item: result.item });
    return { ok: true, item: result.item };
  }

  async sendDesktopClipboardDrop(): Promise<MobileDropActionResult> {
    let text = '';
    try {
      text = this.clipboardAdapter.readText();
    } catch {
      text = '';
    }
    const trimmed = text.trim();
    if (trimmed.length > 0) {
      return this.sendDesktopTextDrop({ text: trimmed });
    }

    let img: BridgeClipboardImageData | null = null;
    try {
      img = this.clipboardAdapter.readImage();
    } catch {
      img = null;
    }
    if (img && img.pngBytes.length > 0) {
      const staged = await this.dropStore.stageBufferForMobile({
        buffer: img.pngBytes,
        fileName: formatClipboardImageFileName(this.now()),
        mime: 'image/png',
        title: `Mac 剪贴板图片 (${img.width}×${img.height})`,
      });
      if (!staged.ok) {
        return { ok: false, message: staged.message };
      }
      this.broadcastBridgeEvent({ type: 'drop_created', item: staged.item });
      return { ok: true, item: staged.item };
    }

    return { ok: false, message: '当前 Mac 剪贴板为空（无文字或图片）' };
  }

  async sendDesktopFilesDrop(filePaths: readonly string[]): Promise<MobileDropBatchSendResult> {
    if (filePaths.length === 0) {
      return { ok: false, message: '请至少选择一个文件' };
    }
    const items: MobileDropItem[] = [];
    const failed: Array<{ filePath: string; message: string }> = [];

    for (const filePath of filePaths) {
      const staged = await this.dropStore.stageLocalFileForMobile(filePath);
      if (staged.ok) {
        items.push(staged.item);
        this.broadcastBridgeEvent({ type: 'drop_created', item: staged.item });
      } else {
        failed.push({ filePath, message: staged.message });
      }
    }

    if (items.length === 0) {
      return {
        ok: false,
        message: failed[0]?.message ?? '发送文件失败',
      };
    }

    return { ok: true, items, failed };
  }

  async deleteDrop(dropId: string): Promise<ActionResult> {
    const trimmed = dropId.trim();
    const { deleted } = await this.dropStore.deleteDrop(trimmed);
    if (!deleted) {
      return { ok: false, message: '随手传记录不存在' };
    }
    this.broadcastBridgeEvent({ type: 'drop_deleted', id: trimmed });
    return { ok: true };
  }

  async resolveDropFileForReveal(
    dropId: string,
  ): Promise<{ readonly ok: true; readonly filePath: string } | { readonly ok: false; readonly message: string }> {
    return this.dropStore.resolveFileForReveal(dropId.trim());
  }

  private writeSsePayload(
    payload: string,
    filter?: (entry: SseClientEntry) => boolean,
  ): void {
    for (const entry of Array.from(this.sseClients.values())) {
      if (filter && !filter(entry)) {
        continue;
      }
      if (
        entry.res.writableEnded ||
        entry.res.destroyed ||
        !entry.res.writable ||
        entry.res.writableLength > MAX_SSE_WRITE_BUFFER_BYTES
      ) {
        this.removeSseClient(entry.id, true);
        continue;
      }
      try {
        entry.res.write(payload);
        if (entry.res.writableLength > MAX_SSE_WRITE_BUFFER_BYTES) {
          this.removeSseClient(entry.id, true);
        }
      } catch {
        this.removeSseClient(entry.id, true);
      }
    }
  }

  private clearSseHeartbeatTimer(): void {
    if (this.sseHeartbeatTimer !== null) {
      clearInterval(this.sseHeartbeatTimer);
      this.sseHeartbeatTimer = null;
    }
  }

  private syncSseHeartbeatTimer(): void {
    if (this.disposed || this.sseClients.size === 0 || this.sseHeartbeatMs <= 0) {
      this.clearSseHeartbeatTimer();
      return;
    }
    if (this.sseHeartbeatTimer !== null) {
      return;
    }
    this.sseHeartbeatTimer = setInterval(() => {
      if (this.disposed || this.sseClients.size === 0) {
        this.clearSseHeartbeatTimer();
        return;
      }
      this.writeSsePayload(': ping\n\n');
    }, this.sseHeartbeatMs);
    this.sseHeartbeatTimer.unref();
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.enabled = false;
    this.clearRetryTimer();
    this.clearSseHeartbeatTimer();
    this.clearClipboardPollTimer();
    this.clearClipboardRestoreTimer();
    if (this.ownsMacPowerControl) {
      this.macPowerControl.dispose();
    }
    this.activePairing = null;
    this.disconnectAllSseClients();
    const existingServer = this.server;
    this.server = null;
    this.bindHost = null;
    this.boundPort = null;

    if (existingServer) {
      await new Promise<void>((resolve) => {
        existingServer.close(() => {
          resolve();
        });
        if (typeof existingServer.closeAllConnections === 'function') {
          existingServer.closeAllConnections();
        }
      });
    }
    await this.persistQueue.catch(() => undefined);
  }

  private clearRetryTimer(): void {
    if (this.retryTimer !== null) {
      clearInterval(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private clearClipboardPollTimer(): void {
    if (this.clipboardPollTimer !== null) {
      clearInterval(this.clipboardPollTimer);
      this.clipboardPollTimer = null;
    }
  }

  private clearClipboardRestoreTimer(): void {
    if (this.pendingClipboardRestore !== null) {
      clearTimeout(this.pendingClipboardRestore.timer);
      this.pendingClipboardRestore = null;
    }
  }

  private capturePreviousClipboardForRestore(): PreviousClipboardPayload | null {
    // If a prior quick-input restore is still pending AND the live Mac clipboard still matches
    // that transient quick-input payload, preserve the original pre-quick-input snapshot instead
    // of capturing the transient text from the first quick-input.
    const currentSnapshot = this.readClipboardSnapshot();
    const activePending = this.pendingClipboardRestore;
    if (
      activePending !== null &&
      this.clipboardRev === activePending.expectedRev &&
      currentSnapshot.fingerprint === activePending.expectedFingerprint
    ) {
      return activePending.previous;
    }

    let rawText = '';
    try {
      rawText = this.clipboardAdapter.readText();
    } catch {
      rawText = '';
    }
    if (rawText.length > 0) {
      if (Buffer.byteLength(rawText, 'utf8') > MAX_CLIPBOARD_RESTORE_TEXT_BYTES) {
        return null;
      }
      return { kind: 'text', text: rawText };
    }

    if (currentSnapshot.kind === 'image' && currentSnapshot.pngBytes && currentSnapshot.pngBytes.length > 0) {
      if (currentSnapshot.pngBytes.length > MAX_CLIPBOARD_IMAGE_BYTES) {
        return null;
      }
      return { kind: 'image', pngBytes: Buffer.from(currentSnapshot.pngBytes) };
    }

    return { kind: 'empty' };
  }

  private executePendingClipboardRestore(entry: PendingClipboardRestore): void {
    if (this.disposed || this.pendingClipboardRestore !== entry) {
      return;
    }
    this.pendingClipboardRestore = null;

    // Guard 1: Abort if any server-tracked clipboard write or poll tick advanced rev
    if (this.clipboardRev !== entry.expectedRev) {
      return;
    }

    // Guard 2: Abort if the live Mac pasteboard already changed before the 1s poll timer ticked
    const liveSnapshot = this.readClipboardSnapshot();
    if (liveSnapshot.fingerprint !== entry.expectedFingerprint) {
      return;
    }

    try {
      if (entry.previous.kind === 'text') {
        this.clipboardAdapter.writeText(entry.previous.text);
      } else if (entry.previous.kind === 'image') {
        const writeRes = this.clipboardAdapter.writeImage(entry.previous.pngBytes);
        if (!writeRes.ok) {
          return;
        }
      } else {
        this.clipboardAdapter.writeText('');
      }
    } catch {
      return;
    }

    // Re-read the restored pasteboard so our internal fingerprint matches subsequent poll reads,
    // bump rev silently, and NEVER emit an SSE event back to mobile (zero echo loop).
    this.cachedClipboardProbeToken = null;
    this.cachedClipboardSnapshot = null;
    const restoredSnapshot = this.readClipboardSnapshot();
    this.clipboardRev += 1;
    this.clipboardUpdatedAt = this.now();
    this.clipboardFingerprint = restoredSnapshot.fingerprint;
    this.clipboardInitialized = true;
  }

  private readClipboardChangeToken(): string | null {
    if (typeof this.clipboardAdapter.getChangeToken !== 'function') {
      return null;
    }
    try {
      return this.clipboardAdapter.getChangeToken();
    } catch {
      return null;
    }
  }

  private syncClipboardPollTimer(): void {
    if (this.disposed || this.sseClients.size === 0 || this.clipboardPollIntervalMs <= 0) {
      this.clearClipboardPollTimer();
      return;
    }
    if (this.clipboardPollTimer !== null) {
      return;
    }
    // Capture baseline silently if not yet initialized so initial connect doesn't emit stale history
    if (!this.clipboardInitialized) {
      const initial = this.readClipboardSnapshot();
      this.clipboardFingerprint = initial.fingerprint;
      this.clipboardUpdatedAt = this.now();
      this.clipboardInitialized = true;
    }
    this.clipboardPollTimer = setInterval(() => {
      if (this.disposed || this.sseClients.size === 0) {
        this.clearClipboardPollTimer();
        return;
      }
      this.pollClipboardTick();
    }, this.clipboardPollIntervalMs);
    this.clipboardPollTimer.unref();
  }

  private readClipboardSnapshot(): ClipboardSnapshot {
    const probeToken = this.readClipboardChangeToken();
    if (
      probeToken !== null &&
      probeToken === this.cachedClipboardProbeToken &&
      this.cachedClipboardSnapshot !== null
    ) {
      return this.cachedClipboardSnapshot;
    }

    let text = '';
    try {
      text = this.clipboardAdapter.readText();
    } catch {
      text = '';
    }
    if (text.length > 0) {
      const textBytes = Buffer.byteLength(text, 'utf8');
      const clampedText = clampUtf8Text(text, MAX_CLIPBOARD_TEXT_BYTES);
      const snapshot: ClipboardSnapshot = {
        kind: 'text',
        fingerprint: `text:${sha256Hex(text)}`,
        text: clampedText,
        textLength: textBytes,
      };
      this.cachedClipboardProbeToken = probeToken;
      this.cachedClipboardSnapshot = snapshot;
      return snapshot;
    }

    let img: BridgeClipboardImageData | null = null;
    try {
      img = this.clipboardAdapter.readImage();
    } catch {
      img = null;
    }
    if (img && img.pngBytes.length > 0) {
      const imgHash = createHash('sha256').update(img.pngBytes).digest('hex');
      const snapshot: ClipboardSnapshot = {
        kind: 'image',
        fingerprint: `image:${imgHash}`,
        imageBytes: img.pngBytes.length,
        pngBytes: img.pngBytes,
      };
      this.cachedClipboardProbeToken = probeToken;
      this.cachedClipboardSnapshot = snapshot;
      return snapshot;
    }

    const emptySnapshot: ClipboardSnapshot = {
      kind: 'empty',
      fingerprint: 'empty',
    };
    this.cachedClipboardProbeToken = probeToken;
    this.cachedClipboardSnapshot = emptySnapshot;
    return emptySnapshot;
  }

  private syncClipboardFromAdapter(emitIfChanged: boolean): {
    readonly state: MobileClipboardState;
    readonly pngBytes?: Buffer;
  } {
    const snapshot = this.readClipboardSnapshot();
    const nowMs = this.now();

    if (!this.clipboardInitialized) {
      this.clipboardFingerprint = snapshot.fingerprint;
      this.clipboardUpdatedAt = nowMs;
      this.clipboardInitialized = true;
      if (snapshot.kind !== 'empty' && this.clipboardRev === 0) {
        this.clipboardRev = 1;
      }
    } else if (snapshot.fingerprint !== this.clipboardFingerprint) {
      this.clipboardRev += 1;
      this.clipboardUpdatedAt = nowMs;
      this.clipboardFingerprint = snapshot.fingerprint;
      if (emitIfChanged) {
        this.emitClipboardChanged(snapshot, 'mac');
      }
    }

    const state: MobileClipboardState = {
      kind: snapshot.kind,
      rev: this.clipboardRev,
      updatedAt: this.clipboardUpdatedAt,
      ...(snapshot.kind === 'text'
        ? { text: snapshot.text, textLength: snapshot.textLength }
        : {}),
      ...(snapshot.kind === 'image'
        ? { imageMime: 'image/png', imageBytes: snapshot.imageBytes }
        : {}),
    };
    return { state, pngBytes: snapshot.pngBytes };
  }

  private pollClipboardTick(): void {
    try {
      this.syncClipboardFromAdapter(true);
    } catch {
      // Never let a transient OS pasteboard error break the poll loop
    }
  }

  private emitClipboardChanged(snapshot: ClipboardSnapshot, source: MobileClipboardSource): void {
    this.broadcastBridgeEvent({
      type: 'clipboard_changed',
      kind: snapshot.kind,
      rev: this.clipboardRev,
      updatedAt: this.clipboardUpdatedAt,
      source,
      ...(snapshot.kind === 'text'
        ? { text: snapshot.text, textLength: snapshot.textLength }
        : {}),
      ...(snapshot.kind === 'image' ? { imageBytes: snapshot.imageBytes } : {}),
    });
  }

  private writeClipboardTextFromMobile(
    text: string,
    restorePreviousAfterMs?: number,
  ): {
    readonly rev: number;
    readonly updatedAt: number;
    readonly restoreScheduled: boolean;
  } {
    const wantsRestore =
      restorePreviousAfterMs !== undefined && restorePreviousAfterMs > 0 && !this.disposed;
    const previousPayload = wantsRestore ? this.capturePreviousClipboardForRestore() : null;

    this.clearClipboardRestoreTimer();
    this.clipboardAdapter.writeText(text);
    const nowMs = this.now();
    const textBytes = Buffer.byteLength(text, 'utf8');
    const snapshot: ClipboardSnapshot =
      text.length > 0
        ? {
            kind: 'text',
            fingerprint: `text:${sha256Hex(text)}`,
            text: clampUtf8Text(text, MAX_CLIPBOARD_TEXT_BYTES),
            textLength: textBytes,
          }
        : {
            kind: 'empty',
            fingerprint: 'empty',
          };

    this.clipboardRev += 1;
    this.clipboardUpdatedAt = nowMs;
    this.clipboardFingerprint = snapshot.fingerprint;
    this.clipboardInitialized = true;
    this.cachedClipboardSnapshot = snapshot;
    this.cachedClipboardProbeToken = this.readClipboardChangeToken();
    this.emitClipboardChanged(snapshot, 'mobile');

    let restoreScheduled = false;
    if (wantsRestore && previousPayload !== null && restorePreviousAfterMs !== undefined) {
      const expectedRev = this.clipboardRev;
      const expectedFingerprint = snapshot.fingerprint;
      const entry: PendingClipboardRestore = {
        timer: setTimeout(() => {
          this.executePendingClipboardRestore(entry);
        }, restorePreviousAfterMs),
        expectedRev,
        expectedFingerprint,
        previous: previousPayload,
      };
      entry.timer.unref();
      this.pendingClipboardRestore = entry;
      restoreScheduled = true;
    }

    return {
      rev: this.clipboardRev,
      updatedAt: this.clipboardUpdatedAt,
      restoreScheduled,
    };
  }

  private writeClipboardImageFromMobile(rawBytes: Buffer):
    | {
        readonly ok: true;
        readonly rev: number;
        readonly bytes: number;
        readonly width: number;
        readonly height: number;
      }
    | { readonly ok: false; readonly message: string } {
    this.clearClipboardRestoreTimer();
    const written = this.clipboardAdapter.writeImage(rawBytes);
    if (!written.ok) {
      return written;
    }

    // Read back PNG bytes so the recorded anti-loop fingerprint matches subsequent poll reads
    // even when the mobile client uploaded JPEG or WebP bytes.
    let readBackPng: Buffer | null = null;
    try {
      readBackPng = this.clipboardAdapter.readImage()?.pngBytes ?? null;
    } catch {
      readBackPng = null;
    }
    const fingerprintSource = readBackPng && readBackPng.length > 0 ? readBackPng : rawBytes;
    const imgHash = createHash('sha256').update(fingerprintSource).digest('hex');
    const nowMs = this.now();
    const snapshot: ClipboardSnapshot = {
      kind: 'image',
      fingerprint: `image:${imgHash}`,
      imageBytes: fingerprintSource.length,
      pngBytes: fingerprintSource,
    };

    this.clipboardRev += 1;
    this.clipboardUpdatedAt = nowMs;
    this.clipboardFingerprint = snapshot.fingerprint;
    this.clipboardInitialized = true;
    this.cachedClipboardSnapshot = snapshot;
    this.cachedClipboardProbeToken = this.readClipboardChangeToken();
    this.emitClipboardChanged(snapshot, 'mobile');

    return {
      ok: true,
      rev: this.clipboardRev,
      bytes: rawBytes.length,
      width: written.width,
      height: written.height,
    };
  }

  private ensureRetryTimerIfNeeded(): void {
    if (this.disposed || !this.enabled || this.isRunning()) {
      this.clearRetryTimer();
      return;
    }
    if (this.retryTimer !== null || this.retryIntervalMs <= 0) {
      return;
    }
    this.retryTimer = setInterval(() => {
      if (this.disposed || !this.enabled || this.isRunning()) {
        this.clearRetryTimer();
        return;
      }
      void this.start().catch(() => undefined);
    }, this.retryIntervalMs);
    this.retryTimer.unref();
  }

  private isRunning(): boolean {
    return this.server !== null && this.server.listening;
  }

  private getActivePort(): number {
    if (this.boundPort !== null && this.boundPort >= 1024 && this.boundPort <= 65535) {
      return this.boundPort;
    }
    return this.configuredPort >= 1024 && this.configuredPort <= 65535
      ? this.configuredPort
      : DEFAULT_MOBILE_COMPANION_PORT;
  }

  private isAllowedHost(host: string): boolean {
    if (isTailnetIpv4(host)) {
      return true;
    }
    return this.allowLoopbackForTest && isLoopbackIp(host);
  }

  private isAllowedSourceIp(rawIp: string | undefined): boolean {
    if (!rawIp) {
      return false;
    }
    if (isTailnetIpv4(rawIp)) {
      return true;
    }
    return this.allowLoopbackForTest && isLoopbackIp(rawIp);
  }

  private async startInternal(): Promise<void> {
    if (this.disposed) {
      return;
    }
    let rawHost: string | null = null;
    try {
      rawHost = await this.resolveBindHost();
    } catch {
      rawHost = null;
    }

    if (this.disposed) {
      return;
    }

    const candidateHost = typeof rawHost === 'string' ? rawHost.trim() : '';
    if (candidateHost.length === 0 || !this.isAllowedHost(candidateHost)) {
      await this.stopInternal();
      this.lastError = TAILNET_BIND_ERROR_MESSAGE;
      this.ensureRetryTimerIfNeeded();
      return;
    }

    const normalizedHost = stripIpv4MappedPrefix(candidateHost);

    // Already listening on the exact resolved host: nothing to restart
    if (this.isRunning() && this.bindHost === normalizedHost) {
      this.lastError = null;
      this.clearRetryTimer();
      return;
    }

    await this.stopInternal();

    if (this.disposed) {
      return;
    }

    const httpServer = createServer((req, res) => {
      void this.handleHttpRequest(req, res).catch((err: unknown) => {
        if (!res.headersSent) {
          this.sendJson(res, 500, {
            ok: false,
            error: 'internal_error',
            message: redactSlackTokens(err instanceof Error ? err.message : '服务端内部错误'),
          });
        } else if (!res.writableEnded) {
          res.end();
        }
      });
    });

    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error): void => {
          httpServer.off('listening', onListening);
          reject(err);
        };
        const onListening = (): void => {
          httpServer.off('error', onError);
          resolve();
        };
        httpServer.once('error', onError);
        httpServer.once('listening', onListening);
        httpServer.listen(this.configuredPort, normalizedHost);
      });
    } catch (err: unknown) {
      try {
        httpServer.close();
      } catch {
        // Ignore close errors on failed bind
      }
      this.server = null;
      this.bindHost = null;
      this.boundPort = null;
      this.lastError = redactSlackTokens(
        err instanceof Error
          ? `无法在 ${normalizedHost}:${this.configuredPort} 启动服务: ${err.message}`
          : `无法在 ${normalizedHost}:${this.configuredPort} 启动服务`,
      );
      this.ensureRetryTimerIfNeeded();
      return;
    }

    if (this.disposed) {
      httpServer.close();
      return;
    }

    // Attach persistent runtime error listener so unexpected socket errors never crash main process
    httpServer.on('error', (err: Error) => {
      this.lastError = redactSlackTokens(`服务运行异常: ${err.message}`);
    });

    const address = httpServer.address();
    const resolvedPort =
      address && typeof address === 'object' ? address.port : this.configuredPort;

    this.server = httpServer;
    this.bindHost = normalizedHost;
    this.boundPort = resolvedPort;
    this.lastError = null;
    this.clearRetryTimer();
    this.emitCompanionStatusChanged();
  }

  private async stopInternal(): Promise<void> {
    const wasRunning = this.isRunning();
    this.activePairing = null;
    this.clearSseHeartbeatTimer();
    this.clearClipboardPollTimer();
    this.clearClipboardRestoreTimer();
    this.disconnectAllSseClients();
    const existingServer = this.server;
    this.server = null;
    this.bindHost = null;
    this.boundPort = null;

    if (!existingServer) {
      if (wasRunning) {
        this.emitCompanionStatusChanged();
      }
      return;
    }

    await new Promise<void>((resolve) => {
      existingServer.close(() => {
        resolve();
      });
      if (typeof existingServer.closeAllConnections === 'function') {
        existingServer.closeAllConnections();
      }
    });
    this.emitCompanionStatusChanged();
  }

  private enqueueLifecycle(task: () => Promise<void>): Promise<void> {
    const run = this.lifecycleQueue.then(task, task);
    this.lifecycleQueue = run.catch(() => undefined);
    return run;
  }

  private loadDevicesSync(): void {
    try {
      const raw = readFileSync(this.devicesFilePath, 'utf8');
      const parsedJson: unknown = JSON.parse(raw);
      const parsed = StoredDevicesFileSchema.safeParse(parsedJson);
      if (!parsed.success) {
        this.devices.clear();
        return;
      }
      this.devices = new Map(parsed.data.devices.map((item) => [item.id, item]));
    } catch {
      this.devices.clear();
    }
  }

  private persistDevices(): Promise<void> {
    const run = this.persistQueue.then(async () => {
      const snapshot = Array.from(this.devices.values());
      await mkdir(dirname(this.devicesFilePath), { recursive: true });
      const tmpPath = `${this.devicesFilePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
      const payload = `${JSON.stringify({ version: 1, devices: snapshot }, null, 2)}\n`;
      try {
        await writeFile(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
        await chmod(tmpPath, 0o600);
        await rename(tmpPath, this.devicesFilePath);
      } catch (err: unknown) {
        await unlink(tmpPath).catch(() => undefined);
        throw err;
      }
    });
    this.persistQueue = run.catch(() => undefined);
    return run;
  }

  private pruneExpiredPairing(): void {
    if (this.activePairing && this.now() >= this.activePairing.session.expiresAt) {
      this.activePairing = null;
    }
  }

  private checkPairRateLimit(rawIp: string): boolean {
    const key = normalizeClientIpKey(rawIp);
    const nowMs = this.now();
    const cutoff = nowMs - this.pairRateLimitWindowMs;

    const existing = this.pairRateHits.get(key) ?? [];
    const recent = existing.filter((ts) => ts > cutoff);
    if (recent.length >= this.pairRateLimitMax) {
      this.pairRateHits.set(key, recent);
      return false;
    }

    recent.push(nowMs);
    this.pairRateHits.set(key, recent);

    if (this.pairRateHits.size > MAX_RATE_LIMIT_TRACKED_IPS) {
      for (const [entryKey, hits] of this.pairRateHits) {
        const active = hits.filter((ts) => ts > cutoff);
        if (active.length === 0) {
          this.pairRateHits.delete(entryKey);
        } else {
          this.pairRateHits.set(entryKey, active);
        }
        if (this.pairRateHits.size <= MAX_RATE_LIMIT_TRACKED_IPS) {
          break;
        }
      }
    }

    return true;
  }

  private authenticateBearer(req: IncomingMessage): StoredMobileDeviceRecord | null {
    const rawAuth = req.headers.authorization;
    if (typeof rawAuth !== 'string') {
      return null;
    }
    const match = /^Bearer\s+(\S+)$/.exec(rawAuth.trim());
    const token = match?.[1];
    if (!token || token.length < 16 || token.length > 256) {
      return null;
    }

    const candidateDigest = sha256Digest(token);
    let matched: StoredMobileDeviceRecord | null = null;
    for (const record of this.devices.values()) {
      const storedDigest = Buffer.from(record.tokenHash, 'hex');
      if (
        storedDigest.length === candidateDigest.length &&
        timingSafeEqual(candidateDigest, storedDigest)
      ) {
        matched = record;
      }
    }

    if (matched) {
      const nowMs = this.now();
      matched.lastUsedAt = nowMs;
      const lastPersisted = this.lastUsedPersistedAt.get(matched.id) ?? 0;
      if (nowMs - lastPersisted >= LAST_USED_PERSIST_THROTTLE_MS) {
        this.lastUsedPersistedAt.set(matched.id, nowMs);
        void this.persistDevices().catch(() => undefined);
      }
    }

    return matched;
  }

  private isAllowedHostHeader(rawHost: string | undefined): boolean {
    return isAllowedCompanionHostHeader(rawHost, {
      bindHost: this.bindHost,
      boundPort: this.boundPort ?? this.configuredPort,
      allowLoopbackForTest: this.allowLoopbackForTest,
    });
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const clientIp = this.resolveClientIp(req);
    if (!this.isAllowedSourceIp(clientIp)) {
      this.sendJson(res, 403, {
        ok: false,
        error: 'forbidden_origin',
        message: '仅允许来自 Tailnet (100.64.0.0/10) 的连接访问',
      });
      return;
    }

    const originHeader = firstHeaderString(req.headers.origin)?.trim();
    const secFetchSite = firstHeaderString(req.headers['sec-fetch-site'])?.trim();
    if ((originHeader && originHeader.length > 0) || (secFetchSite && secFetchSite.length > 0)) {
      req.resume();
      this.sendJson(res, 403, {
        ok: false,
        error: 'forbidden_browser_origin',
        message: '拒绝来自浏览器跨站上下文的请求',
      });
      return;
    }

    const hostHeader = firstHeaderString(req.headers.host);
    if (!this.isAllowedHostHeader(hostHeader)) {
      req.resume();
      this.sendJson(res, 403, {
        ok: false,
        error: 'forbidden_host',
        message: '请求 Host 与伴侣监听地址不匹配',
      });
      return;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      this.sendJson(res, 400, {
        ok: false,
        error: 'invalid_url',
        message: '请求路径无效',
      });
      return;
    }

    const pathname = parsedUrl.pathname;

    // Unauthenticated endpoint (still Tailnet-only + rate-limited + 6-digit single-use code)
    if (pathname === '/api/v1/pair') {
      if (method !== 'POST') {
        this.sendJson(res, 405, {
          ok: false,
          error: 'method_not_allowed',
          message: '仅支持 POST 请求',
        });
        return;
      }
      await this.handlePairRequest(req, res, clientIp ?? 'unknown');
      return;
    }

    // All other /api/v1/* endpoints require a valid Bearer device token
    const device = this.authenticateBearer(req);
    if (!device) {
      this.sendJson(res, 401, {
        ok: false,
        error: 'unauthorized',
        message: '设备令牌无效或已被吊销，请重新配对',
      });
      return;
    }

    if (pathname === '/api/v1/health' && method === 'GET') {
      const listenerState = this.slackInboxService.getListenerState();
      const agyConfig = this.getAgyConfig();
      const syncHours = this.getSyncHours();
      const counts = this.getCounts() ?? createEmptySlackCounts();
      this.sendJson(res, 200, {
        ok: true,
        macName: this.macName,
        listenerState,
        agyConfig,
        syncHours,
        counts,
      });
      return;
    }

    if (pathname === '/api/v1/mobile-update/latest' && method === 'GET') {
      const latest = await readLatestMobileUpdate(this.mobileUpdatesDir);
      if (!latest.ok) {
        this.sendJson(res, latest.status, {
          ok: false,
          error: latest.error,
          message: latest.message,
        });
        return;
      }
      if (!latest.available) {
        this.sendJson(res, 200, {
          ok: true,
          available: false,
          macName: this.macName,
        });
        return;
      }
      this.sendJson(res, 200, {
        ok: true,
        available: true,
        macName: this.macName,
        update: latest.manifest,
      });
      return;
    }

    if (pathname === '/api/v1/mobile-update/apk' && (method === 'GET' || method === 'HEAD')) {
      const latest = await readLatestMobileUpdate(this.mobileUpdatesDir);
      if (!latest.ok) {
        this.sendJson(res, latest.status, {
          ok: false,
          error: latest.error,
          message: latest.message,
        });
        return;
      }
      if (!latest.available) {
        this.sendJson(res, 404, {
          ok: false,
          error: 'not_found',
          message: '暂无可用的移动端安装包',
        });
        return;
      }

      const expectedSha = (parsedUrl.searchParams.get('sha256') ?? '').trim().toLowerCase();
      if (expectedSha.length > 0 && expectedSha !== latest.manifest.sha256) {
        this.sendJson(res, 409, {
          ok: false,
          error: 'version_changed',
          message: 'Mac 端安装包已更新，请重新检查更新后再下载',
        });
        return;
      }

      const baseHeaders: Record<string, string | number> = {
        'Content-Type': 'application/vnd.android.package-archive',
        'Content-Disposition': `attachment; filename="${latest.manifest.fileName}"`,
        'X-Spacefold-Sha256': latest.manifest.sha256,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      };
      this.streamFileWithRange(req, res, method, latest.apkPath, latest.manifest.size, baseHeaders);
      return;
    }

    if (pathname === '/api/v1/slack/todos' && method === 'GET') {
      const statusParam = parsedUrl.searchParams.get('status') ?? 'pending';
      const parsedFilter = SlackTodoFilterSchema.safeParse(statusParam);
      if (!parsedFilter.success) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: '筛选状态参数无效',
        });
        return;
      }
      const result = await this.runTrackedSlackOp(() =>
        Promise.resolve(this.slackInboxService.listTodos(parsedFilter.data)),
      );
      this.sendJson(res, 200, result);
      return;
    }

    const singleTodoMatch = /^\/api\/v1\/slack\/todos\/([^/]+)$/.exec(pathname);
    if (singleTodoMatch && method === 'GET') {
      const todoId = parsePositiveTodoId(singleTodoMatch[1] ?? '');
      if (todoId === null) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: '待办 ID 无效',
        });
        return;
      }
      const result = await this.runTrackedSlackOp(async () => {
        if (typeof this.slackInboxService.getTodoById === 'function') {
          return this.slackInboxService.getTodoById(todoId);
        }
        const list = this.slackInboxService.listTodos('all');
        if (!list.ok) {
          return { ok: false as const, message: list.message };
        }
        const found = list.items.find((item) => item.id === todoId);
        if (!found) {
          return { ok: false as const, message: `未找到待办 #${todoId}` };
        }
        return { ok: true as const, todo: found, counts: list.counts };
      });
      if (!result.ok || !result.todo) {
        const notFound = result.ok || /未找到|不存在/.test(result.message);
        this.sendJson(res, notFound ? 404 : 500, {
          ok: false,
          error: notFound ? 'todo_not_found' : 'todo_lookup_failed',
          message: result.ok ? `未找到待办 #${todoId}` : result.message,
        });
        return;
      }
      this.sendJson(res, 200, {
        ok: true,
        todo: result.todo,
        counts: result.counts ?? this.getCounts() ?? createEmptySlackCounts(),
      });
      return;
    }

    if (pathname === '/api/v1/slack/files/preview' && method === 'GET') {
      const todoId = parsePositiveTodoId(parsedUrl.searchParams.get('todoId') ?? '');
      const fileId = (parsedUrl.searchParams.get('fileId') ?? '').trim();
      if (todoId === null || fileId.length === 0 || fileId.length > 128) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: '文件预览参数无效',
        });
        return;
      }
      const result = await this.runTrackedSlackOp(() =>
        this.slackInboxService.fetchFilePreviewBytes({ todoId, fileId }),
      );
      if (!result.ok) {
        this.sendJson(res, classifyFilePreviewErrorStatus(result.message), {
          ok: false,
          error: 'file_preview_failed',
          message: redactSlackTokens(result.message),
        });
        return;
      }
      res.writeHead(200, {
        'Content-Type': result.mimetype,
        'Content-Length': result.bytes.length,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=300',
      });
      res.end(result.bytes);
      return;
    }

    if (pathname === '/api/v1/slack/todos/batch-status' && method === 'POST') {
      const body = await this.readJsonBodyOrRespond(req, res, false);
      if (body === undefined) return;
      const parsed = BatchStatusBodySchema.safeParse(body);
      if (!parsed.success) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: `批量状态更新参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
        });
        return;
      }
      const result = await this.runTrackedSlackOp(() =>
        Promise.resolve(this.slackInboxService.batchUpdateStatus(parsed.data)),
      );
      this.sendJson(res, 200, result);
      return;
    }

    if (pathname === '/api/v1/slack/drafts' && method === 'GET') {
      const result = await this.runTrackedSlackOp(() =>
        Promise.resolve(this.slackInboxService.listDrafts()),
      );
      this.sendJson(res, 200, result);
      return;
    }

    const draftMatch = /^\/api\/v1\/slack\/drafts\/([^/]+)$/.exec(pathname);
    if (draftMatch && (method === 'PUT' || method === 'DELETE')) {
      const todoId = parsePositiveTodoId(draftMatch[1] ?? '');
      if (todoId === null) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: '待办 ID 无效',
        });
        return;
      }
      if (method === 'PUT') {
        const body = await this.readJsonBodyOrRespond(req, res, false);
        if (body === undefined) return;
        const parsed = SaveDraftBodySchema.safeParse(body);
        if (!parsed.success) {
          this.sendJson(res, 400, {
            ok: false,
            error: 'invalid_request',
            message: `草稿参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
          });
          return;
        }
        const result = await this.runTrackedSlackOp(() =>
          Promise.resolve(
            this.slackInboxService.saveDraft({
              todoId,
              draftText: parsed.data.draftText,
              pickedMentions: parsed.data.pickedMentions,
            }),
          ),
        );
        this.sendJson(res, 200, result);
        return;
      }
      req.resume();
      const result = await this.runTrackedSlackOp(() =>
        Promise.resolve(this.slackInboxService.deleteDraft(todoId)),
      );
      this.sendJson(res, 200, result);
      return;
    }

    if (pathname === '/api/v1/slack/preferences' && method === 'GET') {
      const prefs = this.getSlackPrefs
        ? this.getSlackPrefs()
        : createDefaultMobileSlackPreferences();
      this.sendJson(res, 200, {
        ok: true,
        ...prefs,
        preferences: prefs,
      });
      return;
    }

    if (pathname === '/api/v1/slack/preferences' && method === 'PATCH') {
      const body = await this.readJsonBodyOrRespond(req, res, false);
      if (body === undefined) return;
      const parsed = SlackPreferencesPatchSchema.safeParse(body);
      if (!parsed.success) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: `Slack 偏好参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
        });
        return;
      }
      if (!this.updateSlackPrefs) {
        this.sendJson(res, 501, {
          ok: false,
          error: 'not_supported',
          message: '当前服务未启用偏好更新',
        });
        return;
      }
      const updated = await this.updateSlackPrefs(parsed.data);
      this.notifyDesktopBridgeEvent({ type: 'preferences_updated' });
      this.sendJson(res, 200, {
        ok: true,
        ...updated,
        preferences: updated,
      });
      return;
    }

    const contextMatch = /^\/api\/v1\/slack\/todos\/([^/]+)\/context$/.exec(pathname);
    if (contextMatch && method === 'GET') {
      const todoId = parsePositiveTodoId(contextMatch[1] ?? '');
      if (todoId === null) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: '待办 ID 无效',
        });
        return;
      }
      const result = await this.runTrackedSlackOp(() =>
        this.slackInboxService.getTodoContext(todoId),
      );
      this.sendJson(res, 200, result);
      return;
    }

    const statusMatch = /^\/api\/v1\/slack\/todos\/([^/]+)\/status$/.exec(pathname);
    if (statusMatch && method === 'POST') {
      const todoId = parsePositiveTodoId(statusMatch[1] ?? '');
      if (todoId === null) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: '待办 ID 无效',
        });
        return;
      }
      const body = await this.readJsonBodyOrRespond(req, res, false);
      if (body === undefined) return;
      const parsed = TodoStatusBodySchema.safeParse(body);
      if (!parsed.success) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: `状态更新参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
        });
        return;
      }
      const result = await this.runTrackedSlackOp(() =>
        Promise.resolve(
          this.slackInboxService.updateTodoStatus({
            todoId,
            status: parsed.data.status,
            until: parsed.data.until,
            note: parsed.data.note,
          }),
        ),
      );
      this.sendJson(res, 200, result);
      return;
    }

    if (pathname === '/api/v1/slack/sync' && method === 'POST') {
      const body = await this.readJsonBodyOrRespond(req, res, true);
      if (body === undefined) return;
      const parsed = SyncBodySchema.safeParse(body);
      if (!parsed.success) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: '同步小时数参数无效',
        });
        return;
      }
      const result = await this.runTrackedSlackOp(() =>
        this.slackInboxService.syncTodos(parsed.data.hours),
      );
      this.sendJson(res, 200, result);
      return;
    }

    const replyMatch = /^\/api\/v1\/slack\/todos\/([^/]+)\/reply$/.exec(pathname);
    if (replyMatch && method === 'POST') {
      const todoId = parsePositiveTodoId(replyMatch[1] ?? '');
      if (todoId === null) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: '待办 ID 无效',
        });
        return;
      }
      const body = await this.readJsonBodyOrRespond(req, res, false);
      if (body === undefined) return;
      const parsed = ReplyBodySchema.safeParse(body);
      if (!parsed.success) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'confirmation_required',
          message: `发送回复参数校验失败（必须显式确认 confirmed: true）: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
        });
        return;
      }
      const result = await this.runTrackedSlackOp(() =>
        this.slackInboxService.replyTodo({
          todoId,
          text: parsed.data.text,
          sendToMainChannel: parsed.data.sendToMainChannel,
          confirmed: parsed.data.confirmed,
        }),
      );
      this.sendJson(res, 200, result);
      return;
    }

    const reactMatch = /^\/api\/v1\/slack\/todos\/([^/]+)\/react$/.exec(pathname);
    if (reactMatch && method === 'POST') {
      const todoId = parsePositiveTodoId(reactMatch[1] ?? '');
      if (todoId === null) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: '待办 ID 无效',
        });
        return;
      }
      const body = await this.readJsonBodyOrRespond(req, res, false);
      if (body === undefined) return;
      const parsed = ReactBodySchema.safeParse(body);
      if (!parsed.success) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'confirmation_required',
          message: `表情回应参数校验失败（必须显式确认 confirmed: true）: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
        });
        return;
      }
      const result = await this.runTrackedSlackOp(() =>
        this.slackInboxService.reactTodo({
          todoId,
          emoji: parsed.data.emoji,
          markDone: parsed.data.markDone,
          remove: parsed.data.remove,
          ...(parsed.data.targetTs !== undefined ? { targetTs: parsed.data.targetTs } : {}),
          confirmed: parsed.data.confirmed,
        }),
      );
      this.sendJson(res, 200, result);
      return;
    }

    if (pathname === '/api/v1/slack/reactions/frequent' && method === 'GET') {
      const forceRefresh = parseBooleanQueryFlag(parsedUrl.searchParams.get('forceRefresh'));
      const result = await this.runTrackedSlackOp(() =>
        this.slackInboxService.getFrequentReactions({ forceRefresh }),
      );
      this.sendJson(res, 200, result);
      return;
    }

    if (pathname === '/api/v1/slack/mentions' && method === 'GET') {
      const forceRefresh = parseBooleanQueryFlag(parsedUrl.searchParams.get('forceRefresh'));
      const result = await this.runTrackedSlackOp(() =>
        this.slackInboxService.listMentionTargets({ forceRefresh }),
      );
      this.sendJson(res, 200, result);
      return;
    }

    if (pathname === '/api/v1/slack/assist' && method === 'POST') {
      const body = await this.readJsonBodyOrRespond(req, res, false);
      if (body === undefined) return;
      const parsed = AssistBodySchema.safeParse(body);
      if (!parsed.success) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: `AGY 助手参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
        });
        return;
      }
      const result = await this.runTrackedSlackOp(() =>
        this.slackInboxService.assistReply(parsed.data),
      );
      this.sendJson(res, 200, result);
      return;
    }

    if (pathname === '/api/v1/slack/assist/cancel' && method === 'POST') {
      req.resume();
      const result = this.slackInboxService.cancelAssist();
      this.sendJson(res, 200, result);
      return;
    }

    if (pathname === '/api/v1/slack/agy-config' && method === 'POST') {
      const body = await this.readJsonBodyOrRespond(req, res, false);
      if (body === undefined) return;
      const parsed = SlackAgyConfigInputSchema.safeParse(body);
      if (!parsed.success) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: `AGY 模型配置参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
        });
        return;
      }
      const updated = await this.updateAgyConfig(parsed.data);
      this.notifyDesktopBridgeEvent({ type: 'preferences_updated' });
      this.sendJson(res, 200, {
        ok: true,
        model: updated.model,
        effort: updated.effort,
      });
      return;
    }

    if (
      (pathname === '/api/v1/slack/events' || pathname === '/api/v1/bridge/events') &&
      method === 'GET'
    ) {
      const channel: SseChannelKind = pathname === '/api/v1/slack/events' ? 'slack' : 'bridge';
      this.handleSseSubscribe(req, res, device.id, channel);
      return;
    }

    // -----------------------------------------------------------------------
    // Bridge Endpoints: Clipboard, Mac Windows, Bidirectional Drop
    // -----------------------------------------------------------------------

    if (pathname === '/api/v1/bridge/clipboard' && method === 'GET') {
      const { state } = this.syncClipboardFromAdapter(false);
      this.sendJson(res, 200, state);
      return;
    }

    if (pathname === '/api/v1/bridge/clipboard/image' && method === 'GET') {
      const { state, pngBytes } = this.syncClipboardFromAdapter(false);
      let effectiveBytes = pngBytes && pngBytes.length > 0 ? pngBytes : null;
      if (!effectiveBytes && state.kind !== 'image') {
        try {
          const fallbackImg = this.clipboardAdapter.readImage();
          if (fallbackImg && fallbackImg.pngBytes.length > 0) {
            effectiveBytes = fallbackImg.pngBytes;
          }
        } catch {
          effectiveBytes = null;
        }
      }
      if (!effectiveBytes || effectiveBytes.length === 0) {
        this.sendJson(res, 404, {
          ok: false,
          error: 'no_clipboard_image',
          message: '当前 Mac 剪贴板中没有图片',
        });
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'Content-Length': effectiveBytes.length,
        'X-Clipboard-Rev': String(state.rev),
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      });
      res.end(effectiveBytes);
      return;
    }

    if (pathname === '/api/v1/bridge/clipboard/text' && method === 'POST') {
      const body = await this.readJsonBodyOrRespond(req, res, false, 512 * 1024);
      if (body === undefined) return;
      const parsed = BridgeClipboardTextBodySchema.safeParse(body);
      if (!parsed.success) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: '剪贴板文本参数无效',
        });
        return;
      }
      if (Buffer.byteLength(parsed.data.text, 'utf8') > MAX_CLIPBOARD_TEXT_BYTES) {
        this.sendJson(res, 413, {
          ok: false,
          error: 'payload_too_large',
          message: '剪贴板文本超过 256 KB 上限',
        });
        return;
      }
      const result = this.writeClipboardTextFromMobile(
        parsed.data.text,
        parsed.data.restorePreviousAfterMs,
      );
      this.sendJson(res, 200, {
        ok: true,
        rev: result.rev,
        updatedAt: result.updatedAt,
        ...(result.restoreScheduled ? { restoreScheduled: true } : {}),
      });
      return;
    }

    if (pathname === '/api/v1/bridge/clipboard/image' && method === 'POST') {
      const contentType = normalizeHeaderMime(req.headers['content-type']);
      if (contentType.length > 0 && !ALLOWED_CLIPBOARD_IMAGE_MIMES.has(contentType)) {
        req.resume();
        this.sendJson(res, 415, {
          ok: false,
          error: 'unsupported_media_type',
          message: '仅支持 PNG / JPEG / WebP 图片格式',
        });
        return;
      }

      let rawBytes: Buffer;
      try {
        rawBytes = await this.readRawBodyWithLimit(
          req,
          MAX_CLIPBOARD_IMAGE_BYTES,
          '图片大小超过 16 MB 上限',
        );
      } catch (err: unknown) {
        if (err instanceof PayloadTooLargeError) {
          this.sendJson(res, 413, {
            ok: false,
            error: 'payload_too_large',
            message: err.message,
          });
          return;
        }
        this.sendJson(res, 400, {
          ok: false,
          error: 'bad_request',
          message: '读取图片数据失败',
        });
        return;
      }

      if (rawBytes.length === 0) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'empty_image',
          message: '图片内容不能为空',
        });
        return;
      }

      const written = this.writeClipboardImageFromMobile(rawBytes);
      if (!written.ok) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_image',
          message: written.message,
        });
        return;
      }

      this.sendJson(res, 200, written);
      return;
    }

    if (pathname === '/api/v1/bridge/windows' && method === 'GET') {
      const result = await this.macWindowControl.listWindows();
      this.sendJson(res, 200, result);
      return;
    }

    if (pathname === '/api/v1/bridge/windows/focus' && method === 'POST') {
      const body = await this.readJsonBodyOrRespond(req, res, false);
      if (body === undefined) return;
      const parsed = BridgeWindowFocusBodySchema.safeParse(body);
      if (!parsed.success) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: `窗口切换参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
        });
        return;
      }
      const result = await this.macWindowControl.focusWindow(parsed.data);
      this.sendJson(res, 200, result);
      return;
    }

    if (pathname === '/api/v1/bridge/system' && method === 'GET') {
      await this.macNameReady;
      const result = await this.macPowerControl.getSystemStatus(this.macName);
      this.sendJson(res, result.ok ? 200 : 500, result);
      return;
    }

    if (pathname === '/api/v1/bridge/system/keep-awake' && method === 'POST') {
      const body = await this.readJsonBodyOrRespond(req, res, false);
      if (body === undefined) return;
      const parsed = BridgeKeepAwakeBodySchema.safeParse(body);
      if (!parsed.success) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: `防休眠参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
        });
        return;
      }
      await this.macNameReady;
      const result = await this.macPowerControl.setKeepAwake(parsed.data, this.macName);
      if (result.ok) {
        this.notifyDesktopBridgeEvent({ type: 'preferences_updated' });
      }
      this.sendJson(res, result.ok ? 200 : 500, result);
      return;
    }

    if (pathname === '/api/v1/bridge/system/wake-display' && method === 'POST') {
      const body = await this.readJsonBodyOrRespond(req, res, true);
      if (body === undefined) return;
      const result = await this.macPowerControl.wakeDisplay();
      this.sendJson(res, 200, result);
      return;
    }

    if (pathname === '/api/v1/bridge/drops' && method === 'GET') {
      this.sendJson(res, 200, {
        items: this.dropStore.listItems(),
      });
      return;
    }

    if (pathname === '/api/v1/bridge/drops' && method === 'POST') {
      const body = await this.readJsonBodyOrRespond(req, res, false, 512 * 1024);
      if (body === undefined) return;
      const parsed = BridgeCreateTextDropBodySchema.safeParse(body);
      if (!parsed.success) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: `随手传参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
        });
        return;
      }
      if (Buffer.byteLength(parsed.data.text, 'utf8') > MAX_DROP_TEXT_BYTES) {
        this.sendJson(res, 413, {
          ok: false,
          error: 'payload_too_large',
          message: '文本内容超过 256 KB 上限',
        });
        return;
      }

      const action = parsed.data.action;
      if (action === 'open_url') {
        const validated = validateExternalUrl(parsed.data.text);
        if (!validated.ok) {
          this.sendJson(res, 400, {
            ok: false,
            error: 'invalid_url',
            message: validated.message,
          });
          return;
        }
      }

      const created = await this.dropStore.createTextDrop({
        direction: 'mobile_to_mac',
        kind: parsed.data.kind,
        text: parsed.data.text,
      });
      if (!created.ok) {
        this.sendJson(res, created.status, {
          ok: false,
          error: created.error,
          message: created.message,
        });
        return;
      }

      const item = created.item;
      if (action === 'clipboard' && item.text) {
        this.writeClipboardTextFromMobile(item.text);
      } else if (action === 'open_url' && item.text) {
        const validated = validateExternalUrl(item.text);
        if (validated.ok) {
          void this.openExternalUrlFn(validated.url).catch(() => undefined);
        }
      }

      try {
        this.onMobileDropReceived?.(item, action);
      } catch {
        // Isolate desktop notification errors from HTTP response
      }

      this.broadcastBridgeEvent({ type: 'drop_created', item });
      this.sendJson(res, 200, { ok: true, item });
      return;
    }

    if (pathname === '/api/v1/bridge/drops/file' && method === 'POST') {
      const rawAction = firstHeaderString(req.headers['x-drop-action'])?.trim();
      let action: MobileDropFileAction = 'save';
      if (rawAction && rawAction.length > 0) {
        const parsedAction = MobileDropFileActionSchema.safeParse(rawAction);
        if (!parsedAction.success) {
          req.resume();
          this.sendJson(res, 400, {
            ok: false,
            error: 'invalid_request',
            message: 'X-Drop-Action 参数无效（仅支持 save 或 clipboard）',
          });
          return;
        }
        action = parsedAction.data;
      }

      const rawFileName = firstHeaderString(req.headers['x-file-name']);
      const contentType = firstHeaderString(req.headers['content-type']);
      const rawLength = firstHeaderString(req.headers['content-length']);
      const declaredLength =
        rawLength !== undefined && rawLength.trim().length > 0 ? Number(rawLength) : undefined;

      const saved = await this.dropStore.saveInboundMobileFileStream(req, {
        rawFileName,
        contentType,
        declaredLength,
      });
      if (!saved.ok) {
        req.resume();
        this.sendJson(res, saved.status, {
          ok: false,
          error: saved.error,
          message: saved.message,
        });
        return;
      }

      const item = saved.item;
      let clipboardWritten = false;
      if (
        action === 'clipboard' &&
        item.kind === 'image' &&
        item.savedPath &&
        (item.size ?? 0) <= MAX_CLIPBOARD_IMAGE_BYTES
      ) {
        try {
          const imgBytes = await readFile(item.savedPath);
          const clipResult = this.writeClipboardImageFromMobile(imgBytes);
          clipboardWritten = clipResult.ok;
        } catch {
          clipboardWritten = false;
        }
      }

      const effectiveAction: MobileDropFileAction = clipboardWritten ? 'clipboard' : 'save';

      try {
        this.onMobileDropReceived?.(item, effectiveAction);
      } catch {
        // Isolate desktop notification errors from HTTP response
      }

      this.broadcastBridgeEvent({ type: 'drop_created', item });
      this.sendJson(res, 200, {
        ok: true,
        item,
        ...(action === 'clipboard' ? { clipboardWritten } : {}),
      });
      return;
    }

    const dropFileMatch = /^\/api\/v1\/bridge\/drops\/([^/]+)\/file$/.exec(pathname);
    if (dropFileMatch && (method === 'GET' || method === 'HEAD')) {
      const dropId = dropFileMatch[1] ?? '';
      const resolved = await this.dropStore.resolveFileForDownload(dropId);
      if (!resolved.ok) {
        this.sendJson(res, resolved.status, {
          ok: false,
          error: resolved.error,
          message: resolved.message,
        });
        return;
      }

      const baseHeaders: Record<string, string | number> = {
        'Content-Type': resolved.mime,
        'Content-Disposition': buildContentDisposition(resolved.fileName),
        'X-File-Sha256': resolved.item.sha256 ?? '',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      };
      this.streamFileWithRange(req, res, method, resolved.filePath, resolved.size, baseHeaders);
      return;
    }

    const dropDeleteMatch = /^\/api\/v1\/bridge\/drops\/([^/]+)$/.exec(pathname);
    if (dropDeleteMatch && method === 'DELETE') {
      req.resume();
      const dropId = dropDeleteMatch[1] ?? '';
      const { deleted } = await this.dropStore.deleteDrop(dropId);
      if (!deleted) {
        this.sendJson(res, 404, {
          ok: false,
          error: 'not_found',
          message: '随手传记录不存在',
        });
        return;
      }
      this.broadcastBridgeEvent({ type: 'drop_deleted', id: dropId });
      this.sendJson(res, 200, { ok: true, id: dropId });
      return;
    }

    // -----------------------------------------------------------------------
    // Antigravity Remote Endpoints (`/api/v1/agy/*`)
    // -----------------------------------------------------------------------
    if (pathname.startsWith('/api/v1/agy/')) {
      const handled = await this.handleAgyRequest(req, res, method, pathname, parsedUrl);
      if (handled) {
        return;
      }
    }

    // -----------------------------------------------------------------------
    // Local Agent IM Allowlisted Proxy Endpoints (`/api/v1/im/*`)
    // -----------------------------------------------------------------------
    if (pathname.startsWith('/api/v1/im/')) {
      const handled = await this.handleLocalImRequest(req, res, method, pathname, parsedUrl);
      if (handled) {
        return;
      }
    }

    this.sendJson(res, 404, {
      ok: false,
      error: 'not_found',
      message: '接口不存在',
    });
  }

  private decodeRouteSegment(raw: string): string | null {
    try {
      const decoded = decodeURIComponent(raw).trim();
      return decoded.length > 0 ? decoded : null;
    } catch {
      return null;
    }
  }

  private parseNonNegativeIntQuery(raw: string | null): number | null | 'invalid' {
    if (raw === null || raw.trim().length === 0) {
      return null;
    }
    const trimmed = raw.trim();
    if (!/^\d{1,12}$/.test(trimmed)) {
      return 'invalid';
    }
    const num = Number(trimmed);
    return Number.isSafeInteger(num) && num >= 0 ? num : 'invalid';
  }

  private async handleAgyRequest(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    pathname: string,
    parsedUrl: URL,
  ): Promise<boolean> {
    if (pathname === '/api/v1/agy/status' && method === 'GET') {
      if (!this.agyAcpBridge) {
        this.sendJson(res, 503, {
          ok: false,
          error: 'agy_unavailable',
          message: 'AGY 远程操控服务未启用',
        });
        return true;
      }
      const status = await this.agyAcpBridge.getStatus();
      this.sendJson(res, 200, { ok: true, ...status });
      return true;
    }

    if (pathname === '/api/v1/agy/fs/dirs' && method === 'GET') {
      if (!this.agyAcpBridge) {
        this.sendJson(res, 503, {
          ok: false,
          error: 'agy_unavailable',
          message: 'AGY 远程操控服务未启用',
        });
        return true;
      }
      const rawPath = parsedUrl.searchParams.get('path') ?? undefined;
      const result = await this.agyAcpBridge.listDirectories(rawPath);
      if (!result.ok) {
        this.sendJson(res, result.status, {
          ok: false,
          error: result.error,
          message: result.message,
        });
        return true;
      }
      this.sendJson(res, 200, { ok: true, ...result.listing });
      return true;
    }

    if (pathname === '/api/v1/agy/fs/file' && method === 'GET') {
      if (!this.agyAcpBridge) {
        this.sendJson(res, 503, {
          ok: false,
          error: 'agy_unavailable',
          message: 'AGY 远程操控服务未启用',
        });
        return true;
      }
      const rawPath = (parsedUrl.searchParams.get('path') ?? '').trim();
      const rawStart = this.parseNonNegativeIntQuery(parsedUrl.searchParams.get('startLine'));
      const rawEnd = this.parseNonNegativeIntQuery(parsedUrl.searchParams.get('endLine'));
      if (rawStart === 'invalid' || rawEnd === 'invalid') {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: '行号参数 startLine / endLine 无效',
        });
        return true;
      }
      const result = await this.agyAcpBridge.readFilePreview(rawPath, {
        ...(rawStart !== null && rawStart >= 1 ? { startLine: rawStart } : {}),
        ...(rawEnd !== null && rawEnd >= 1 ? { endLine: rawEnd } : {}),
      });
      if (!result.ok) {
        this.sendJson(res, result.status, {
          ok: false,
          error: result.error,
          message: result.message,
        });
        return true;
      }
      this.sendJson(res, 200, { ok: true, ...result.file });
      return true;
    }

    if (pathname === '/api/v1/agy/sessions' && method === 'GET') {
      const sourceParam = (parsedUrl.searchParams.get('source') ?? 'all').trim().toLowerCase();
      if (
        sourceParam !== 'all' &&
        sourceParam !== 'interactive' &&
        sourceParam !== 'desktop'
      ) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: 'source 参数仅支持 all、interactive 或 desktop',
        });
        return true;
      }

      const rawLimit = this.parseNonNegativeIntQuery(parsedUrl.searchParams.get('limit'));
      const rawOffset = this.parseNonNegativeIntQuery(parsedUrl.searchParams.get('offset'));
      if (rawLimit === 'invalid' || rawOffset === 'invalid') {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: '分页参数 limit / offset 无效',
        });
        return true;
      }

      const q = (parsedUrl.searchParams.get('q') ?? '').trim();
      const workspace = (parsedUrl.searchParams.get('workspace') ?? '').trim();
      const limit = rawLimit !== null ? Math.min(100, Math.max(1, rawLimit)) : 30;
      const offset = rawOffset ?? 0;
      const includeArchivedRaw = (parsedUrl.searchParams.get('includeArchived') ?? '')
        .trim()
        .toLowerCase();
      const includeArchived = includeArchivedRaw === 'true' || includeArchivedRaw === '1';

      const [interactive, desktopResult] = await Promise.all([
        sourceParam !== 'desktop' && this.agyAcpBridge
          ? this.agyAcpBridge.listInteractiveSessions()
          : Promise.resolve([]),
        sourceParam !== 'interactive' && this.agyDesktopHistory
          ? this.agyDesktopHistory.listSessions({
              q,
              ...(workspace.length > 0 ? { workspace } : {}),
              limit,
              offset,
              includeArchived,
            })
          : Promise.resolve({ sessions: [], total: 0 }),
      ]);

      this.sendJson(res, 200, {
        ok: true,
        interactive,
        desktop: desktopResult.sessions,
        desktopTotal: desktopResult.total,
      });
      return true;
    }

    if (pathname === '/api/v1/agy/sessions' && method === 'POST') {
      if (!this.agyAcpBridge) {
        req.resume();
        this.sendJson(res, 503, {
          ok: false,
          error: 'agy_unavailable',
          message: 'AGY 远程操控服务未启用',
        });
        return true;
      }
      const body = await this.readJsonBodyOrRespond(req, res, false);
      if (body === undefined) return true;
      const parsed = AgyCreateSessionInputSchema.safeParse(body);
      if (!parsed.success) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: `创建会话参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
        });
        return true;
      }
      const created = await this.agyAcpBridge.createSession(parsed.data);
      if (!created.ok) {
        this.sendJson(res, created.status, {
          ok: false,
          error: created.error,
          message: created.message,
        });
        return true;
      }
      this.sendJson(res, 200, { ok: true, ...created.session });
      return true;
    }

    const sessionDetailMatch = /^\/api\/v1\/agy\/sessions\/([^/]+)$/.exec(pathname);
    if (sessionDetailMatch && (method === 'GET' || method === 'DELETE')) {
      if (!this.agyAcpBridge) {
        this.sendJson(res, 503, {
          ok: false,
          error: 'agy_unavailable',
          message: 'AGY 远程操控服务未启用',
        });
        return true;
      }
      const sessionId = this.decodeRouteSegment(sessionDetailMatch[1] ?? '');
      if (!sessionId) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_session_id',
          message: '会话 ID 无效',
        });
        return true;
      }
      if (method === 'DELETE') {
        req.resume();
        const closed = await this.agyAcpBridge.closeSession(sessionId);
        if (!closed.ok) {
          this.sendJson(res, closed.status, {
            ok: false,
            error: closed.error,
            message: closed.message,
          });
          return true;
        }
        this.sendJson(res, 200, { ok: true, sessionId: closed.sessionId });
        return true;
      }
      const detail = await this.agyAcpBridge.getSessionDetail(sessionId);
      if (!detail.ok) {
        this.sendJson(res, detail.status, {
          ok: false,
          error: detail.error,
          message: detail.message,
        });
        return true;
      }
      this.sendJson(res, 200, { ok: true, ...detail.session });
      return true;
    }

    const promptMatch = /^\/api\/v1\/agy\/sessions\/([^/]+)\/prompt$/.exec(pathname);
    if (promptMatch && method === 'POST') {
      if (!this.agyAcpBridge) {
        req.resume();
        this.sendJson(res, 503, {
          ok: false,
          error: 'agy_unavailable',
          message: 'AGY 远程操控服务未启用',
        });
        return true;
      }
      const sessionId = this.decodeRouteSegment(promptMatch[1] ?? '');
      if (!sessionId) {
        req.resume();
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_session_id',
          message: '会话 ID 无效',
        });
        return true;
      }
      // Relax JSON body limit to 16 MB ONLY on this image-capable prompt route
      const body = await this.readJsonBodyOrRespond(req, res, false, MAX_AGY_PROMPT_BODY_BYTES);
      if (body === undefined) return true;
      const parsed = AgyPromptInputSchema.safeParse(body);
      if (!parsed.success) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: `发送消息参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
        });
        return true;
      }
      const result = await this.agyAcpBridge.sendPrompt(sessionId, parsed.data);
      if (!result.ok) {
        this.sendJson(res, result.status, {
          ok: false,
          error: result.error,
          message: result.message,
        });
        return true;
      }
      this.sendJson(res, 200, {
        ok: true,
        sessionId: result.sessionId,
        turnId: result.turnId,
        messageId: result.messageId,
        status: result.status,
      });
      return true;
    }

    const cancelMatch = /^\/api\/v1\/agy\/sessions\/([^/]+)\/cancel$/.exec(pathname);
    if (cancelMatch && method === 'POST') {
      if (!this.agyAcpBridge) {
        req.resume();
        this.sendJson(res, 503, {
          ok: false,
          error: 'agy_unavailable',
          message: 'AGY 远程操控服务未启用',
        });
        return true;
      }
      const sessionId = this.decodeRouteSegment(cancelMatch[1] ?? '');
      if (!sessionId) {
        req.resume();
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_session_id',
          message: '会话 ID 无效',
        });
        return true;
      }
      req.resume();
      const result = await this.agyAcpBridge.cancelSession(sessionId);
      if (!result.ok) {
        this.sendJson(res, result.status, {
          ok: false,
          error: result.error,
          message: result.message,
        });
        return true;
      }
      this.sendJson(res, 200, {
        ok: true,
        sessionId: result.sessionId,
        cancelled: result.cancelled,
      });
      return true;
    }

    const configMatch = /^\/api\/v1\/agy\/sessions\/([^/]+)\/config$/.exec(pathname);
    if (configMatch && method === 'POST') {
      if (!this.agyAcpBridge) {
        req.resume();
        this.sendJson(res, 503, {
          ok: false,
          error: 'agy_unavailable',
          message: 'AGY 远程操控服务未启用',
        });
        return true;
      }
      const sessionId = this.decodeRouteSegment(configMatch[1] ?? '');
      if (!sessionId) {
        req.resume();
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_session_id',
          message: '会话 ID 无效',
        });
        return true;
      }
      const body = await this.readJsonBodyOrRespond(req, res, false);
      if (body === undefined) return true;
      const parsed = AgySessionConfigInputSchema.safeParse(body);
      if (!parsed.success) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: `会话配置参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
        });
        return true;
      }
      const result = await this.agyAcpBridge.updateSessionConfig(sessionId, parsed.data);
      if (!result.ok) {
        this.sendJson(res, result.status, {
          ok: false,
          error: result.error,
          message: result.message,
        });
        return true;
      }
      this.sendJson(res, 200, {
        ok: true,
        sessionId: result.sessionId,
        modelId: result.modelId,
        modeId: result.modeId,
        alwaysAllowInSession: result.alwaysAllowInSession,
      });
      return true;
    }

    const permMatch = /^\/api\/v1\/agy\/sessions\/([^/]+)\/permissions\/([^/]+)$/.exec(pathname);
    if (permMatch && method === 'POST') {
      if (!this.agyAcpBridge) {
        req.resume();
        this.sendJson(res, 503, {
          ok: false,
          error: 'agy_unavailable',
          message: 'AGY 远程操控服务未启用',
        });
        return true;
      }
      const sessionId = this.decodeRouteSegment(permMatch[1] ?? '');
      const permId = this.decodeRouteSegment(permMatch[2] ?? '');
      if (!sessionId || !permId) {
        req.resume();
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: '会话或审批 ID 无效',
        });
        return true;
      }
      const body = await this.readJsonBodyOrRespond(req, res, false);
      if (body === undefined) return true;
      const parsed = AgyPermissionRespondInputSchema.safeParse(body);
      if (!parsed.success) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: `审批决策参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
        });
        return true;
      }
      const result = await this.agyAcpBridge.respondPermission(
        sessionId,
        permId,
        parsed.data.decision,
      );
      if (!result.ok) {
        this.sendJson(res, result.status, {
          ok: false,
          error: result.error,
          message: result.message,
        });
        return true;
      }
      this.sendJson(res, 200, {
        ok: true,
        sessionId: result.sessionId,
        permissionId: result.permissionId,
        decision: result.decision,
        modeId: result.modeId,
        alwaysAllowInSession: result.alwaysAllowInSession,
      });
      return true;
    }

    const desktopMsgMatch = /^\/api\/v1\/agy\/desktop\/([^/]+)\/messages$/.exec(pathname);
    if (desktopMsgMatch && method === 'GET') {
      if (!this.agyDesktopHistory) {
        this.sendJson(res, 503, {
          ok: false,
          error: 'agy_history_unavailable',
          message: '桌面会话历史服务未启用',
        });
        return true;
      }
      const conversationId = this.decodeRouteSegment(desktopMsgMatch[1] ?? '');
      if (!conversationId) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_conversation_id',
          message: '桌面会话 ID 无效',
        });
        return true;
      }
      const rawLimit = this.parseNonNegativeIntQuery(parsedUrl.searchParams.get('limit'));
      const rawBeforeStep = this.parseNonNegativeIntQuery(parsedUrl.searchParams.get('beforeStep'));
      if (rawLimit === 'invalid' || rawBeforeStep === 'invalid') {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: '分页参数 limit / beforeStep 无效',
        });
        return true;
      }
      const result = await this.agyDesktopHistory.getSessionMessages(conversationId, {
        limit: rawLimit ?? 40,
        ...(rawBeforeStep !== null ? { beforeStep: rawBeforeStep } : {}),
      });
      if (!result.ok) {
        this.sendJson(res, result.status, {
          ok: false,
          error: result.error,
          message: result.message,
        });
        return true;
      }
      this.sendJson(res, 200, { ok: true, ...result.page });
      return true;
    }

    const desktopForkMatch = /^\/api\/v1\/agy\/desktop\/([^/]+)\/fork$/.exec(pathname);
    if (desktopForkMatch && method === 'POST') {
      if (!this.agyAcpBridge || !this.agyDesktopHistory) {
        req.resume();
        this.sendJson(res, 503, {
          ok: false,
          error: 'agy_unavailable',
          message: 'AGY 远程操控或桌面历史服务未启用',
        });
        return true;
      }
      const conversationId = this.decodeRouteSegment(desktopForkMatch[1] ?? '');
      if (!conversationId) {
        req.resume();
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_conversation_id',
          message: '桌面会话 ID 无效',
        });
        return true;
      }
      const body = await this.readJsonBodyOrRespond(req, res, true);
      if (body === undefined) return true;
      const parsed = AgyForkDesktopInputSchema.safeParse(body);
      if (!parsed.success) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: `续聊参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
        });
        return true;
      }

      const forkCtx = await this.agyDesktopHistory.buildForkContext(conversationId);
      if (!forkCtx.ok) {
        this.sendJson(res, forkCtx.status, {
          ok: false,
          error: forkCtx.error,
          message: forkCtx.message,
        });
        return true;
      }

      let created = await this.agyAcpBridge.createSession({
        cwd: forkCtx.workspacePath ?? this.agyFallbackHomeDir,
        modelId: parsed.data.modelId,
        modeId: parsed.data.modeId,
      });
      // If the historical workspace folder no longer exists on disk, fall back to home dir cleanly
      if (!created.ok && created.error === 'invalid_cwd' && forkCtx.workspacePath !== null) {
        created = await this.agyAcpBridge.createSession({
          cwd: this.agyFallbackHomeDir,
          modelId: parsed.data.modelId,
          modeId: parsed.data.modeId,
        });
      }
      if (!created.ok) {
        this.sendJson(res, created.status, {
          ok: false,
          error: created.error,
          message: created.message,
        });
        return true;
      }

      const handoffPrompt = parsed.data.prompt
        ? `${forkCtx.contextSummary}\n\n---\n用户的新指令：\n${parsed.data.prompt}`
        : `${forkCtx.contextSummary}\n\n---\n请基于以上桌面会话上下文继续，简要确认当前上下文并等待我的下一步指令。`;

      const promptRes = await this.agyAcpBridge.sendPrompt(created.session.sessionId, {
        text: handoffPrompt,
        images: [],
      });

      const refreshed = await this.agyAcpBridge.getSessionDetail(created.session.sessionId);
      const finalSession = refreshed.ok ? refreshed.session : created.session;

      this.sendJson(res, 200, {
        ok: true,
        ...finalSession,
        forkedFromConversationId: conversationId,
        initialPromptSent: promptRes.ok,
      });
      return true;
    }

    return false;
  }

  private sendLocalImResult<T extends object>(
    res: ServerResponse,
    result: LocalImResult<T>,
  ): void {
    if (result.ok) {
      this.sendJson(res, 200, result);
      return;
    }
    if (result.statusCode === 401 || result.statusCode === 403) {
      this.sendJson(res, 502, {
        ok: false,
        error: 'im_upstream_auth_failed',
        message: '本机 Agent IM 令牌认证失败，请在 Mac 端设置检查 Agent IM 访问令牌',
      });
      return;
    }
    const status =
      result.statusCode && result.statusCode >= 400 && result.statusCode <= 599
        ? result.statusCode
        : 502;
    this.sendJson(res, status, {
      ok: false,
      error: 'im_bridge_error',
      message: result.message,
    });
  }

  private async handleLocalImRequest(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    pathname: string,
    parsedUrl: URL,
  ): Promise<boolean> {
    const bridge = this.localImBridge;

    const requireBridgeOr503 = (): LocalImBridgeLike | null => {
      if (!bridge) {
        req.resume();
        this.sendJson(res, 503, {
          ok: false,
          error: 'im_unavailable',
          message: 'Agent IM 桥接服务未启用',
        });
        return null;
      }
      return bridge;
    };

    const decodeImId = (rawSegment: string): string | null => {
      const decoded = this.decodeRouteSegment(rawSegment);
      if (!decoded) return null;
      const checked = LocalImIdSchema.safeParse(decoded);
      return checked.success ? checked.data : null;
    };

    // GET /api/v1/im/status
    if (pathname === '/api/v1/im/status' && method === 'GET') {
      const active = requireBridgeOr503();
      if (!active) return true;
      const status = await active.refreshStatus();
      this.sendJson(res, 200, { ok: true, ...status });
      return true;
    }

    // GET /api/v1/im/sync?sincePts=<n>
    if (pathname === '/api/v1/im/sync' && method === 'GET') {
      const active = requireBridgeOr503();
      if (!active) return true;
      const parsedPts = this.parseNonNegativeIntQuery(parsedUrl.searchParams.get('sincePts'));
      if (parsedPts === 'invalid') {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: 'sincePts 参数无效',
        });
        return true;
      }
      const result = await active.sync(parsedPts ?? 0);
      this.sendLocalImResult(res, result);
      return true;
    }

    // GET /api/v1/im/chats?folder=<all|chats|topics|channels>
    if (pathname === '/api/v1/im/chats' && method === 'GET') {
      const active = requireBridgeOr503();
      if (!active) return true;
      const folderRaw = parsedUrl.searchParams.get('folder') ?? 'all';
      const parsedFolder = LocalImFolderSchema.safeParse(folderRaw);
      if (!parsedFolder.success) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: 'folder 参数仅支持 all、chats、topics 或 channels',
        });
        return true;
      }
      const result = await active.listChats(parsedFolder.data);
      this.sendLocalImResult(res, result);
      return true;
    }

    // POST /api/v1/im/chats
    if (pathname === '/api/v1/im/chats' && method === 'POST') {
      const active = requireBridgeOr503();
      if (!active) return true;
      const body = await this.readJsonBodyOrRespond(req, res, false);
      if (body === undefined) return true;
      const parsed = LocalImCreateChatInputSchema.safeParse(body);
      if (!parsed.success) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: `创建会话参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
        });
        return true;
      }
      const result = await active.createChat(parsed.data);
      this.sendLocalImResult(res, result);
      return true;
    }

    // PATCH|DELETE /api/v1/im/chats/:chatId
    const chatMatch = /^\/api\/v1\/im\/chats\/([^/]+)$/.exec(pathname);
    if (chatMatch && (method === 'PATCH' || method === 'DELETE')) {
      const active = requireBridgeOr503();
      if (!active) return true;
      const chatId = decodeImId(chatMatch[1] ?? '');
      if (!chatId) {
        req.resume();
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_chat_id',
          message: '会话 ID 无效',
        });
        return true;
      }
      if (method === 'DELETE') {
        req.resume();
        const result = await active.deleteChat(chatId);
        this.sendLocalImResult(res, result);
        return true;
      }
      const body = await this.readJsonBodyOrRespond(req, res, false);
      if (body === undefined) return true;
      const parsed = LocalImPatchChatBodySchema.safeParse(body);
      if (!parsed.success) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: `更新会话参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
        });
        return true;
      }
      const result = await active.patchChat({ chatId, ...parsed.data });
      this.sendLocalImResult(res, result);
      return true;
    }

    // GET|POST /api/v1/im/chats/:chatId/topics
    const topicsMatch = /^\/api\/v1\/im\/chats\/([^/]+)\/topics$/.exec(pathname);
    if (topicsMatch && (method === 'GET' || method === 'POST')) {
      const active = requireBridgeOr503();
      if (!active) return true;
      const chatId = decodeImId(topicsMatch[1] ?? '');
      if (!chatId) {
        req.resume();
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_chat_id',
          message: '会话 ID 无效',
        });
        return true;
      }
      if (method === 'GET') {
        const result = await active.listTopics(chatId);
        this.sendLocalImResult(res, result);
        return true;
      }
      const body = await this.readJsonBodyOrRespond(req, res, false);
      if (body === undefined) return true;
      const parsed = LocalImCreateTopicBodySchema.safeParse(body);
      if (!parsed.success) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: `创建专题参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
        });
        return true;
      }
      const result = await active.createTopic({ chatId, ...parsed.data });
      this.sendLocalImResult(res, result);
      return true;
    }

    // PATCH /api/v1/im/chats/:chatId/topics/:topicId
    const topicPatchMatch = /^\/api\/v1\/im\/chats\/([^/]+)\/topics\/([^/]+)$/.exec(pathname);
    if (topicPatchMatch && method === 'PATCH') {
      const active = requireBridgeOr503();
      if (!active) return true;
      const chatId = decodeImId(topicPatchMatch[1] ?? '');
      const topicId = decodeImId(topicPatchMatch[2] ?? '');
      if (!chatId || !topicId) {
        req.resume();
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: '会话或专题 ID 无效',
        });
        return true;
      }
      const body = await this.readJsonBodyOrRespond(req, res, false);
      if (body === undefined) return true;
      const parsed = LocalImPatchTopicBodySchema.safeParse(body);
      if (!parsed.success) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: `更新专题参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
        });
        return true;
      }
      const result = await active.patchTopic({ chatId, topicId, ...parsed.data });
      this.sendLocalImResult(res, result);
      return true;
    }

    // GET /api/v1/im/chats/:chatId/session?topicId=<id>
    const sessionMatch = /^\/api\/v1\/im\/chats\/([^/]+)\/session$/.exec(pathname);
    if (sessionMatch && method === 'GET') {
      const active = requireBridgeOr503();
      if (!active) return true;
      const chatId = decodeImId(sessionMatch[1] ?? '');
      if (!chatId) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_chat_id',
          message: '会话 ID 无效',
        });
        return true;
      }
      const rawTopicId = parsedUrl.searchParams.get('topicId');
      let topicId: string | undefined;
      if (rawTopicId !== null && rawTopicId.trim().length > 0) {
        const parsedTopic = LocalImIdSchema.safeParse(rawTopicId);
        if (!parsedTopic.success) {
          this.sendJson(res, 400, {
            ok: false,
            error: 'invalid_request',
            message: 'topicId 参数无效',
          });
          return true;
        }
        topicId = parsedTopic.data;
      }
      const result = await active.getSession({
        chatId,
        ...(topicId !== undefined ? { topicId } : {}),
      });
      this.sendLocalImResult(res, result);
      return true;
    }

    // GET|POST /api/v1/im/chats/:chatId/messages
    const messagesMatch = /^\/api\/v1\/im\/chats\/([^/]+)\/messages$/.exec(pathname);
    if (messagesMatch && (method === 'GET' || method === 'POST')) {
      const active = requireBridgeOr503();
      if (!active) return true;
      const chatId = decodeImId(messagesMatch[1] ?? '');
      if (!chatId) {
        req.resume();
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_chat_id',
          message: '会话 ID 无效',
        });
        return true;
      }
      if (method === 'GET') {
        const rawTopicId = parsedUrl.searchParams.get('topicId');
        let topicId: string | undefined;
        if (rawTopicId !== null && rawTopicId.trim().length > 0) {
          const parsedTopic = LocalImIdSchema.safeParse(rawTopicId);
          if (!parsedTopic.success) {
            this.sendJson(res, 400, {
              ok: false,
              error: 'invalid_request',
              message: 'topicId 参数无效',
            });
            return true;
          }
          topicId = parsedTopic.data;
        }
        const beforeSeq = this.parseNonNegativeIntQuery(parsedUrl.searchParams.get('beforeSeq'));
        const limit = this.parseNonNegativeIntQuery(parsedUrl.searchParams.get('limit'));
        if (beforeSeq === 'invalid' || limit === 'invalid' || (limit !== null && (limit < 1 || limit > 200))) {
          this.sendJson(res, 400, {
            ok: false,
            error: 'invalid_request',
            message: '分页参数 beforeSeq / limit 无效',
          });
          return true;
        }
        const result = await active.getMessages({
          chatId,
          ...(topicId !== undefined ? { topicId } : {}),
          ...(beforeSeq !== null ? { beforeSeq } : {}),
          ...(limit !== null ? { limit } : {}),
        });
        this.sendLocalImResult(res, result);
        return true;
      }
      const body = await this.readJsonBodyOrRespond(req, res, false);
      if (body === undefined) return true;
      const parsed = LocalImSendMessageBodySchema.safeParse(body);
      if (!parsed.success) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: `发送消息参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
        });
        return true;
      }
      const result = await active.sendMessage({ chatId, ...parsed.data });
      this.sendLocalImResult(res, result);
      return true;
    }

    // POST /api/v1/im/chats/:chatId/actions
    const actionsMatch = /^\/api\/v1\/im\/chats\/([^/]+)\/actions$/.exec(pathname);
    if (actionsMatch && method === 'POST') {
      const active = requireBridgeOr503();
      if (!active) return true;
      const chatId = decodeImId(actionsMatch[1] ?? '');
      if (!chatId) {
        req.resume();
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_chat_id',
          message: '会话 ID 无效',
        });
        return true;
      }
      const body = await this.readJsonBodyOrRespond(req, res, false);
      if (body === undefined) return true;
      const parsed = LocalImActionPayloadSchema.safeParse(body);
      if (!parsed.success) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: `交互动作参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
        });
        return true;
      }
      const result = await active.sendAction({ chatId, action: parsed.data });
      this.sendLocalImResult(res, result);
      return true;
    }

    // PUT /api/v1/im/chats/:chatId/read
    const readMatch = /^\/api\/v1\/im\/chats\/([^/]+)\/read$/.exec(pathname);
    if (readMatch && method === 'PUT') {
      const active = requireBridgeOr503();
      if (!active) return true;
      const chatId = decodeImId(readMatch[1] ?? '');
      if (!chatId) {
        req.resume();
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_chat_id',
          message: '会话 ID 无效',
        });
        return true;
      }
      const body = await this.readJsonBodyOrRespond(req, res, false);
      if (body === undefined) return true;
      const parsed = LocalImMarkReadBodySchema.safeParse(body);
      if (!parsed.success) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: `已读水位参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
        });
        return true;
      }
      const result = await active.markRead({ chatId, ...parsed.data });
      this.sendLocalImResult(res, result);
      return true;
    }

    // PUT /api/v1/im/chats/:chatId/draft
    const draftMatch = /^\/api\/v1\/im\/chats\/([^/]+)\/draft$/.exec(pathname);
    if (draftMatch && method === 'PUT') {
      const active = requireBridgeOr503();
      if (!active) return true;
      const chatId = decodeImId(draftMatch[1] ?? '');
      if (!chatId) {
        req.resume();
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_chat_id',
          message: '会话 ID 无效',
        });
        return true;
      }
      const body = await this.readJsonBodyOrRespond(req, res, false);
      if (body === undefined) return true;
      const parsed = LocalImSaveDraftBodySchema.safeParse(body);
      if (!parsed.success) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: `草稿参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
        });
        return true;
      }
      const result = await active.saveDraft({ chatId, ...parsed.data });
      this.sendLocalImResult(res, result);
      return true;
    }

    // POST /api/v1/im/attachments (JSON base64 or raw binary, 16 MiB cap)
    if (pathname === '/api/v1/im/attachments' && method === 'POST') {
      const active = requireBridgeOr503();
      if (!active) return true;
      const contentType = normalizeHeaderMime(req.headers['content-type']);
      const hasRawFilenameHeader = Boolean(firstHeaderString(req.headers['x-filename'])?.trim());
      if (contentType === 'application/json' && !hasRawFilenameHeader) {
        const maxJsonBytes = Math.ceil((LOCAL_IM_MAX_ATTACHMENT_BYTES * 4) / 3) + 64 * 1024;
        const body = await this.readJsonBodyOrRespond(req, res, false, maxJsonBytes);
        if (body === undefined) return true;
        const parsed = LocalImUploadAttachmentInputSchema.safeParse(body);
        if (!parsed.success) {
          this.sendJson(res, 400, {
            ok: false,
            error: 'invalid_request',
            message: `附件参数无效: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
          });
          return true;
        }
        const decodedBytes = Buffer.from(parsed.data.dataBase64, 'base64');
        if (decodedBytes.length === 0) {
          this.sendJson(res, 400, {
            ok: false,
            error: 'invalid_request',
            message: '附件内容不能为空',
          });
          return true;
        }
        if (decodedBytes.length > LOCAL_IM_MAX_ATTACHMENT_BYTES) {
          this.sendJson(res, 413, {
            ok: false,
            error: 'payload_too_large',
            message: '附件大小超过 16 MiB 上限',
          });
          return true;
        }
        const result = await active.uploadAttachmentBuffer({
          name: parsed.data.name,
          mimeType: parsed.data.mimeType,
          buffer: decodedBytes,
        });
        this.sendLocalImResult(res, result);
        return true;
      }

      const rawFilenameHeader = firstHeaderString(req.headers['x-filename']) ?? '';
      let decodedName = '';
      try {
        decodedName = decodeURIComponent(rawFilenameHeader).trim();
      } catch {
        decodedName = rawFilenameHeader.trim();
      }
      if (
        decodedName.length === 0 ||
        decodedName.length > 256 ||
        /[\0\r\n/\\]/.test(decodedName)
      ) {
        req.resume();
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_filename',
          message: '二进制附件上传必须提供合法的 X-Filename 请求头',
        });
        return true;
      }

      let rawBytes: Buffer;
      try {
        rawBytes = await this.readRawBodyWithLimit(
          req,
          LOCAL_IM_MAX_ATTACHMENT_BYTES,
          '附件大小超过 16 MiB 上限',
        );
      } catch (err: unknown) {
        if (err instanceof PayloadTooLargeError) {
          this.sendJson(res, 413, {
            ok: false,
            error: 'payload_too_large',
            message: err.message,
          });
          return true;
        }
        this.sendJson(res, 400, {
          ok: false,
          error: 'bad_request',
          message: '读取附件内容失败',
        });
        return true;
      }
      if (rawBytes.length === 0) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: '附件内容不能为空',
        });
        return true;
      }
      const result = await active.uploadAttachmentBuffer({
        name: decodedName,
        mimeType: contentType || 'application/octet-stream',
        buffer: rawBytes,
      });
      this.sendLocalImResult(res, result);
      return true;
    }

    // GET /api/v1/im/attachments/:attachmentId(?thumb=1)
    const attachmentGetMatch = /^\/api\/v1\/im\/attachments\/([^/]+)$/.exec(pathname);
    if (attachmentGetMatch && method === 'GET') {
      const active = requireBridgeOr503();
      if (!active) return true;
      const attachmentId = decodeImId(attachmentGetMatch[1] ?? '');
      if (!attachmentId) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_attachment_id',
          message: '附件 ID 无效',
        });
        return true;
      }
      const thumb = parsedUrl.searchParams.get('thumb') === '1';
      const abortController = new AbortController();
      const handleEarlyClientClose = (): void => {
        if (!res.writableFinished) {
          abortController.abort();
        }
      };
      res.once('close', handleEarlyClientClose);

      const opened = await active.openAttachmentStream(attachmentId, {
        thumb,
        signal: abortController.signal,
      });
      res.off('close', handleEarlyClientClose);

      if (!opened.ok) {
        if (res.destroyed || res.writableEnded) {
          return true;
        }
        if (opened.statusCode === 401 || opened.statusCode === 403) {
          this.sendJson(res, 502, {
            ok: false,
            error: 'im_upstream_auth_failed',
            message: '本机 Agent IM 令牌认证失败，请在 Mac 端设置检查 Agent IM 访问令牌',
          });
          return true;
        }
        const status =
          opened.statusCode && opened.statusCode >= 400 && opened.statusCode <= 599
            ? opened.statusCode
            : 502;
        this.sendJson(res, status, {
          ok: false,
          error: 'im_attachment_failed',
          message: opened.message,
        });
        return true;
      }

      if (res.destroyed || res.writableEnded) {
        opened.abort();
        return true;
      }

      const safeContentType = isUnsafeInlineAttachmentMime(opened.mimeType)
        ? 'application/octet-stream'
        : opened.mimeType || 'application/octet-stream';
      const headers: Record<string, string | number> = {
        'Content-Type': safeContentType,
        'Content-Disposition': buildContentDisposition(opened.name),
        'Content-Security-Policy': 'sandbox',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'private, max-age=300',
      };
      if (opened.contentLength !== undefined) {
        headers['Content-Length'] = opened.contentLength;
      }
      res.writeHead(200, headers);

      await new Promise<void>((resolve) => {
        let settled = false;
        let streamedBytes = 0;

        const done = (): void => {
          if (settled) return;
          settled = true;
          res.off('close', onResClose);
          res.off('error', onResError);
          res.off('finish', done);
          opened.stream.off('data', onUpstreamData);
          opened.stream.off('error', onUpstreamError);
          opened.stream.off('close', onUpstreamClose);
          resolve();
        };

        const onResClose = (): void => {
          if (!res.writableFinished) {
            opened.abort();
          }
          done();
        };
        const onResError = (): void => {
          opened.abort();
          done();
        };
        const onUpstreamError = (): void => {
          opened.abort();
          if (!res.destroyed) {
            res.destroy();
          }
          done();
        };
        const onUpstreamClose = (): void => {
          if (!opened.stream.complete && !res.writableEnded && !res.destroyed) {
            res.destroy();
          }
          done();
        };
        const onUpstreamData = (chunk: Buffer | string): void => {
          streamedBytes += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk, 'utf8');
          if (streamedBytes > LOCAL_IM_MAX_ATTACHMENT_BYTES) {
            opened.abort();
            if (!res.destroyed) {
              res.destroy();
            }
            done();
          }
        };

        res.once('close', onResClose);
        res.once('error', onResError);
        res.once('finish', done);
        opened.stream.once('error', onUpstreamError);
        opened.stream.once('close', onUpstreamClose);
        opened.stream.on('data', onUpstreamData);
        opened.stream.pipe(res);
      });
      return true;
    }

    // GET /api/v1/im/search?q=<query>&chatId=<optional>&limit=<n>
    if (pathname === '/api/v1/im/search' && method === 'GET') {
      const active = requireBridgeOr503();
      if (!active) return true;
      const q = (parsedUrl.searchParams.get('q') ?? '').trim();
      if (q.length === 0 || q.length > 256) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: '搜索关键词 q 不能为空且不超过 256 字符',
        });
        return true;
      }
      const rawChatId = parsedUrl.searchParams.get('chatId');
      let chatId: string | undefined;
      if (rawChatId !== null && rawChatId.trim().length > 0) {
        const parsedChat = LocalImIdSchema.safeParse(rawChatId);
        if (!parsedChat.success) {
          this.sendJson(res, 400, {
            ok: false,
            error: 'invalid_chat_id',
            message: 'chatId 参数无效',
          });
          return true;
        }
        chatId = parsedChat.data;
      }
      const limit = this.parseNonNegativeIntQuery(parsedUrl.searchParams.get('limit'));
      if (limit === 'invalid' || (limit !== null && (limit < 1 || limit > 100))) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: 'limit 参数须在 1–100 之间',
        });
        return true;
      }
      const result = await active.search({
        q,
        ...(chatId !== undefined ? { chatId } : {}),
        ...(limit !== null ? { limit } : {}),
      });
      this.sendLocalImResult(res, result);
      return true;
    }

    // GET /api/v1/im/channels/:channelId/feed?topicId=<optional>
    const channelFeedMatch = /^\/api\/v1\/im\/channels\/([^/]+)\/feed$/.exec(pathname);
    if (channelFeedMatch && method === 'GET') {
      const active = requireBridgeOr503();
      if (!active) return true;
      const decodedId = decodeImId(channelFeedMatch[1] ?? '');
      const parsedChannel = LocalImManagedChannelIdSchema.safeParse(decodedId);
      if (!parsedChannel.success) {
        this.sendJson(res, 404, {
          ok: false,
          error: 'channel_not_found',
          message: '未知推送频道',
        });
        return true;
      }
      const rawTopicId = parsedUrl.searchParams.get('topicId');
      let topicId: string | undefined;
      if (rawTopicId !== null && rawTopicId.trim().length > 0) {
        const parsedTopic = LocalImIdSchema.safeParse(rawTopicId);
        if (!parsedTopic.success) {
          this.sendJson(res, 400, {
            ok: false,
            error: 'invalid_topic_id',
            message: 'topicId 参数无效',
          });
          return true;
        }
        topicId = parsedTopic.data;
      }
      const result = await active.getChannelFeed({
        channelId: parsedChannel.data,
        ...(topicId !== undefined ? { topicId } : {}),
      });
      this.sendLocalImResult(res, result);
      return true;
    }

    // POST /api/v1/im/channels/:channelId/action
    const channelActionMatch = /^\/api\/v1\/im\/channels\/([^/]+)\/action$/.exec(pathname);
    if (channelActionMatch && method === 'POST') {
      const active = requireBridgeOr503();
      if (!active) return true;
      const decodedId = decodeImId(channelActionMatch[1] ?? '');
      const parsedChannel = LocalImManagedChannelIdSchema.safeParse(decodedId);
      if (!parsedChannel.success) {
        req.resume();
        this.sendJson(res, 404, {
          ok: false,
          error: 'channel_not_found',
          message: '未知推送频道',
        });
        return true;
      }
      const body = await this.readJsonBodyOrRespond(req, res, false);
      if (body === undefined) return true;
      const parsedAction = LocalImChannelActionPayloadSchema.safeParse(body);
      if (!parsedAction.success) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_request',
          message: `频道操作参数无效: ${parsedAction.error.issues[0]?.message ?? 'invalid'}`,
        });
        return true;
      }
      const result = await active.runChannelAction({
        channelId: parsedChannel.data,
        action: parsedAction.data,
      });
      this.sendLocalImResult(res, result);
      return true;
    }

    return false;
  }

  private async handlePairRequest(
    req: IncomingMessage,
    res: ServerResponse,
    clientIp: string,
  ): Promise<void> {
    if (!this.checkPairRateLimit(clientIp)) {
      this.sendJson(res, 429, {
        ok: false,
        error: 'rate_limited',
        message: '配对请求过于频繁，请稍后重试',
      });
      return;
    }

    const body = await this.readJsonBodyOrRespond(req, res, false);
    if (body === undefined) return;

    const parsed = PairRequestBodySchema.safeParse(body);
    if (!parsed.success) {
      this.sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: parsed.error.issues[0]?.message ?? '配对参数无效',
      });
      return;
    }

    this.pruneExpiredPairing();
    const current = this.activePairing;
    if (!current) {
      this.sendJson(res, 400, {
        ok: false,
        error: 'pairing_expired',
        message: '当前没有有效的配对会话或配对码已过期，请在 Mac 端重新生成',
      });
      return;
    }

    const providedBuf = Buffer.from(parsed.data.code, 'utf8');
    const expectedBuf = Buffer.from(current.session.code, 'utf8');
    const codeMatches =
      providedBuf.length === expectedBuf.length && timingSafeEqual(providedBuf, expectedBuf);

    if (!codeMatches) {
      current.failedAttempts += 1;
      if (current.failedAttempts >= MAX_PAIR_FAILURES) {
        this.activePairing = null;
        this.sendJson(res, 400, {
          ok: false,
          error: 'pairing_burned',
          message: '配对码连续输错 5 次已自动作废，请在 Mac 端重新生成',
        });
        return;
      }
      const remaining = MAX_PAIR_FAILURES - current.failedAttempts;
      this.sendJson(res, 400, {
        ok: false,
        error: 'invalid_code',
        message: `配对码错误（剩余 ${remaining} 次机会）`,
      });
      return;
    }

    // Consume pairing session synchronously BEFORE any await to prevent concurrent double-consumption
    this.activePairing = null;

    const deviceId = randomUUID();
    const deviceToken = randomBytes(32).toString('hex');
    const nowMs = this.now();
    const record: StoredMobileDeviceRecord = {
      id: deviceId,
      name: parsed.data.deviceName,
      tokenHash: sha256Hex(deviceToken),
      createdAt: nowMs,
      lastUsedAt: nowMs,
    };

    this.devices.set(deviceId, record);
    this.lastUsedPersistedAt.set(deviceId, nowMs);
    try {
      await this.persistDevices();
    } catch {
      this.devices.delete(deviceId);
      this.lastUsedPersistedAt.delete(deviceId);
      this.sendJson(res, 500, {
        ok: false,
        error: 'persist_failed',
        message: '保存配对设备凭据失败',
      });
      return;
    }

    this.sendJson(res, 200, {
      ok: true,
      deviceId,
      deviceToken,
      macName: this.macName,
      protocolVersion: 1,
    });
  }

  private parseSingleByteRange(
    rawRangeHeader: string | undefined,
    totalSize: number,
  ):
    | { readonly kind: 'none' }
    | { readonly kind: 'range'; readonly start: number; readonly end: number }
    | { readonly kind: 'unsatisfiable' } {
    if (!rawRangeHeader) {
      return { kind: 'none' };
    }
    const trimmed = rawRangeHeader.trim();
    if (!trimmed.toLowerCase().startsWith('bytes=')) {
      return { kind: 'none' };
    }
    const spec = trimmed.slice('bytes='.length).trim();
    if (spec.length === 0) {
      return { kind: 'unsatisfiable' };
    }
    // Single-range only; ignore multi-range headers and fall back to full 200 response
    if (spec.includes(',')) {
      return { kind: 'none' };
    }
    if (totalSize <= 0) {
      return { kind: 'unsatisfiable' };
    }
    const match = /^(\d*)-(\d*)$/.exec(spec);
    if (!match) {
      return { kind: 'unsatisfiable' };
    }
    const startRaw = match[1] ?? '';
    const endRaw = match[2] ?? '';
    if (startRaw === '' && endRaw === '') {
      return { kind: 'unsatisfiable' };
    }

    let start: number;
    let end: number;
    if (startRaw === '') {
      const suffixLen = Number(endRaw);
      if (!Number.isSafeInteger(suffixLen) || suffixLen <= 0) {
        return { kind: 'unsatisfiable' };
      }
      start = Math.max(0, totalSize - suffixLen);
      end = totalSize - 1;
    } else {
      start = Number(startRaw);
      if (!Number.isSafeInteger(start) || start < 0 || start >= totalSize) {
        return { kind: 'unsatisfiable' };
      }
      if (endRaw === '') {
        end = totalSize - 1;
      } else {
        const requestedEnd = Number(endRaw);
        if (!Number.isSafeInteger(requestedEnd) || requestedEnd < start) {
          return { kind: 'unsatisfiable' };
        }
        end = Math.min(requestedEnd, totalSize - 1);
      }
    }

    return { kind: 'range', start, end };
  }

  private streamFileWithRange(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
    filePath: string,
    totalSize: number,
    baseHeaders: Record<string, string | number>,
  ): void {
    const rangeResult = this.parseSingleByteRange(
      firstHeaderString(req.headers.range),
      totalSize,
    );
    if (rangeResult.kind === 'unsatisfiable') {
      res.writeHead(416, {
        'Content-Range': `bytes */${totalSize}`,
        'Accept-Ranges': 'bytes',
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      });
      res.end();
      return;
    }

    const isPartial = rangeResult.kind === 'range';
    const statusCode = isPartial ? 206 : 200;
    const headers: Record<string, string | number> = {
      ...baseHeaders,
      'Accept-Ranges': 'bytes',
      'Content-Length': isPartial ? rangeResult.end - rangeResult.start + 1 : totalSize,
      ...(isPartial
        ? { 'Content-Range': `bytes ${rangeResult.start}-${rangeResult.end}/${totalSize}` }
        : {}),
    };

    if (method === 'HEAD') {
      res.writeHead(statusCode, headers);
      res.end();
      return;
    }

    const stream = isPartial
      ? createReadStream(filePath, { start: rangeResult.start, end: rangeResult.end })
      : createReadStream(filePath);

    const cleanup = (): void => {
      if (!stream.destroyed) {
        stream.destroy();
      }
    };
    req.once('close', cleanup);
    res.once('close', cleanup);

    stream.once('open', () => {
      if (req.destroyed || res.destroyed || res.writableEnded) {
        cleanup();
        return;
      }
      res.writeHead(statusCode, headers);
      stream.pipe(res);
    });

    stream.once('error', (err: NodeJS.ErrnoException) => {
      if (!res.headersSent) {
        const isMissing = err.code === 'ENOENT';
        this.sendJson(res, isMissing ? 404 : 500, {
          ok: false,
          error: isMissing ? 'file_missing' : 'file_read_failed',
          message: isMissing ? '本地文件不存在或已被删除' : '读取本地文件失败',
        });
      } else if (!res.writableEnded) {
        res.destroy();
      }
    });
  }

  private handleSseSubscribe(
    req: IncomingMessage,
    res: ServerResponse,
    deviceId: string,
    channel: SseChannelKind,
  ): void {
    if (this.sseClients.size >= MAX_SSE_CLIENTS) {
      this.sendJson(res, 503, {
        ok: false,
        error: 'too_many_clients',
        message: `实时连接数已达上限 (${MAX_SSE_CLIENTS})`,
      });
      return;
    }

    req.socket.setTimeout(0);
    req.socket.setNoDelay(true);
    req.socket.setKeepAlive(true, SSE_KEEPALIVE_INITIAL_DELAY_MS);

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');

    const clientId = randomUUID();
    const entry: SseClientEntry = {
      id: clientId,
      deviceId,
      channel,
      res,
    };
    this.sseClients.set(clientId, entry);
    this.syncSseHeartbeatTimer();
    this.syncClipboardPollTimer();
    this.emitCompanionStatusChanged();

    const cleanup = (): void => {
      this.removeSseClient(clientId, false);
    };
    req.once('close', cleanup);
    res.once('close', cleanup);
    res.once('error', cleanup);
  }

  private removeSseClient(clientId: string, terminateSocket: boolean): void {
    const entry = this.sseClients.get(clientId);
    if (!entry) {
      return;
    }
    this.sseClients.delete(clientId);
    this.syncSseHeartbeatTimer();
    this.syncClipboardPollTimer();
    this.emitCompanionStatusChanged();
    if (terminateSocket) {
      try {
        if (!entry.res.writableEnded) {
          entry.res.end();
        }
        entry.res.destroy();
      } catch {
        // Ignore teardown errors
      }
    }
  }

  private disconnectSseClientsForDevice(deviceId: string): void {
    for (const entry of Array.from(this.sseClients.values())) {
      if (entry.deviceId === deviceId) {
        this.removeSseClient(entry.id, true);
      }
    }
  }

  private disconnectAllSseClients(): void {
    for (const clientId of Array.from(this.sseClients.keys())) {
      this.removeSseClient(clientId, true);
    }
  }

  private async readJsonBodyOrRespond(
    req: IncomingMessage,
    res: ServerResponse,
    allowEmpty: boolean,
    maxBytes: number = MAX_BODY_BYTES,
  ): Promise<unknown> {
    const contentType = normalizeHeaderMime(req.headers['content-type']);
    const contentLengthRaw = firstHeaderString(req.headers['content-length'])?.trim() ?? '';
    const parsedLen = contentLengthRaw.length > 0 ? Number(contentLengthRaw) : 0;
    const hasTransferEncoding = firstHeaderString(req.headers['transfer-encoding']) !== undefined;
    const hasBody = (Number.isFinite(parsedLen) && parsedLen > 0) || hasTransferEncoding;
    const requiresJsonContentType = !allowEmpty || hasBody || contentType.length > 0;
    if (requiresJsonContentType && contentType !== 'application/json') {
      req.resume();
      this.sendJson(res, 415, {
        ok: false,
        error: 'unsupported_media_type',
        message: '请求 Content-Type 必须为 application/json',
      });
      return undefined;
    }
    try {
      return await this.readJsonBody(req, allowEmpty, maxBytes);
    } catch (err: unknown) {
      if (err instanceof PayloadTooLargeError) {
        this.sendJson(res, 413, {
          ok: false,
          error: 'payload_too_large',
          message: err.message,
        });
        return undefined;
      }
      if (err instanceof InvalidJsonError) {
        this.sendJson(res, 400, {
          ok: false,
          error: 'invalid_json',
          message: err.message,
        });
        return undefined;
      }
      this.sendJson(res, 400, {
        ok: false,
        error: 'bad_request',
        message: '读取请求体失败',
      });
      return undefined;
    }
  }

  private formatBodyLimitMessage(maxBytes: number): string {
    if (maxBytes >= 1024 * 1024) {
      const mb = Math.round(maxBytes / (1024 * 1024));
      return `请求体超过 ${mb} MB 上限`;
    }
    const kb = Math.max(1, Math.round(maxBytes / 1024));
    return `请求体超过 ${kb} KB 上限`;
  }

  private readJsonBody(
    req: IncomingMessage,
    allowEmpty: boolean,
    maxBytes: number = MAX_BODY_BYTES,
  ): Promise<unknown> {
    const declaredLength = req.headers['content-length'];
    if (typeof declaredLength === 'string') {
      const lengthNum = Number(declaredLength);
      if (Number.isFinite(lengthNum) && lengthNum > maxBytes) {
        req.resume();
        return Promise.reject(new PayloadTooLargeError(this.formatBodyLimitMessage(maxBytes)));
      }
    }

    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let settled = false;

      const fail = (err: Error): void => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      req.on('data', (chunk: Buffer | string) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
        totalBytes += buf.length;
        if (totalBytes > maxBytes) {
          fail(new PayloadTooLargeError(this.formatBodyLimitMessage(maxBytes)));
          req.resume();
          return;
        }
        chunks.push(buf);
      });

      req.on('error', (err) => {
        fail(err);
      });

      req.on('end', () => {
        if (settled) return;
        settled = true;
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        if (raw.length === 0) {
          if (allowEmpty) {
            resolve({});
          } else {
            reject(new InvalidJsonError());
          }
          return;
        }
        try {
          resolve(JSON.parse(raw));
        } catch {
          reject(new InvalidJsonError());
        }
      });
    });
  }

  private readRawBodyWithLimit(
    req: IncomingMessage,
    maxBytes: number,
    tooLargeMessage: string,
  ): Promise<Buffer> {
    const declaredLength = req.headers['content-length'];
    if (typeof declaredLength === 'string') {
      const lengthNum = Number(declaredLength);
      if (Number.isFinite(lengthNum) && lengthNum > maxBytes) {
        req.resume();
        return Promise.reject(new PayloadTooLargeError(tooLargeMessage));
      }
    }

    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      let settled = false;

      const fail = (err: Error): void => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      req.on('data', (chunk: Buffer | string) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
        totalBytes += buf.length;
        if (totalBytes > maxBytes) {
          fail(new PayloadTooLargeError(tooLargeMessage));
          req.resume();
          return;
        }
        chunks.push(buf);
      });

      req.on('error', (err) => {
        fail(err);
      });

      req.on('end', () => {
        if (settled) return;
        settled = true;
        resolve(Buffer.concat(chunks));
      });
    });
  }

  private sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': payload.length,
    });
    res.end(payload);
  }
}
