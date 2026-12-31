import { execFile } from 'node:child_process';
import { createReadStream } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { hostname } from 'node:os';
import { promisify } from 'node:util';
import { z } from 'zod';
import {
  AgyEffortLevelSchema,
  MAX_KEEP_AWAKE_MINUTES,
  MacWindowLayoutSchema,
  SlackAgyModelInputSchema,
  SlackPickedMentionSchema,
  SlackReplyAssistActionSchema,
  SlackReplyAssistContextMessagesSchema,
  SlackReplyAssistDraftTextSchema,
  SlackReplyAssistToneSchema,
  SlackTodoStatusSchema,
  MobileDropTextActionSchema,
  type ActionResult,
  type AgyEffortLevel,
  type MobileBridgePushEvent,
  type MobileClipboardKind,
  type MobileDropFileAction,
  type MobileDropItem,
  type MobileDropTextAction,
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
  type SlackReplyAssistResult,
  type SlackSyncHours,
  type SlackTodoCounts,
  type VaultClaimUnlockHandoffResult,
  type VaultEnvelope,
  type VaultSyncResult,
} from '../../../shared/types';
import type { MacFsBrowserLike } from '../mac-fs-browser';
import type { LocalImBridgeLike } from '../mobile-companion-im-proxy';
import type { MacPowerControlLike } from '../mac-power-control';
import type { MacWindowControlLike } from '../mac-window-control';
import type { MobileDropStore } from '../mobile-drop-store';
import { firstHeaderString, normalizeHeaderMime } from '../service-utils';

const execFileAsync = promisify(execFile);

export const DEVICES_FILENAME = 'mobile-companion-devices.json';
export const PAIRING_TTL_MS = 5 * 60 * 1000;
export const MAX_PAIR_FAILURES = 5;
export const MAX_BODY_BYTES = 256 * 1024;
export const MAX_CLIPBOARD_TEXT_BYTES = 256 * 1024;
export const MAX_CLIPBOARD_RESTORE_TEXT_BYTES = 1024 * 1024;
export const MAX_CLIPBOARD_RESTORE_MS = 3_000;
export const MAX_CLIPBOARD_IMAGE_BYTES = 16 * 1024 * 1024;
export const DEFAULT_CLIPBOARD_POLL_MS = 1_000;
export const CLIPBOARD_POLL_IDLE_THRESHOLD_TICKS = 15;
export const CLIPBOARD_POLL_BACKOFF_MULTIPLIER = 3;
export const CLIPBOARD_POLL_MAX_BACKOFF_MS = 5_000;
export const DEFAULT_ACTIVE_APP_POLL_MS = 1_000;
export const ACTIVE_APP_POLL_IDLE_THRESHOLD_TICKS = 15;
export const ACTIVE_APP_POLL_BACKOFF_MULTIPLIER = 2;
export const ACTIVE_APP_POLL_MAX_BACKOFF_MS = 2_500;
export const ALLOWED_CLIPBOARD_IMAGE_MIMES = new Set(['image/png', 'image/jpeg', 'image/webp']);
export const MAX_SSE_CLIENTS = 16;
export const MAX_SSE_CLIENTS_PER_DEVICE_CHANNEL = 2;
export const MAX_SSE_WRITE_BUFFER_BYTES = 2 * 1024 * 1024;
export const SSE_KEEPALIVE_INITIAL_DELAY_MS = 15_000;
export const DEFAULT_SSE_HEARTBEAT_MS = 25_000;
export const DEFAULT_RETRY_INTERVAL_MS = 5_000;
export const DEFAULT_PAIR_RATE_LIMIT_WINDOW_MS = 60_000;
export const DEFAULT_PAIR_RATE_LIMIT_MAX = 20;
export const MAX_RATE_LIMIT_TRACKED_IPS = 256;
export const LAST_USED_PERSIST_THROTTLE_MS = 60_000;
export const TAILNET_BIND_ERROR_MESSAGE = '未检测到 Tailnet 100.x 网卡地址，请先连接 Tailscale';

const TSNET_LOOPBACK_IPV4_HOST_RE = /^127\.0\.0\.1:(\d{1,5})$/;
const TSNET_LOOPBACK_IPV6_HOST_RE = /^\[::1\]:(\d{1,5})$/;
const DECIMAL_OCTET_RE = /^(?:0|[1-9]\d{0,2})$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export const StoredMobileDeviceSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(80),
  tokenHash: z.string().regex(SHA256_HEX_RE),
  createdAt: z.number(),
  lastUsedAt: z.number().nullable(),
});

export const StoredDevicesFileSchema = z.object({
  version: z.literal(1),
  devices: z.array(StoredMobileDeviceSchema),
});

export type StoredMobileDeviceRecord = z.infer<typeof StoredMobileDeviceSchema>;

export const PairRequestBodySchema = z.object({
  code: z.string().regex(/^\d{6}$/, '配对码必须为 6 位数字'),
  deviceName: z.string().trim().min(1, '设备名称不能为空').max(80, '设备名称过长'),
});

export const TodoStatusBodySchema = z.object({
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

export const BatchStatusBodySchema = z.object({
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

export const SaveDraftBodySchema = z.object({
  draftText: z.string().max(4000),
  pickedMentions: z
    .array(SlackPickedMentionSchema)
    .max(64)
    .nullish()
    .transform((v) => v ?? []),
});

export const SyncBodySchema = z.object({
  hours: z
    .number()
    .positive()
    .max(168)
    .nullish()
    .transform((v) => v ?? undefined),
});

export const ReplyBodySchema = z.object({
  text: z.string().trim().min(1, '回复内容不能为空').max(4000, '回复内容过长'),
  sendToMainChannel: z.boolean().default(false),
  confirmed: z.literal(true),
});

export const ReactBodySchema = z.object({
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

export const AssistBodySchema = z.object({
  todoId: z.number().int().positive(),
  action: SlackReplyAssistActionSchema,
  draftText: SlackReplyAssistDraftTextSchema.nullish().transform((v) => v ?? ''),
  contextMessages: SlackReplyAssistContextMessagesSchema.nullish().transform((v) => v ?? []),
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

export const BridgeClipboardTextBodySchema = z.object({
  text: z.string(),
  restorePreviousAfterMs: z
    .number()
    .int()
    .min(0)
    .max(MAX_CLIPBOARD_RESTORE_MS)
    .nullish()
    .transform((v) => v ?? undefined),
});

export const BridgeKeepAwakeBodySchema = z.object({
  enabled: z.boolean(),
  durationMinutes: z
    .number()
    .int()
    .min(1)
    .max(MAX_KEEP_AWAKE_MINUTES)
    .nullish()
    .transform((v) => v ?? undefined),
});

export const BridgeWindowFocusBodySchema = z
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
    targetDisplayIndex: z
      .number()
      .int()
      .min(0)
      .max(15)
      .nullish()
      .transform((v) => v ?? undefined),
  })
  .refine(
    (v) => v.bundleId !== undefined || v.pid !== undefined || v.appName !== undefined,
    '必须提供 bundleId、pid 或 appName 之一',
  );

export const BridgeCreateTextDropBodySchema = z.object({
  kind: z.enum(['text', 'url']).default('text'),
  text: z.string().trim().min(1, '发送内容不能为空'),
  action: MobileDropTextActionSchema.nullish().transform((v) => v ?? 'inbox'),
});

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
  const host = stripIpv4MappedPrefix(parsed.hostname.replace(/^\[|\]$/g, ''));
  const expectedHost = options.bindHost
    ? stripIpv4MappedPrefix(options.bindHost).toLowerCase()
    : null;
  if (!expectedHost) {
    return false;
  }
  const hostMatches =
    host === expectedHost ||
    (options.allowLoopbackForTest &&
      isLoopbackIp(expectedHost) &&
      (host === 'localhost' || isLoopbackIp(host)));
  if (!hostMatches) {
    return false;
  }
  const actualPort = parsed.port.length > 0 ? Number(parsed.port) : 80;
  return actualPort === options.boundPort;
}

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

export function stripIpv4MappedPrefix(rawIp: string): string {
  if (rawIp.length > 7 && rawIp.slice(0, 7).toLowerCase() === '::ffff:') {
    return rawIp.slice(7);
  }
  return rawIp;
}

export function normalizeClientIpKey(rawIp: string): string {
  return stripIpv4MappedPrefix(rawIp).toLowerCase();
}

export function parsePositiveTodoId(raw: string): number | null {
  if (!/^[1-9]\d{0,12}$/.test(raw)) {
    return null;
  }
  const id = Number(raw);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export function parseBooleanQueryFlag(value: string | null): boolean {
  return value === '1' || value === 'true';
}

export function decodeRouteSegment(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw).trim();
    return decoded.length > 0 ? decoded : null;
  } catch {
    return null;
  }
}

export function parseNonNegativeIntQuery(raw: string | null): number | null | 'invalid' {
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

export function defaultMacName(): string {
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

export function resolveCachedMacComputerName(): Promise<string> {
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

export function createDefaultMobileSlackPreferences(): MobileCompanionSlackPreferences {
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

export function classifyFilePreviewErrorStatus(message: string): number {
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
  listTodos(rawFilter: unknown): SlackListResult | Promise<SlackListResult>;
  getTodoById?(rawTodoId: unknown): SlackActionResult | Promise<SlackActionResult>;
  getTodoContext(rawTodoId: unknown): Promise<SlackContextResult>;
  fetchFilePreviewBytes(rawInput: unknown): Promise<SlackFilePreviewBytesResult>;
  updateTodoStatus(rawInput: unknown): SlackActionResult | Promise<SlackActionResult>;
  batchUpdateStatus(rawInput: unknown): SlackActionResult | Promise<SlackActionResult>;
  listDrafts(): SlackDraftsResult | Promise<SlackDraftsResult>;
  saveDraft(rawInput: unknown): ActionResult | Promise<ActionResult>;
  deleteDraft(rawTodoId: unknown): ActionResult | Promise<ActionResult>;
  syncTodos(rawHours?: unknown): Promise<SlackActionResult>;
  replyTodo(rawInput: unknown): Promise<SlackActionResult>;
  reactTodo(rawInput: unknown): Promise<SlackActionResult>;
  getFrequentReactions(rawInput?: unknown): Promise<SlackFrequentReactionsResult>;
  listMentionTargets(rawInput?: unknown): Promise<SlackMentionTargetsResult>;
  assistReply(
    rawInput: unknown,
    options?: { readonly signal?: AbortSignal },
  ): Promise<SlackReplyAssistResult>;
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

export function createNoopClipboardAdapter(): BridgeClipboardAdapter {
  return {
    readText: () => '',
    writeText: () => undefined,
    readImage: () => null,
    writeImage: () => ({ ok: false, message: '剪贴板适配器未就绪' }),
  };
}

export function clampUtf8Text(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return text;
  }
  const buf = Buffer.from(text, 'utf8').subarray(0, maxBytes);
  return buf.toString('utf8');
}

export function formatClipboardImageFileName(nowMs: number): string {
  const d = new Date(nowMs);
  const pad = (n: number): string => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  return `clipboard-${stamp}.png`;
}

export interface ClipboardSnapshot {
  readonly kind: MobileClipboardKind;
  readonly fingerprint: string;
  readonly text?: string;
  readonly textLength?: number;
  readonly imageBytes?: number;
  readonly pngBytes?: Buffer;
}

export type PreviousClipboardPayload =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'image'; readonly pngBytes: Buffer }
  | { readonly kind: 'empty' };

export interface PendingClipboardRestore {
  readonly timer: ReturnType<typeof setTimeout>;
  readonly expectedRev: number;
  readonly expectedFingerprint: string;
  readonly previous: PreviousClipboardPayload;
}

export type { LocalImBridgeLike, MacFsBrowserLike };

export interface PasswordVaultCompanionLike {
  getEnvelope(): VaultEnvelope | null;
  syncEnvelope(
    incoming: VaultEnvelope | null,
    options?: { readonly replace?: boolean },
  ): Promise<VaultSyncResult>;
  claimUnlockHandoff?(sessionId: string): VaultClaimUnlockHandoffResult;
  isClipboardTextConcealed?(text: string): boolean;
}

export interface MobileCompanionServerOptions {
  readonly userDataPath: string;
  readonly mobileUpdatesDir?: string;
  readonly dropStore?: MobileDropStore;
  readonly macWindowControl?: MacWindowControlLike;
  readonly macPowerControl?: MacPowerControlLike;
  readonly macFsBrowser?: MacFsBrowserLike;
  readonly localImBridge?: LocalImBridgeLike;
  readonly passwordVault?: PasswordVaultCompanionLike;
  readonly clipboardAdapter?: BridgeClipboardAdapter;
  readonly openExternalUrl?: (url: string) => Promise<void>;
  readonly onBridgeEvent?: (event: MobileBridgePushEvent) => void;
  readonly onMobileDropReceived?: (
    item: MobileDropItem,
    action: MobileDropTextAction | MobileDropFileAction,
  ) => void;
  readonly clipboardPollIntervalMs?: number;
  readonly activeAppPollIntervalMs?: number;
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

export interface ActivePairingState {
  readonly session: MobilePairingSession;
  failedAttempts: number;
}

export type SseChannelKind = 'slack' | 'bridge';

export interface SseClientEntry {
  readonly id: string;
  readonly deviceId: string;
  readonly channel: SseChannelKind;
  readonly res: ServerResponse;
  readonly connectedAt: number;
  consecutiveDrainTicks: number;
}

export class PayloadTooLargeError extends Error {
  constructor(message = '请求体超过 256 KB 上限') {
    super(message);
    this.name = 'PayloadTooLargeError';
  }
}

export class InvalidJsonError extends Error {
  constructor() {
    super('请求体 JSON 格式无效');
    this.name = 'InvalidJsonError';
  }
}

export function createRequestAbortSignal(res: ServerResponse): {
  readonly signal: AbortSignal;
  readonly cleanup: () => void;
} {
  const controller = new AbortController();
  const onClose = (): void => {
    if (!res.writableFinished) {
      controller.abort();
    }
  };
  res.once('close', onClose);
  return {
    signal: controller.signal,
    cleanup: () => {
      res.off('close', onClose);
    },
  };
}

export function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  if (res.writableEnded || res.destroyed || res.headersSent) {
    return;
  }
  const payload = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': payload.length,
    ...(statusCode === 413 ? { Connection: 'close' } : {}),
  });
  res.end(payload);
}

function formatBodyLimitMessage(maxBytes: number): string {
  if (maxBytes >= 1024 * 1024) {
    const mb = Math.round(maxBytes / (1024 * 1024));
    return `请求体超过 ${mb} MB 上限`;
  }
  const kb = Math.max(1, Math.round(maxBytes / 1024));
  return `请求体超过 ${kb} KB 上限`;
}

export function readJsonBody(
  req: IncomingMessage,
  allowEmpty: boolean,
  maxBytes: number = MAX_BODY_BYTES,
): Promise<unknown> {
  const declaredLength = req.headers['content-length'];
  if (typeof declaredLength === 'string') {
    const lengthNum = Number(declaredLength);
    if (Number.isFinite(lengthNum) && lengthNum > maxBytes) {
      req.resume();
      return Promise.reject(new PayloadTooLargeError(formatBodyLimitMessage(maxBytes)));
    }
  }

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    const bodyTimeoutMs = 30_000;
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;

    const clearTimer = (): void => {
      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }
    };

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      clearTimer();
      reject(err);
    };

    timeoutHandle = setTimeout(() => {
      timeoutHandle = null;
      fail(new Error('读取 JSON 请求体超时'));
      req.resume();
    }, bodyTimeoutMs);
    timeoutHandle.unref();

    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        fail(new PayloadTooLargeError(formatBodyLimitMessage(maxBytes)));
        req.resume();
        return;
      }
      chunks.push(buf);
    });

    req.on('error', (err) => {
      fail(err);
    });

    req.on('close', () => {
      if (!settled && !req.complete) {
        fail(new Error('请求连接已提前中断'));
      }
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      clearTimer();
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

export async function readJsonBodyOrRespond(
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
    sendJson(res, 415, {
      ok: false,
      error: 'unsupported_media_type',
      message: '请求 Content-Type 必须为 application/json',
    });
    return undefined;
  }
  try {
    return await readJsonBody(req, allowEmpty, maxBytes);
  } catch (err: unknown) {
    if (err instanceof PayloadTooLargeError) {
      sendJson(res, 413, {
        ok: false,
        error: 'payload_too_large',
        message: err.message,
      });
      return undefined;
    }
    if (err instanceof InvalidJsonError) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_json',
        message: err.message,
      });
      return undefined;
    }
    sendJson(res, 400, {
      ok: false,
      error: 'bad_request',
      message: '读取请求体失败',
    });
    return undefined;
  }
}

export function readRawBodyWithLimit(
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
    const idleTimeoutMs = 60_000;
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;

    const clearTimer = (): void => {
      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }
    };

    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      clearTimer();
      reject(err);
    };

    const bumpIdleTimer = (): void => {
      clearTimer();
      timeoutHandle = setTimeout(() => {
        timeoutHandle = null;
        fail(new Error('读取请求体超时'));
        req.resume();
      }, idleTimeoutMs);
      timeoutHandle.unref();
    };
    bumpIdleTimer();

    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      bumpIdleTimer();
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

    req.on('close', () => {
      if (!settled && !req.complete) {
        fail(new Error('请求连接已提前中断'));
      }
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      clearTimer();
      resolve(Buffer.concat(chunks));
    });
  });
}

function parseSingleByteRange(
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

export function streamFileWithRange(
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  filePath: string,
  totalSize: number,
  baseHeaders: Record<string, string | number>,
): void {
  const rangeResult = parseSingleByteRange(firstHeaderString(req.headers.range), totalSize);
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
      sendJson(res, isMissing ? 404 : 500, {
        ok: false,
        error: isMissing ? 'file_missing' : 'file_read_failed',
        message: isMissing ? '本地文件不存在或已被删除' : '读取本地文件失败',
      });
    } else if (!res.writableEnded) {
      res.destroy();
    }
  });
}
