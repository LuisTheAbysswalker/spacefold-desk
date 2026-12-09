import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { access, open, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, resolve } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { promisify } from 'node:util';
import { z } from 'zod';
import {
  MAX_AGY_PROMPT_IMAGES,
  MAX_AGY_PROMPT_IMAGE_BYTES,
  type AgyChatMessage,
  type AgyCreateSessionInput,
  type AgyDirectoryEntry,
  type AgyDirectoryListing,
  type AgyFilePreview,
  type AgyModeOption,
  type AgyModelOption,
  type AgyPendingPermission,
  type AgyPermissionDecision,
  type AgyPermissionOption,
  type AgyPromptImageInput,
  type AgyPromptInput,
  type AgyPushEvent,
  type AgySessionConfigInput,
  type AgySessionDetail,
  type AgySessionStatus,
  type AgySessionSummary,
  type AgyStatus,
  type AgyToolCallItem,
  type AgyToolCallStatus,
  type AgyUsage,
  type AgyWorkspaceOption,
} from '../../shared/types';
import { resolveAgyBinaryPath } from './agy-assist';
import {
  AI_CLI_AUTH_ENV_KEYS,
  GH_CLI_AUTH_ENV_KEYS,
  buildEnrichedEnv,
} from './env-utils';
import {
  isBrainArtifactPath,
  isPathInsideRoot,
  isSensitiveLocalPath,
} from './safe-file-preview';

const execFileAsync = promisify(execFile);

const DEFAULT_RPC_TIMEOUT_MS = 30_000;
const PROMPT_RPC_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes safety ceiling
const VERSION_CACHE_TTL_MS = 60_000;
const WORKSPACE_CACHE_TTL_MS = 20_000;
const CLOSED_SESSION_TOMBSTONE_TTL_MS = 60_000;
const MAX_PENDING_LINE_CHARS = 4 * 1024 * 1024;
const MAX_MESSAGE_TEXT_CHARS = 256_000;
const MAX_MESSAGE_THINKING_CHARS = 128_000;
const MAX_TOOL_CALLS_PER_MESSAGE = 100;
const MAX_CACHED_SESSIONS = 64;
const MAX_STDERR_CHARS = 8_192;
const MAX_TOOL_PREVIEW_CHARS = 1_500;
const MAX_COMMAND_PREVIEW_CHARS = 800;
const MAX_SESSION_MESSAGES = 400;
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

const DEFAULT_AVAILABLE_MODES: readonly AgyModeOption[] = [
  {
    id: 'default',
    name: 'Default',
    description: 'Ask before edits and commands, per your permission settings.',
  },
  {
    id: 'accept-edits',
    name: 'Accept edits',
    description: 'Approve file edits in the workspace without asking.',
  },
  {
    id: 'auto',
    name: 'Auto',
    description: 'Approve edits and safe commands; ask before irreversible actions.',
  },
  {
    id: 'plan',
    name: 'Plan',
    description: 'Plan carefully before executing a task.',
  },
];

const DEFAULT_AVAILABLE_MODELS: readonly AgyModelOption[] = [
  { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
  { modelId: 'gemini-4-neon-xhigh', name: 'Gemini 4 Neon (XHigh)' },
  { modelId: 'gemini-4-neon-medium', name: 'Gemini 4 Neon (Medium)' },
  { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
  { modelId: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' },
  { modelId: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' },
  { modelId: 'gemini-4-carbon-low', name: 'Gemini 4 Carbon (Low)' },
  { modelId: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen (High)' },
  { modelId: 'gemini-4-hydrogen-xhigh', name: 'Gemini 4 Hydrogen (XHigh)' },
  { modelId: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Hydrogen (Medium)' },
  { modelId: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen (Low)' },
  { modelId: 'claude-sonnet-5-5-high', name: 'Claude Sonnet 5.5 (High)' },
  { modelId: 'claude-sonnet-5-5-medium', name: 'Claude Sonnet 5.5 (Medium)' },
  { modelId: 'claude-sonnet-5-5-low', name: 'Claude Sonnet 5.5 (Low)' },
  { modelId: 'claude-opus-5-5-high', name: 'Claude Opus 5.5 (High)' },
  { modelId: 'claude-opus-5-5-medium', name: 'Claude Opus 5.5 (Medium)' },
  { modelId: 'claude-opus-5-5-low', name: 'Claude Opus 5.5 (Low)' },
];

const MAX_DISCOVERED_WORKSPACES = 32;
const MAX_BROWSED_DIRECTORY_ENTRIES = 200;
const WORKSPACE_SCAN_ROOT_NAMES = ['Github', 'Work', 'Projects'] as const;
const QUICK_ROOT_SUBDIRS = ['Github', 'Work', 'Projects', 'Desktop', 'Documents'] as const;
const HOME_SKIP_DIRS = new Set(['Library', 'Applications']);
const HOME_NO_GIT_PROBE_DIRS = new Set([
  'Desktop',
  'Documents',
  'Downloads',
  'Pictures',
  'Movies',
  'Music',
  'Library',
  'Applications',
  'Public',
]);

function isNoisyAutoWorkspace(dirPath: string): boolean {
  const normalized = resolve(dirPath);
  if (normalized === '/' || normalized === '/tmp' || normalized === '/private/tmp') {
    return true;
  }
  const base = basename(normalized).toLowerCase();
  return (
    base === 'tmp' ||
    base === 'temp' ||
    base.startsWith('tmp.') ||
    base.startsWith('tmp-') ||
    base.startsWith('agy-')
  );
}

function inferPreviewLanguage(fileName: string): string {
  const ext = extname(fileName).toLowerCase();
  switch (ext) {
    case '.md':
    case '.markdown':
    case '.mdx':
      return 'markdown';
    case '.ts':
    case '.tsx':
    case '.mts':
    case '.cts':
      return 'typescript';
    case '.js':
    case '.jsx':
    case '.mjs':
    case '.cjs':
      return 'javascript';
    case '.dart':
      return 'dart';
    case '.kt':
    case '.kts':
      return 'kotlin';
    case '.java':
      return 'java';
    case '.py':
      return 'python';
    case '.json':
    case '.jsonc':
      return 'json';
    case '.yml':
    case '.yaml':
      return 'yaml';
    case '.css':
    case '.scss':
      return 'css';
    case '.html':
    case '.htm':
    case '.xml':
      return 'html';
    case '.sh':
    case '.bash':
    case '.zsh':
      return 'bash';
    case '.sql':
      return 'sql';
    case '.rs':
      return 'rust';
    case '.go':
      return 'go';
    default:
      return 'text';
  }
}

export type AcpRpcId = string | number;

export interface AcpChildProcessLike {
  readonly stdin: Writable | null;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: 'error', listener: (err: Error) => void): this;
}

export const DEFAULT_AGY_MOBILE_APP_DATA_DIR = 'antigravity-mobile';
const SAFE_APP_DATA_DIR_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export interface AgyAcpBridgeServiceOptions {
  readonly homeDir?: string;
  readonly userDataDir?: string;
  readonly appDataDir?: string | null;
  readonly fileExists?: (filePath: string) => boolean;
  readonly spawnProcess?: (
    binPath: string,
    args: readonly string[],
    options: { cwd: string; env: NodeJS.ProcessEnv },
  ) => AcpChildProcessLike;
  readonly probeVersion?: (binPath: string, env: NodeJS.ProcessEnv) => Promise<string | null>;
  readonly listDesktopWorkspaces?: () => Promise<AgyWorkspaceOption[]>;
  readonly onEvent?: (event: AgyPushEvent) => void;
  readonly now?: () => number;
  readonly rpcTimeoutMs?: number;
  readonly promptTimeoutMs?: number;
}

export type AgyBridgeResult<T> =
  | ({ readonly ok: true } & T)
  | {
      readonly ok: false;
      readonly status: number;
      readonly error: string;
      readonly message: string;
    };

export interface AgyPromptAcceptedData {
  readonly sessionId: string;
  readonly turnId: string;
  readonly messageId: string;
  readonly status: 'running';
}

export interface AgyConfigUpdatedData {
  readonly sessionId: string;
  readonly modelId: string | null;
  readonly modeId: string | null;
  readonly alwaysAllowInSession: boolean;
}

export interface AgyPermissionRespondedData {
  readonly sessionId: string;
  readonly permissionId: string;
  readonly decision: AgyPermissionDecision;
  readonly modeId: string | null;
  readonly alwaysAllowInSession: boolean;
}

const JsonRpcIncomingSchema = z.object({
  jsonrpc: z.string().optional(),
  id: z.union([z.string(), z.number()]).nullable().optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
  error: z
    .object({
      code: z.number().optional(),
      message: z.string().optional(),
      data: z.unknown().optional(),
    })
    .optional(),
});

const AcpInitializeResultSchema = z.object({
  protocolVersion: z.number().optional(),
  agentInfo: z
    .object({
      name: z.string().optional(),
      version: z.string().optional(),
    })
    .optional(),
});

const AcpSessionListItemSchema = z.object({
  sessionId: z.string().min(1),
  cwd: z.string().default(''),
  title: z.string().default(''),
  updatedAt: z.union([z.string(), z.number()]).optional(),
});

const AcpSessionListResultSchema = z.object({
  sessions: z.array(AcpSessionListItemSchema).default([]),
});

const AcpModelInfoSchema = z.object({
  modelId: z.string().min(1),
  name: z.string().default(''),
});

const AcpModeInfoSchema = z.object({
  id: z.string().min(1),
  name: z.string().default(''),
  description: z.string().default(''),
});

const AcpSessionEnvelopeSchema = z.object({
  sessionId: z.string().min(1).optional(),
  models: z
    .object({
      currentModelId: z.string().optional(),
      availableModels: z.array(AcpModelInfoSchema).optional(),
    })
    .optional(),
  modes: z
    .object({
      currentModeId: z.string().optional(),
      availableModes: z.array(AcpModeInfoSchema).optional(),
    })
    .optional(),
});

const AcpPermissionOptionWireSchema = z.object({
  optionId: z.string().min(1),
  name: z.string().default(''),
  kind: z.string().default(''),
});

const AcpRequestPermissionParamsSchema = z.object({
  sessionId: z.string().min(1),
  toolCall: z
    .object({
      toolCallId: z.string().optional(),
      name: z.string().optional(),
      args: z.unknown().optional(),
      status: z.string().optional(),
      kind: z.string().optional(),
      title: z.string().optional(),
      rawInput: z.unknown().optional(),
    })
    .optional(),
  options: z.array(AcpPermissionOptionWireSchema).default([]),
});

const AcpSessionUpdateParamsSchema = z.object({
  sessionId: z.string().min(1),
  update: z.record(z.string(), z.unknown()),
});

const AcpPromptResultSchema = z.object({
  stopReason: z.string().optional(),
  usage: z.record(z.string(), z.unknown()).optional(),
});

interface PendingRpcCall {
  readonly resolve: (value: unknown) => void;
  readonly reject: (err: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

interface PendingPermissionEntry {
  readonly permissionId: string;
  readonly sessionId: string;
  readonly rpcId: AcpRpcId;
  readonly options: readonly AgyPermissionOption[];
  readonly item: AgyPendingPermission;
}

interface InternalSessionState {
  readonly sessionId: string;
  title: string;
  cwd: string;
  updatedAt: number;
  status: AgySessionStatus;
  modelId: string | null;
  modeId: string | null;
  availableModels: AgyModelOption[];
  availableModes: AgyModeOption[];
  alwaysAllowInSession: boolean;
  usage: AgyUsage | null;
  messages: AgyChatMessage[];
  lastError: string | null;
  loadedInCurrentProcess: boolean;
  replayingLoad: boolean;
  activeTurnId: string | null;
  activeAssistantMessageId: string | null;
}

function buildAcpEnv(homeDir: string): NodeJS.ProcessEnv {
  return buildEnrichedEnv(homeDir, {
    stripSecrets: true,
    preserveKeys: [...AI_CLI_AUTH_ENV_KEYS, ...GH_CLI_AUTH_ENV_KEYS],
    extra: { GIT_TERMINAL_PROMPT: '0' },
  });
}

function defaultSpawnProcess(
  binPath: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv },
): AcpChildProcessLike {
  return spawn(binPath, [...args], {
    cwd: options.cwd,
    env: options.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

async function defaultProbeVersion(
  binPath: string,
  env: NodeJS.ProcessEnv,
): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(binPath, ['--version'], {
      env,
      timeout: 3_000,
    });
    const firstLine = stdout.trim().split(/\r?\n/)[0]?.trim() ?? '';
    return firstLine.length > 0 ? firstLine : null;
  } catch {
    return null;
  }
}

function parseTimestampMs(raw: string | number | undefined, fallback: number): number {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e12 ? Math.trunc(raw) : Math.trunc(raw * 1000);
  }
  if (typeof raw === 'string' && raw.trim().length > 0) {
    const parsed = Date.parse(raw.trim());
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return fallback;
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 1)}…`;
}

function deriveWorkspaceName(cwd: string): string {
  if (!cwd) return '';
  const name = basename(cwd);
  return name.length > 0 ? name : cwd;
}

function extractTextFromContent(raw: unknown): string {
  if (typeof raw === 'string') {
    return raw;
  }
  if (Array.isArray(raw)) {
    return raw.map((item) => extractTextFromContent(item)).join('');
  }
  if (typeof raw === 'object' && raw !== null) {
    const obj = Object.fromEntries(Object.entries(raw));
    if (typeof obj.text === 'string') {
      return obj.text;
    }
    if (typeof obj.content === 'string') {
      return obj.content;
    }
    if (typeof obj.content === 'object' && obj.content !== null) {
      return extractTextFromContent(obj.content);
    }
  }
  return '';
}

function formatPreviewValue(raw: unknown, maxChars: number): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw === 'string') {
    return truncateText(raw.trim(), maxChars);
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const entries = Object.entries(raw);
    const priorityKeys = [
      'command',
      'CommandLine',
      'cmd',
      'path',
      'file_path',
      'Path',
      'AbsolutePath',
      'TargetFile',
      'url',
      'Url',
      'query',
      'Query',
      'text',
    ];
    for (const key of priorityKeys) {
      const found = entries.find(([k]) => k === key);
      if (found && typeof found[1] === 'string' && found[1].trim().length > 0) {
        return truncateText(found[1].trim(), maxChars);
      }
    }
  }
  try {
    return truncateText(JSON.stringify(raw), maxChars);
  } catch {
    return '';
  }
}

function normalizeToolStatus(raw: unknown, fallback: AgyToolCallStatus = 'in_progress'): AgyToolCallStatus {
  if (typeof raw !== 'string') return fallback;
  const lowered = raw.trim().toLowerCase();
  if (lowered === 'pending' || lowered === 'queued') return 'pending';
  if (lowered === 'in_progress' || lowered === 'running' || lowered === 'started') {
    return 'in_progress';
  }
  if (lowered === 'completed' || lowered === 'done' || lowered === 'succeeded' || lowered === 'success') {
    return 'completed';
  }
  if (lowered === 'failed' || lowered === 'error' || lowered === 'rejected' || lowered === 'cancelled') {
    return 'failed';
  }
  return fallback;
}

function readOptionalNonNegInt(obj: Record<string, unknown>, keys: readonly string[]): number | null {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      return Math.trunc(value);
    }
  }
  return null;
}

function readOptionalNonNegFloat(obj: Record<string, unknown>, keys: readonly string[]): number | null {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
      return value;
    }
  }
  return null;
}

function parseUsageRecord(raw: Record<string, unknown>, previous: AgyUsage | null): AgyUsage | null {
  const usedTokens = readOptionalNonNegInt(raw, ['used', 'usedTokens', 'totalTokens', 'total_tokens']);
  const maxTokens = readOptionalNonNegInt(raw, ['size', 'maxTokens', 'max_tokens', 'contextWindow']);
  const inputTokens = readOptionalNonNegInt(raw, ['inputTokens', 'input_tokens']);
  const outputTokens = readOptionalNonNegInt(raw, ['outputTokens', 'output_tokens']);
  const cachedReadTokens = readOptionalNonNegInt(raw, [
    'cachedReadTokens',
    'cached_read_tokens',
    'cacheReadTokens',
    'cache_read_tokens',
  ]);

  let costUsd = readOptionalNonNegFloat(raw, ['costUsd', 'cost_usd']);
  if (costUsd === null && typeof raw.cost === 'object' && raw.cost !== null) {
    const costObj = Object.fromEntries(Object.entries(raw.cost));
    costUsd = readOptionalNonNegFloat(costObj, ['amount', 'usd']);
  }

  if (
    usedTokens === null &&
    maxTokens === null &&
    inputTokens === null &&
    outputTokens === null &&
    cachedReadTokens === null &&
    costUsd === null
  ) {
    return previous;
  }

  return {
    usedTokens: usedTokens ?? previous?.usedTokens ?? null,
    maxTokens: maxTokens ?? previous?.maxTokens ?? null,
    inputTokens: inputTokens ?? previous?.inputTokens ?? null,
    outputTokens: outputTokens ?? previous?.outputTokens ?? null,
    cachedReadTokens: cachedReadTokens ?? previous?.cachedReadTokens ?? null,
    costUsd: costUsd ?? previous?.costUsd ?? null,
  };
}

function choosePermissionOptionId(
  options: readonly AgyPermissionOption[],
  kind: 'allow' | 'deny',
): string | null {
  if (options.length === 0) return null;
  if (kind === 'allow') {
    const exactOnce = options.find((opt) => opt.kind.toLowerCase() === 'allow_once');
    if (exactOnce) return exactOnce.optionId;
    const anyAllow = options.find((opt) => opt.kind.toLowerCase().startsWith('allow'));
    if (anyAllow) return anyAllow.optionId;
    return null;
  }
  const exactReject = options.find((opt) => opt.kind.toLowerCase() === 'reject_once');
  if (exactReject) return exactReject.optionId;
  const anyReject = options.find((opt) => {
    const k = opt.kind.toLowerCase();
    return k.startsWith('reject') || k.includes('deny') || k.includes('cancel');
  });
  if (anyReject) return anyReject.optionId;
  return null;
}

function validateAndNormalizePromptImages(
  images: readonly AgyPromptImageInput[],
):
  | { readonly ok: true; readonly normalized: Array<{ data: string; mimeType: string }> }
  | { readonly ok: false; readonly status: number; readonly error: string; readonly message: string } {
  if (images.length > MAX_AGY_PROMPT_IMAGES) {
    return {
      ok: false,
      status: 400,
      error: 'too_many_images',
      message: `单次最多上传 ${MAX_AGY_PROMPT_IMAGES} 张图片`,
    };
  }

  const normalized: Array<{ data: string; mimeType: string }> = [];
  for (const img of images) {
    const compact = img.dataBase64.replace(/\s+/g, '');
    if (compact.length === 0 || compact.length % 4 !== 0 || !BASE64_RE.test(compact)) {
      return {
        ok: false,
        status: 400,
        error: 'invalid_image',
        message: '图片 Base64 数据格式无效',
      };
    }
    const decoded = Buffer.from(compact, 'base64');
    if (decoded.byteLength === 0) {
      return {
        ok: false,
        status: 400,
        error: 'invalid_image',
        message: '图片数据不能为空',
      };
    }
    if (decoded.byteLength > MAX_AGY_PROMPT_IMAGE_BYTES) {
      return {
        ok: false,
        status: 413,
        error: 'image_too_large',
        message: '单张图片大小不能超过 10 MB',
      };
    }
    normalized.push({
      data: compact,
      mimeType: img.mimeType,
    });
  }

  return { ok: true, normalized };
}

/**
 * Manages the official `agy acp --stdio` child process lazily with auto-restart,
 * JSON-RPC 2.0 session lifecycle, verbatim `id` preservation on permission prompts,
 * single-session concurrency guards, and real-time SSE event emission.
 */
export class AgyAcpBridgeService {
  private readonly homeDir: string;
  private readonly userDataDir?: string;
  private readonly appDataDir: string | null;
  private readonly fileExists: (filePath: string) => boolean;
  private readonly hasCustomFileExists: boolean;
  private readonly spawnProcess: (
    binPath: string,
    args: readonly string[],
    options: { cwd: string; env: NodeJS.ProcessEnv },
  ) => AcpChildProcessLike;
  private readonly probeVersionFn: (
    binPath: string,
    env: NodeJS.ProcessEnv,
  ) => Promise<string | null>;
  private readonly listDesktopWorkspaces?: () => Promise<AgyWorkspaceOption[]>;
  private readonly onEvent?: (event: AgyPushEvent) => void;
  private readonly now: () => number;
  private readonly rpcTimeoutMs: number;
  private readonly promptTimeoutMs: number;

  private disposed = false;
  private child: AcpChildProcessLike | null = null;
  private initialized = false;
  private startPromise: Promise<void> | null = null;
  private acpVersion: string | null = null;
  private cachedVersionProbe: { checkedAt: number; available: boolean; version: string | null } | null =
    null;
  private cachedWorkspaces: { checkedAt: number; items: AgyWorkspaceOption[] } | null = null;
  private stderrTail = '';
  private nextRpcId = 1;
  private cachedModels: AgyModelOption[] = [...DEFAULT_AVAILABLE_MODELS];
  private cachedModes: AgyModeOption[] = [...DEFAULT_AVAILABLE_MODES];

  private readonly pendingRpc = new Map<number, PendingRpcCall>();
  private readonly sessions = new Map<string, InternalSessionState>();
  private readonly pendingPermissions = new Map<string, PendingPermissionEntry>();
  private readonly closedSessionTombstones = new Map<string, number>();
  private readonly loadingSessions = new Map<string, Promise<void>>();
  private readonly sessionPromptStarting = new Set<string>();

  constructor(options: AgyAcpBridgeServiceOptions = {}) {
    this.homeDir = options.homeDir ?? homedir();
    this.userDataDir = options.userDataDir;
    if (options.appDataDir === null || options.appDataDir === '') {
      this.appDataDir = null;
    } else {
      const candidate = (options.appDataDir ?? DEFAULT_AGY_MOBILE_APP_DATA_DIR).trim();
      this.appDataDir = SAFE_APP_DATA_DIR_RE.test(candidate)
        ? candidate
        : DEFAULT_AGY_MOBILE_APP_DATA_DIR;
    }
    this.hasCustomFileExists = options.fileExists !== undefined;
    this.fileExists = options.fileExists ?? existsSync;
    this.spawnProcess = options.spawnProcess ?? defaultSpawnProcess;
    this.probeVersionFn = options.probeVersion ?? defaultProbeVersion;
    this.listDesktopWorkspaces = options.listDesktopWorkspaces;
    this.onEvent = options.onEvent;
    this.now = options.now ?? (() => Date.now());
    this.rpcTimeoutMs = options.rpcTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
    this.promptTimeoutMs = options.promptTimeoutMs ?? PROMPT_RPC_TIMEOUT_MS;
  }

  private emit(event: AgyPushEvent): void {
    try {
      this.onEvent?.(event);
    } catch {
      // Never allow listener errors to disrupt ACP state transitions
    }
  }

  private countActiveSessions(): number {
    let count = 0;
    for (const session of this.sessions.values()) {
      if (session.status === 'running' || session.status === 'waiting_permission') {
        count += 1;
      }
    }
    return count;
  }

  private countWaitingPermissions(): number {
    return this.pendingPermissions.size;
  }

  private countSessionPendingPermissions(sessionId: string): number {
    let count = 0;
    for (const entry of this.pendingPermissions.values()) {
      if (entry.sessionId === sessionId) {
        count += 1;
      }
    }
    return count;
  }

  private getSessionPendingPermissions(sessionId: string): AgyPendingPermission[] {
    const list: AgyPendingPermission[] = [];
    for (const entry of this.pendingPermissions.values()) {
      if (entry.sessionId === sessionId) {
        list.push({
          ...entry.item,
          options: entry.item.options.map((opt) => ({ ...opt })),
        });
      }
    }
    return list;
  }

  private toSessionSummary(session: InternalSessionState): AgySessionSummary {
    const pendingPermissions = this.getSessionPendingPermissions(session.sessionId);
    return {
      sessionId: session.sessionId,
      title: session.title,
      cwd: session.cwd,
      workspaceName: deriveWorkspaceName(session.cwd),
      updatedAt: session.updatedAt,
      status: session.status,
      modelId: session.modelId,
      modeId: session.modeId,
      pendingPermissionCount: pendingPermissions.length,
      ...(pendingPermissions.length > 0 ? { pendingPermissions } : {}),
      alwaysAllowInSession: session.alwaysAllowInSession,
      lastError: session.lastError,
    };
  }

  private toSessionDetail(session: InternalSessionState): AgySessionDetail {
    const pendingPermissions = this.getSessionPendingPermissions(session.sessionId);

    return {
      ...this.toSessionSummary(session),
      availableModels: session.availableModels.map((m) => ({ ...m })),
      availableModes: session.availableModes.map((m) => ({ ...m })),
      usage: session.usage ? { ...session.usage } : null,
      messages: session.messages.map((m) => ({
        ...m,
        toolCalls: m.toolCalls.map((t) => ({ ...t })),
      })),
      pendingPermissions,
    };
  }

  private isSessionTombstoned(sessionId: string): boolean {
    const expiresAt = this.closedSessionTombstones.get(sessionId);
    if (expiresAt === undefined) {
      return false;
    }
    if (this.now() >= expiresAt) {
      this.closedSessionTombstones.delete(sessionId);
      return false;
    }
    return true;
  }

  private markSessionTombstoned(sessionId: string): void {
    const nowMs = this.now();
    for (const [id, expiresAt] of Array.from(this.closedSessionTombstones.entries())) {
      if (nowMs >= expiresAt) {
        this.closedSessionTombstones.delete(id);
      }
    }
    this.closedSessionTombstones.set(sessionId, nowMs + CLOSED_SESSION_TOMBSTONE_TTL_MS);
  }

  private evictIdleSessionsIfNeeded(): void {
    if (this.sessions.size <= MAX_CACHED_SESSIONS) {
      return;
    }
    const candidates = Array.from(this.sessions.values())
      .filter(
        (s) =>
          s.activeTurnId === null &&
          s.status !== 'running' &&
          s.status !== 'waiting_permission' &&
          !this.loadingSessions.has(s.sessionId) &&
          !this.sessionPromptStarting.has(s.sessionId),
      )
      .sort((a, b) => a.updatedAt - b.updatedAt);

    while (this.sessions.size > MAX_CACHED_SESSIONS && candidates.length > 0) {
      const oldest = candidates.shift();
      if (oldest) {
        this.sessions.delete(oldest.sessionId);
      }
    }
  }

  private appendBoundedField(current: string, delta: string, maxChars: number): string {
    if (delta.length === 0 || current.length >= maxChars) {
      return current;
    }
    const remaining = maxChars - current.length;
    if (delta.length <= remaining) {
      return current + delta;
    }
    return `${current}${delta.slice(0, remaining)}`;
  }

  /**
   * Non-spawning snapshot of currently tracked interactive sessions for desktop UI monitoring.
   */
  listDesktopMonitorSessions(): AgySessionSummary[] {
    return Array.from(this.sessions.values())
      .map((session) => this.toSessionSummary(session))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  private emitSessionUpdated(session: InternalSessionState): void {
    this.emit({
      type: 'agy_session_updated',
      session: this.toSessionSummary(session),
      usage: session.usage ? { ...session.usage } : null,
      activeCount: this.countActiveSessions(),
      waitingPermissionCount: this.countWaitingPermissions(),
    });
  }

  private getOrCreateSessionRecord(
    sessionId: string,
    defaults: { cwd?: string; title?: string; updatedAt?: number } = {},
  ): InternalSessionState {
    const existing = this.sessions.get(sessionId);
    if (existing) {
      if (defaults.cwd && !existing.cwd) {
        existing.cwd = defaults.cwd;
      }
      if (defaults.title && !existing.title) {
        existing.title = defaults.title;
      }
      if (defaults.updatedAt !== undefined && defaults.updatedAt > existing.updatedAt) {
        existing.updatedAt = defaults.updatedAt;
      }
      return existing;
    }

    const created: InternalSessionState = {
      sessionId,
      title: defaults.title?.trim() || '新对话',
      cwd: defaults.cwd ?? '',
      updatedAt: defaults.updatedAt ?? this.now(),
      status: 'idle',
      modelId: null,
      modeId: null,
      availableModels: this.cachedModels.map((m) => ({ ...m })),
      availableModes: this.cachedModes.map((m) => ({ ...m })),
      alwaysAllowInSession: false,
      usage: null,
      messages: [],
      lastError: null,
      loadedInCurrentProcess: false,
      replayingLoad: false,
      activeTurnId: null,
      activeAssistantMessageId: null,
    };
    this.sessions.set(sessionId, created);
    this.evictIdleSessionsIfNeeded();
    return created;
  }

  private applySessionEnvelope(
    session: InternalSessionState,
    rawResult: unknown,
  ): void {
    const parsed = AcpSessionEnvelopeSchema.safeParse(rawResult);
    if (!parsed.success) return;
    const data = parsed.data;
    if (data.models) {
      if (data.models.currentModelId) {
        session.modelId = data.models.currentModelId;
      }
      if (data.models.availableModels && data.models.availableModels.length > 0) {
        const mapped = data.models.availableModels.map((m) => ({
          modelId: m.modelId,
          name: m.name.trim() || m.modelId,
        }));
        session.availableModels = mapped;
        this.cachedModels = mapped.map((m) => ({ ...m }));
      }
    }
    if (data.modes) {
      if (data.modes.currentModeId) {
        session.modeId = data.modes.currentModeId;
      }
      if (data.modes.availableModes && data.modes.availableModes.length > 0) {
        const mapped = data.modes.availableModes.map((m) => ({
          id: m.id,
          name: m.name.trim() || m.id,
          description: m.description,
        }));
        session.availableModes = mapped;
        this.cachedModes = mapped.map((m) => ({ ...m }));
      }
    }
  }

  private async ensureProcessReady(): Promise<void> {
    if (this.disposed) {
      throw new Error('AGY ACP 服务已关闭');
    }
    if (this.child !== null && this.initialized) {
      return;
    }
    if (this.startPromise !== null) {
      return this.startPromise;
    }

    const promise = this.startProcessInternal();
    this.startPromise = promise;
    try {
      await promise;
    } finally {
      if (this.startPromise === promise) {
        this.startPromise = null;
      }
    }
  }

  private async startProcessInternal(): Promise<void> {
    const binPath = resolveAgyBinaryPath(this.homeDir, this.fileExists);
    const env = buildAcpEnv(this.homeDir);

    // Strictly invoke unmodified official `agy acp --stdio` — NEVER pass --dangerously-skip-permissions.
    // Isolate mobile sessions into `--app-data-dir antigravity-mobile` so Slack helper / CLI one-shots
    // under `~/.gemini/antigravity-cli` never pollute the mobile interactive session list.
    const spawnArgs =
      this.appDataDir !== null
        ? ['acp', '--stdio', '--app-data-dir', this.appDataDir]
        : ['acp', '--stdio'];
    const proc = this.spawnProcess(binPath, spawnArgs, {
      cwd: this.homeDir,
      env,
    });

    this.child = proc;
    this.initialized = false;
    this.stderrTail = '';

    const stdoutDecoder = new StringDecoder('utf8');
    let pendingLine = '';

    proc.stdout?.on('data', (chunk: Buffer | string) => {
      if (this.child !== proc) return;
      const text = Buffer.isBuffer(chunk) ? stdoutDecoder.write(chunk) : String(chunk);
      if (pendingLine.length + text.length > MAX_PENDING_LINE_CHARS) {
        const lastNewline = text.lastIndexOf('\n');
        if (lastNewline === -1) {
          // Drop oversized unterminated line to bound memory
          pendingLine = '';
          return;
        }
        // Discard oversized prefix and continue from the tail after the last newline
        pendingLine = text.slice(lastNewline + 1);
        return;
      }
      pendingLine += text;
      const lines = pendingLine.split(/\r?\n/);
      pendingLine = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (trimmed.length > 0) {
          this.handleIncomingLine(trimmed);
        }
      }
    });

    proc.stderr?.on('data', (chunk: Buffer | string) => {
      if (this.child !== proc) return;
      const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      this.stderrTail = `${this.stderrTail}${text}`.slice(-MAX_STDERR_CHARS);
    });

    proc.stdin?.on('error', () => {
      // Handled via close/error events
    });
    proc.stdout?.on('error', () => {
      // Handled via close/error events
    });
    proc.stderr?.on('error', () => {
      // Handled via close/error events
    });

    const handleTermination = (reason: string): void => {
      if (this.child !== proc) return;
      const flush = stdoutDecoder.end();
      if (flush.length > 0 || pendingLine.length > 0) {
        for (const line of `${pendingLine}${flush}`.split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed.length > 0) {
            this.handleIncomingLine(trimmed);
          }
        }
        pendingLine = '';
      }
      this.handleProcessExit(proc, reason);
    };

    proc.on('error', (err) => {
      handleTermination(`启动 agy acp 失败: ${err.message}`);
    });

    proc.on('close', (code, signal) => {
      const detail = signal ? `signal ${signal}` : `code ${code ?? 'unknown'}`;
      const stderrSnippet = this.stderrTail.trim().slice(-240);
      const suffix = stderrSnippet.length > 0 ? `: ${stderrSnippet}` : '';
      handleTermination(`agy acp 进程已退出 (${detail})${suffix}`);
    });

    try {
      const rawInit = await this.sendRpcRequestRaw(
        proc,
        'initialize',
        {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: {
            name: 'spacefold-desk',
            version: '1.0',
          },
        },
        this.rpcTimeoutMs,
      );
      if (this.child !== proc || this.disposed) {
        throw new Error('AGY ACP 初始化被中断');
      }
      const parsedInit = AcpInitializeResultSchema.safeParse(rawInit);
      if (parsedInit.success && parsedInit.data.agentInfo?.version) {
        this.acpVersion = parsedInit.data.agentInfo.version;
        this.cachedVersionProbe = {
          checkedAt: this.now(),
          available: true,
          version: this.acpVersion,
        };
      }
      this.initialized = true;
    } catch (err: unknown) {
      if (this.child === proc) {
        this.killProcess(proc);
        this.handleProcessExit(
          proc,
          err instanceof Error ? err.message : 'AGY ACP 初始化失败',
        );
      }
      throw err;
    }
  }

  private killProcess(proc: AcpChildProcessLike): void {
    try {
      proc.kill('SIGTERM');
    } catch {
      // Already exited
    }
    const forceTimer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch {
        // Already exited
      }
    }, 500);
    forceTimer.unref();
  }

  private handleProcessExit(proc: AcpChildProcessLike, reason: string): void {
    if (this.child !== proc) return;
    this.child = null;
    this.initialized = false;

    const exitErr = new Error(reason);
    for (const [id, pending] of Array.from(this.pendingRpc.entries())) {
      clearTimeout(pending.timer);
      this.pendingRpc.delete(id);
      pending.reject(exitErr);
    }

    // Fail-closed cleanup of every pending permission across all sessions
    const orphanedPerms = Array.from(this.pendingPermissions.values());
    this.pendingPermissions.clear();
    for (const perm of orphanedPerms) {
      this.emit({
        type: 'agy_permission_resolved',
        sessionId: perm.sessionId,
        permissionId: perm.permissionId,
        decision: 'cancelled',
        waitingPermissionCount: 0,
      });
    }

    const nowMs = this.now();
    for (const session of this.sessions.values()) {
      session.loadedInCurrentProcess = false;
      session.replayingLoad = false;
      const wasActive =
        session.activeTurnId !== null ||
        session.status === 'running' ||
        session.status === 'waiting_permission';
      if (wasActive) {
        const activeMsg = this.findMessageById(session, session.activeAssistantMessageId);
        if (activeMsg) {
          activeMsg.streaming = false;
          activeMsg.error = activeMsg.error ?? reason;
        }
        session.activeTurnId = null;
        session.activeAssistantMessageId = null;
        session.status = 'error';
        session.lastError = reason;
        session.updatedAt = nowMs;

        this.emit({
          type: 'agy_turn_finished',
          sessionId: session.sessionId,
          sessionTitle: session.title,
          messageId: activeMsg?.id ?? null,
          stopReason: 'process_exit',
          error: reason,
          previewText: truncateText(activeMsg?.text.trim() || reason, 180),
          usage: session.usage ? { ...session.usage } : null,
          activeCount: this.countActiveSessions(),
          waitingPermissionCount: this.countWaitingPermissions(),
          finishedAt: nowMs,
        });
        this.emitSessionUpdated(session);
      }
    }
  }

  private writeJsonRpcMessage(proc: AcpChildProcessLike, payload: Record<string, unknown>): boolean {
    const stdin = proc.stdin;
    if (!stdin || stdin.destroyed || !stdin.writable) {
      return false;
    }
    try {
      stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  private sendRpcRequestRaw(
    proc: AcpChildProcessLike,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (signal?.aborted) {
      return Promise.reject(new Error(`AGY ACP 请求 ${method} 已取消`));
    }
    const id = this.nextRpcId;
    this.nextRpcId += 1;

    return new Promise((resolvePromise, rejectPromise) => {
      const onAbort = (): void => {
        if (this.pendingRpc.delete(id)) {
          clearTimeout(timer);
          rejectPromise(new Error(`AGY ACP 请求 ${method} 已取消`));
        }
      };

      const cleanupAbort = (): void => {
        signal?.removeEventListener('abort', onAbort);
      };

      const timer = setTimeout(() => {
        if (this.pendingRpc.delete(id)) {
          cleanupAbort();
          rejectPromise(new Error(`AGY ACP 请求 ${method} 超时`));
        }
      }, timeoutMs);
      timer.unref();

      this.pendingRpc.set(id, {
        resolve: (value) => {
          cleanupAbort();
          resolvePromise(value);
        },
        reject: (err) => {
          cleanupAbort();
          rejectPromise(err);
        },
        timer,
      });

      if (signal) {
        signal.addEventListener('abort', onAbort, { once: true });
      }

      const written = this.writeJsonRpcMessage(proc, {
        jsonrpc: '2.0',
        id,
        method,
        params,
      });
      if (!written) {
        clearTimeout(timer);
        cleanupAbort();
        this.pendingRpc.delete(id);
        rejectPromise(new Error('AGY ACP 进程输入管道不可写'));
      }
    });
  }

  private async sendRpcRequest(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number = this.rpcTimeoutMs,
    signal?: AbortSignal,
  ): Promise<unknown> {
    if (signal?.aborted) {
      throw new Error(`AGY ACP 请求 ${method} 已取消`);
    }
    await this.ensureProcessReady();
    if (signal?.aborted) {
      throw new Error(`AGY ACP 请求 ${method} 已取消`);
    }
    const proc = this.child;
    if (!proc) {
      throw new Error('AGY ACP 进程未就绪');
    }
    return this.sendRpcRequestRaw(proc, method, params, timeoutMs, signal);
  }

  private sendRpcNotification(method: string, params: Record<string, unknown>): boolean {
    const proc = this.child;
    if (!proc) return false;
    return this.writeJsonRpcMessage(proc, {
      jsonrpc: '2.0',
      method,
      params,
    });
  }

  private sendPermissionReply(
    rpcId: AcpRpcId,
    outcome: { outcome: 'selected'; optionId: string } | { outcome: 'cancelled' },
  ): boolean {
    const proc = this.child;
    if (!proc) return false;
    // CRITICAL: Preserve `rpcId` exact type (string vs number) verbatim!
    return this.writeJsonRpcMessage(proc, {
      jsonrpc: '2.0',
      id: rpcId,
      result: { outcome },
    });
  }

  private handleIncomingLine(line: string): void {
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(line);
    } catch {
      return;
    }

    const parsed = JsonRpcIncomingSchema.safeParse(parsedJson);
    if (!parsed.success) {
      return;
    }

    const msg = parsed.data;

    // 1. Response to an outbound request (no method, has id)
    if (msg.method === undefined && msg.id !== undefined && msg.id !== null) {
      if (typeof msg.id === 'number') {
        const pending = this.pendingRpc.get(msg.id);
        if (pending) {
          this.pendingRpc.delete(msg.id);
          clearTimeout(pending.timer);
          if (msg.error) {
            pending.reject(new Error(msg.error.message ?? `ACP error ${msg.error.code ?? ''}`));
          } else {
            pending.resolve(msg.result);
          }
        }
      }
      return;
    }

    // 2. Server -> Client request (has method AND non-null id)
    if (msg.method !== undefined && msg.id !== undefined && msg.id !== null) {
      if (msg.method === 'session/request_permission') {
        this.handleIncomingPermissionRequest(msg.id, msg.params);
      } else if (this.child) {
        this.writeJsonRpcMessage(this.child, {
          jsonrpc: '2.0',
          id: msg.id,
          error: {
            code: -32601,
            message: `Unsupported client RPC method: ${msg.method}`,
          },
        });
      }
      return;
    }

    // 3. Server -> Client notification (has method, no id)
    if (msg.method === 'session/update') {
      this.handleSessionUpdateNotification(msg.params);
    }
  }

  private handleIncomingPermissionRequest(rpcId: AcpRpcId, rawParams: unknown): void {
    const parsed = AcpRequestPermissionParamsSchema.safeParse(rawParams);
    if (!parsed.success) {
      this.sendPermissionReply(rpcId, { outcome: 'cancelled' });
      return;
    }

    const { sessionId, toolCall, options: rawOptions } = parsed.data;
    if (this.isSessionTombstoned(sessionId)) {
      this.sendPermissionReply(rpcId, { outcome: 'cancelled' });
      return;
    }
    const session = this.getOrCreateSessionRecord(sessionId);
    const options: AgyPermissionOption[] = rawOptions.map((opt) => ({
      optionId: opt.optionId,
      name: opt.name.trim() || opt.optionId,
      kind: opt.kind,
    }));

    // Auto-approve when user opted into `alwaysAllowInSession` for this session
    if (session.alwaysAllowInSession) {
      const autoOptionId = choosePermissionOptionId(options, 'allow');
      if (autoOptionId !== null) {
        this.sendPermissionReply(rpcId, {
          outcome: 'selected',
          optionId: autoOptionId,
        });
        return;
      }
    }

    const nowMs = this.now();
    const permissionId = randomUUID();
    const toolName = toolCall?.name?.trim() || toolCall?.title?.trim() || 'tool';
    const toolKind = toolCall?.kind?.trim() || 'other';
    const title = toolCall?.title?.trim() || toolName;
    const commandPreview = formatPreviewValue(
      toolCall?.rawInput ?? toolCall?.args ?? '',
      MAX_COMMAND_PREVIEW_CHARS,
    );

    const item: AgyPendingPermission = {
      permissionId,
      sessionId,
      toolCallId: toolCall?.toolCallId ?? '',
      toolName,
      toolKind,
      title,
      commandPreview,
      options,
      createdAt: nowMs,
    };

    this.pendingPermissions.set(permissionId, {
      permissionId,
      sessionId,
      rpcId,
      options,
      item,
    });

    session.status = 'waiting_permission';
    session.updatedAt = nowMs;

    this.emit({
      type: 'agy_permission_requested',
      sessionId,
      sessionTitle: session.title,
      permission: {
        ...item,
        options: item.options.map((opt) => ({ ...opt })),
      },
      waitingPermissionCount: this.countWaitingPermissions(),
    });
    this.emitSessionUpdated(session);
  }

  private findMessageById(
    session: InternalSessionState,
    messageId: string | null,
  ): AgyChatMessage | null {
    if (!messageId) return null;
    for (let i = session.messages.length - 1; i >= 0; i -= 1) {
      const msg = session.messages[i];
      if (msg && msg.id === messageId) {
        return msg;
      }
    }
    return null;
  }

  private ensureAssistantMessageForUpdate(session: InternalSessionState): AgyChatMessage {
    const active = this.findMessageById(session, session.activeAssistantMessageId);
    if (active) {
      return active;
    }
    const last = session.messages[session.messages.length - 1];
    if (last && last.role === 'assistant' && (session.replayingLoad || last.streaming)) {
      return last;
    }
    const created: AgyChatMessage = {
      id: randomUUID(),
      role: 'assistant',
      text: '',
      thinking: '',
      toolCalls: [],
      imageCount: 0,
      error: null,
      createdAt: this.now(),
      streaming: !session.replayingLoad,
    };
    session.messages.push(created);
    this.trimSessionMessages(session);
    if (!session.replayingLoad) {
      session.activeAssistantMessageId = created.id;
    }
    return created;
  }

  private trimSessionMessages(session: InternalSessionState): void {
    if (session.messages.length > MAX_SESSION_MESSAGES) {
      session.messages.splice(0, session.messages.length - MAX_SESSION_MESSAGES);
    }
  }

  private handleSessionUpdateNotification(rawParams: unknown): void {
    const parsed = AcpSessionUpdateParamsSchema.safeParse(rawParams);
    if (!parsed.success) return;

    const { sessionId, update } = parsed.data;
    if (this.isSessionTombstoned(sessionId)) {
      return;
    }
    const session = this.getOrCreateSessionRecord(sessionId);
    const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : '';
    const nowMs = this.now();

    if (kind === 'user_message_chunk') {
      if (!session.replayingLoad) {
        return;
      }
      const delta = extractTextFromContent(update.content);
      if (delta.length === 0) return;
      const last = session.messages[session.messages.length - 1];
      if (last && last.role === 'user') {
        last.text = this.appendBoundedField(last.text, delta, MAX_MESSAGE_TEXT_CHARS);
      } else {
        session.messages.push({
          id: randomUUID(),
          role: 'user',
          text: this.appendBoundedField('', delta, MAX_MESSAGE_TEXT_CHARS),
          thinking: '',
          toolCalls: [],
          imageCount: 0,
          error: null,
          createdAt: nowMs,
          streaming: false,
        });
        this.trimSessionMessages(session);
      }
      return;
    }

    if (kind === 'agent_thought_chunk' || kind === 'agent_message_chunk') {
      // Ignore stray trailing chunks arriving after a turn timed out or was cancelled
      if (!session.replayingLoad && session.activeTurnId === null) {
        return;
      }
      const delta = extractTextFromContent(update.content);
      if (delta.length === 0) return;
      const msg = this.ensureAssistantMessageForUpdate(session);
      const channel = kind === 'agent_thought_chunk' ? 'thinking' : 'text';
      if (channel === 'thinking') {
        msg.thinking = this.appendBoundedField(msg.thinking, delta, MAX_MESSAGE_THINKING_CHARS);
      } else {
        msg.text = this.appendBoundedField(msg.text, delta, MAX_MESSAGE_TEXT_CHARS);
      }
      session.updatedAt = nowMs;

      if (!session.replayingLoad) {
        this.emit({
          type: 'agy_message_delta',
          sessionId,
          messageId: msg.id,
          role: 'assistant',
          channel,
          delta,
          updatedAt: nowMs,
        });
      }
      return;
    }

    if (kind === 'tool_call' || kind === 'tool_call_update') {
      if (!session.replayingLoad && session.activeTurnId === null) {
        return;
      }
      const toolCallId =
        typeof update.toolCallId === 'string' && update.toolCallId.trim().length > 0
          ? update.toolCallId.trim()
          : randomUUID();
      const msg = this.ensureAssistantMessageForUpdate(session);
      const existing = msg.toolCalls.find((t) => t.toolCallId === toolCallId);

      const incomingName =
        typeof update.name === 'string' && update.name.trim().length > 0
          ? update.name.trim()
          : undefined;
      const incomingTitle =
        typeof update.title === 'string' && update.title.trim().length > 0
          ? update.title.trim()
          : undefined;
      const incomingKind =
        typeof update.kind === 'string' && update.kind.trim().length > 0
          ? update.kind.trim()
          : undefined;
      const incomingInput =
        update.rawInput !== undefined || update.args !== undefined
          ? formatPreviewValue(update.rawInput ?? update.args, MAX_TOOL_PREVIEW_CHARS)
          : undefined;
      const incomingOutput =
        update.rawOutput !== undefined || update.content !== undefined || update.result !== undefined
          ? formatPreviewValue(
              update.rawOutput ?? update.content ?? update.result,
              MAX_TOOL_PREVIEW_CHARS,
            )
          : undefined;

      let toolItem: AgyToolCallItem;
      if (existing) {
        if (incomingName) existing.name = incomingName;
        if (incomingTitle) existing.title = incomingTitle;
        if (incomingKind) existing.kind = incomingKind;
        existing.status = normalizeToolStatus(update.status, existing.status);
        if (incomingInput && incomingInput.length > 0) existing.inputPreview = incomingInput;
        if (incomingOutput && incomingOutput.length > 0) existing.outputPreview = incomingOutput;
        existing.updatedAt = nowMs;
        toolItem = { ...existing };
      } else {
        const createdTool: AgyToolCallItem = {
          toolCallId,
          name: incomingName ?? incomingTitle ?? 'tool',
          title: incomingTitle ?? incomingName ?? '工具调用',
          kind: incomingKind ?? 'other',
          status: normalizeToolStatus(
            update.status,
            kind === 'tool_call' ? 'in_progress' : 'completed',
          ),
          inputPreview: incomingInput ?? '',
          outputPreview: incomingOutput ?? '',
          updatedAt: nowMs,
        };
        msg.toolCalls.push(createdTool);
        if (msg.toolCalls.length > MAX_TOOL_CALLS_PER_MESSAGE) {
          msg.toolCalls.splice(0, msg.toolCalls.length - MAX_TOOL_CALLS_PER_MESSAGE);
        }
        toolItem = { ...createdTool };
      }

      session.updatedAt = nowMs;
      if (!session.replayingLoad) {
        this.emit({
          type: 'agy_tool_call',
          sessionId,
          messageId: msg.id,
          toolCall: toolItem,
        });
      }
      return;
    }

    if (kind === 'usage_update') {
      session.usage = parseUsageRecord(update, session.usage);
      if (!session.replayingLoad) {
        this.emitSessionUpdated(session);
      }
      return;
    }

    if (kind === 'session_info_update') {
      if (typeof update.title === 'string' && update.title.trim().length > 0) {
        session.title = truncateText(update.title.trim(), 200);
      }
      if (update.updatedAt !== undefined) {
        session.updatedAt = parseTimestampMs(
          typeof update.updatedAt === 'string' || typeof update.updatedAt === 'number'
            ? update.updatedAt
            : undefined,
          nowMs,
        );
      }
      if (!session.replayingLoad) {
        this.emitSessionUpdated(session);
      }
      return;
    }

    if (kind === 'current_mode_update' || kind === 'config_option_update') {
      if (typeof update.currentModeId === 'string' && update.currentModeId.trim().length > 0) {
        session.modeId = update.currentModeId.trim();
      }
      if (typeof update.modeId === 'string' && update.modeId.trim().length > 0) {
        session.modeId = update.modeId.trim();
      }
      if (typeof update.modelId === 'string' && update.modelId.trim().length > 0) {
        session.modelId = update.modelId.trim();
      }
      if (!session.replayingLoad) {
        this.emitSessionUpdated(session);
      }
    }
  }

  private async resolveAndValidateCwd(
    rawCwd: string,
  ): Promise<
    | { readonly ok: true; readonly cwd: string }
    | { readonly ok: false; readonly status: number; readonly error: string; readonly message: string }
  > {
    const trimmed = rawCwd.trim();
    if (trimmed.length === 0 || /[\0\r\n]/.test(trimmed)) {
      return {
        ok: false,
        status: 400,
        error: 'invalid_cwd',
        message: '工作区目录路径无效',
      };
    }

    let homeReal: string;
    try {
      homeReal = await realpath(this.homeDir);
    } catch {
      return {
        ok: false,
        status: 500,
        error: 'home_unavailable',
        message: '无法访问 Mac 主目录',
      };
    }

    let expanded = trimmed;
    if (expanded === '~') {
      expanded = homeReal;
    } else if (expanded.startsWith('~/')) {
      expanded = join(homeReal, expanded.slice(2));
    }

    if (!isAbsolute(expanded)) {
      return {
        ok: false,
        status: 400,
        error: 'invalid_cwd',
        message: '工作区目录必须为绝对路径',
      };
    }

    // Pre-check lexical containment before probing disk to prevent existence oracles outside ~
    const lexicalTarget = resolve(expanded);
    const lexicalHome = resolve(this.homeDir);
    if (!isPathInsideRoot(lexicalTarget, homeReal) && !isPathInsideRoot(lexicalTarget, lexicalHome)) {
      return {
        ok: false,
        status: 403,
        error: 'path_outside_home',
        message: '工作区目录必须位于 Mac 主目录 (~) 内',
      };
    }

    try {
      const resolvedPath = await realpath(expanded);
      if (!isPathInsideRoot(resolvedPath, homeReal)) {
        return {
          ok: false,
          status: 403,
          error: 'path_outside_home',
          message: '工作区目录超出 Mac 主目录 (~) 范围',
        };
      }
      const info = await stat(resolvedPath);
      if (!info.isDirectory()) {
        return {
          ok: false,
          status: 400,
          error: 'invalid_cwd',
          message: '指定的工作区路径不是文件夹',
        };
      }
      return { ok: true, cwd: resolvedPath };
    } catch {
      return {
        ok: false,
        status: 400,
        error: 'invalid_cwd',
        message: '指定的工作区目录不存在或无法访问',
      };
    }
  }

  private async pathExistsAsync(candidatePath: string): Promise<boolean> {
    if (this.hasCustomFileExists) {
      return this.fileExists(candidatePath);
    }
    try {
      await access(candidatePath);
      return true;
    } catch {
      return false;
    }
  }

  private async discoverWorkspaces(): Promise<AgyWorkspaceOption[]> {
    const nowMs = this.now();
    if (
      this.cachedWorkspaces !== null &&
      nowMs - this.cachedWorkspaces.checkedAt < WORKSPACE_CACHE_TTL_MS
    ) {
      return this.cachedWorkspaces.items.map((item) => ({ ...item }));
    }

    const seenCanonical = new Set<string>();
    const results: AgyWorkspaceOption[] = [];

    const addOption = async (
      rawPath: string,
      source: AgyWorkspaceOption['source'],
      skipNoisy: boolean = false,
    ): Promise<void> => {
      if (!rawPath || !isAbsolute(rawPath)) return;
      const normalized = resolve(rawPath);
      if (skipNoisy && isNoisyAutoWorkspace(normalized)) return;
      let canonical: string;
      try {
        canonical = await realpath(normalized);
        if (!(await stat(canonical)).isDirectory()) return;
      } catch {
        return;
      }
      if (seenCanonical.has(canonical)) return;
      seenCanonical.add(canonical);
      results.push({
        path: normalized,
        name: deriveWorkspaceName(normalized),
        source,
      });
    };

    // Tier 1: active/recent mobile interactive sessions (most recently updated first)
    const sortedSessions = Array.from(this.sessions.values()).sort(
      (a, b) => b.updatedAt - a.updatedAt,
    );
    for (const session of sortedSessions) {
      await addOption(session.cwd, 'session');
    }

    // Tier 2: recent Antigravity desktop workspaces (last_modified_time DESC)
    if (this.listDesktopWorkspaces) {
      try {
        const desktopWorkspaces = await this.listDesktopWorkspaces();
        for (const ws of desktopWorkspaces) {
          await addOption(ws.path, 'desktop', true);
        }
      } catch {
        // Ignore desktop workspace discovery failures
      }
    }

    // Tier 3: 1-level project folders under ~/Github, ~/Work, ~/Projects sorted by mtime DESC
    let homeReal: string | null = null;
    try {
      homeReal = await realpath(this.homeDir);
    } catch {
      homeReal = null;
    }

    const scannedChildren: Array<{ path: string; mtimeMs: number }> = [];
    for (const rootName of WORKSPACE_SCAN_ROOT_NAMES) {
      const rootDir = join(this.homeDir, rootName);
      let entries;
      try {
        entries = await readdir(rootDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        const candidate = join(rootDir, entry.name);
        try {
          const resolvedChild = await realpath(candidate);
          if (homeReal && !isPathInsideRoot(resolvedChild, homeReal)) continue;
          const childStat = await stat(resolvedChild);
          if (!childStat.isDirectory()) continue;
          scannedChildren.push({
            path: candidate,
            mtimeMs: Math.max(0, Math.round(childStat.mtimeMs)),
          });
        } catch {
          // Skip unreadable or broken symlink entries
        }
      }
    }
    scannedChildren.sort((a, b) => b.mtimeMs - a.mtimeMs || a.path.localeCompare(b.path));
    for (const item of scannedChildren) {
      await addOption(item.path, 'home', true);
    }

    // Tier 4: parent workspace roots fallback
    const homeFallbacks = [
      join(this.homeDir, 'Github'),
      join(this.homeDir, 'Work'),
      join(this.homeDir, 'Projects'),
      this.homeDir,
    ];
    for (const candidate of homeFallbacks) {
      await addOption(candidate, 'home');
    }

    const finalWorkspaces = results.slice(0, MAX_DISCOVERED_WORKSPACES);
    this.cachedWorkspaces = {
      checkedAt: this.now(),
      items: finalWorkspaces.map((item) => ({ ...item })),
    };
    return finalWorkspaces;
  }

  async listDirectories(
    rawPath?: string,
  ): Promise<AgyBridgeResult<{ listing: AgyDirectoryListing }>> {
    let homeReal: string;
    try {
      homeReal = await realpath(this.homeDir);
    } catch {
      return {
        ok: false,
        status: 500,
        error: 'home_unavailable',
        message: '无法访问 Mac 主目录',
      };
    }

    const trimmed = (rawPath ?? '').trim();
    if (/[\0\r\n]/.test(trimmed)) {
      return {
        ok: false,
        status: 400,
        error: 'invalid_path',
        message: '目录路径包含非法控制字符',
      };
    }

    let expanded: string;
    if (trimmed.length === 0 || trimmed === '~') {
      expanded = homeReal;
    } else if (trimmed.startsWith('~/')) {
      expanded = join(homeReal, trimmed.slice(2));
    } else {
      expanded = trimmed;
    }

    if (!isAbsolute(expanded)) {
      return {
        ok: false,
        status: 400,
        error: 'invalid_path',
        message: '目录路径必须为绝对路径或以 ~ 开头',
      };
    }

    // Pre-check lexical containment before probing disk to avoid existence oracles outside home
    const lexicalTarget = resolve(expanded);
    const lexicalHome = resolve(this.homeDir);
    if (!isPathInsideRoot(lexicalTarget, homeReal) && !isPathInsideRoot(lexicalTarget, lexicalHome)) {
      return {
        ok: false,
        status: 403,
        error: 'path_outside_home',
        message: '仅允许浏览 Mac 主目录 (~) 内的文件夹',
      };
    }

    let targetReal: string;
    try {
      targetReal = await realpath(expanded);
    } catch {
      return {
        ok: false,
        status: 404,
        error: 'not_found',
        message: '指定的文件夹不存在或无法访问',
      };
    }

    // Re-check canonical containment after symlink resolution (fail closed on symlink escape)
    if (!isPathInsideRoot(targetReal, homeReal)) {
      return {
        ok: false,
        status: 403,
        error: 'path_outside_home',
        message: '目标路径超出 Mac 主目录 (~) 范围',
      };
    }

    let targetStat;
    try {
      targetStat = await stat(targetReal);
    } catch {
      return {
        ok: false,
        status: 404,
        error: 'not_found',
        message: '无法读取目录信息',
      };
    }

    if (!targetStat.isDirectory()) {
      return {
        ok: false,
        status: 400,
        error: 'not_a_directory',
        message: '指定路径不是文件夹',
      };
    }

    const parentCandidate = targetReal === homeReal ? null : dirname(targetReal);
    const parentPath =
      parentCandidate !== null && isPathInsideRoot(parentCandidate, homeReal)
        ? parentCandidate
        : null;

    const quickRoots: AgyWorkspaceOption[] = [
      { path: homeReal, name: '~', source: 'home' },
    ];
    for (const rootName of QUICK_ROOT_SUBDIRS) {
      const candidate = join(homeReal, rootName);
      try {
        const resolvedRoot = await realpath(candidate);
        if (!isPathInsideRoot(resolvedRoot, homeReal)) continue;
        if ((await stat(resolvedRoot)).isDirectory()) {
          quickRoots.push({ path: resolvedRoot, name: rootName, source: 'home' });
        }
      } catch {
        // Ignore missing quick root folders
      }
    }

    let dirents;
    try {
      dirents = await readdir(targetReal, { withFileTypes: true });
    } catch {
      return {
        ok: false,
        status: 403,
        error: 'permission_denied',
        message: '当前目录无读取权限',
      };
    }

    const isAtHomeRoot = targetReal === homeReal;
    const entries: AgyDirectoryEntry[] = [];
    for (const dirent of dirents) {
      const name = dirent.name;
      if (name.startsWith('.') || name === 'node_modules') continue;
      if (isAtHomeRoot && HOME_SKIP_DIRS.has(name)) continue;
      if (!dirent.isDirectory() && !dirent.isSymbolicLink()) continue;

      const entryFullPath = join(targetReal, name);
      try {
        const resolvedEntry = await realpath(entryFullPath);
        if (!isPathInsideRoot(resolvedEntry, homeReal)) continue;
        const entryStat = await stat(resolvedEntry);
        if (!entryStat.isDirectory()) continue;

        // Avoid probing macOS TCC-protected folders' contents directly from ~
        const skipGitProbe = isAtHomeRoot && HOME_NO_GIT_PROBE_DIRS.has(name);
        const isGitRepo = !skipGitProbe && (await this.pathExistsAsync(join(resolvedEntry, '.git')));
        entries.push({
          name,
          path: resolvedEntry,
          isGitRepo,
          updatedAt: Math.max(0, Math.round(entryStat.mtimeMs)),
        });
      } catch {
        // Skip unreadable entries or broken symlinks
      }
    }

    entries.sort(
      (a, b) =>
        Number(b.isGitRepo) - Number(a.isGitRepo) ||
        b.updatedAt - a.updatedAt ||
        a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }),
    );

    return {
      ok: true,
      listing: {
        currentPath: targetReal,
        parentPath,
        homePath: homeReal,
        quickRoots,
        entries: entries.slice(0, MAX_BROWSED_DIRECTORY_ENTRIES),
      },
    };
  }

  async readFilePreview(
    rawPath: string,
    options?: { readonly startLine?: number; readonly endLine?: number },
  ): Promise<AgyBridgeResult<{ readonly file: AgyFilePreview }>> {
    const MAX_PREVIEW_BYTES = 512 * 1024;
    let homeReal: string;
    try {
      homeReal = await realpath(this.homeDir);
    } catch {
      return {
        ok: false,
        status: 500,
        error: 'home_unavailable',
        message: '无法访问 Mac 主目录',
      };
    }

    const trimmed = rawPath.trim();
    if (trimmed.length === 0 || /[\0\r\n]/.test(trimmed)) {
      return {
        ok: false,
        status: 400,
        error: 'invalid_path',
        message: '文件路径无效',
      };
    }

    let expanded = trimmed;
    if (expanded === '~') {
      expanded = homeReal;
    } else if (expanded.startsWith('~/')) {
      expanded = join(homeReal, expanded.slice(2));
    }

    if (!isAbsolute(expanded)) {
      return {
        ok: false,
        status: 400,
        error: 'invalid_path',
        message: '文件路径必须为绝对路径或以 ~ 开头',
      };
    }

    const lexicalTarget = resolve(expanded);
    const lexicalHome = resolve(this.homeDir);
    if (!isPathInsideRoot(lexicalTarget, homeReal) && !isPathInsideRoot(lexicalTarget, lexicalHome)) {
      return {
        ok: false,
        status: 403,
        error: 'path_outside_home',
        message: '仅允许预览 Mac 主目录 (~) 内的文件',
      };
    }

    let targetReal: string;
    try {
      targetReal = await realpath(expanded);
    } catch {
      return {
        ok: false,
        status: 404,
        error: 'not_found',
        message: '文件不存在或无法访问',
      };
    }

    if (!isPathInsideRoot(targetReal, homeReal)) {
      return {
        ok: false,
        status: 403,
        error: 'path_outside_home',
        message: '目标文件路径超出 Mac 主目录 (~) 范围',
      };
    }

    if (isSensitiveLocalPath(targetReal, { homeDir: homeReal, userDataDir: this.userDataDir })) {
      return {
        ok: false,
        status: 403,
        error: 'sensitive_file_blocked',
        message: '出于安全策略，不支持预览密钥、环境变量或敏感凭证文件',
      };
    }

    let targetStat;
    try {
      targetStat = await stat(targetReal);
    } catch {
      return {
        ok: false,
        status: 404,
        error: 'not_found',
        message: '无法读取文件信息',
      };
    }

    if (!targetStat.isFile()) {
      return {
        ok: false,
        status: 400,
        error: 'not_a_file',
        message: '目标路径不是普通文件',
      };
    }

    const readCap = MAX_PREVIEW_BYTES + 1;
    const buf = Buffer.allocUnsafe(Math.min(readCap, Math.max(1, targetStat.size)));
    let bytesRead = 0;
    let fh;
    try {
      fh = await open(targetReal, 'r');
      const res = await fh.read(buf, 0, buf.length, 0);
      bytesRead = res.bytesRead;
    } catch {
      return {
        ok: false,
        status: 403,
        error: 'permission_denied',
        message: '无权限读取该文件',
      };
    } finally {
      await fh?.close().catch(() => undefined);
    }

    const probeLen = Math.min(bytesRead, 4096);
    for (let i = 0; i < probeLen; i += 1) {
      if (buf[i] === 0) {
        return {
          ok: false,
          status: 415,
          error: 'binary_file_not_supported',
          message: '暂不支持直接预览二进制文件',
        };
      }
    }

    const truncated = bytesRead > MAX_PREVIEW_BYTES || targetStat.size > MAX_PREVIEW_BYTES;
    const content = buf
      .subarray(0, Math.min(bytesRead, MAX_PREVIEW_BYTES))
      .toString('utf8');
    const totalLines = content.length === 0 ? 0 : content.split(/\r?\n/).length;
    const fileName = basename(targetReal) || targetReal;
    const language = inferPreviewLanguage(fileName);

    let artifactSummary: string | null = null;
    if (language === 'markdown' && isBrainArtifactPath(homeReal, targetReal)) {
      try {
        const metaRaw = await readFile(`${targetReal}.metadata.json`, 'utf8');
        const metaParsed = z
          .object({ summary: z.string().optional() })
          .safeParse(JSON.parse(metaRaw));
        const summary = metaParsed.success ? metaParsed.data.summary?.trim() : '';
        if (summary && summary.length > 0) {
          artifactSummary = summary.slice(0, 1000);
        }
      } catch {
        // Metadata sidecar is optional
      }
    }

    const rawStart =
      typeof options?.startLine === 'number' &&
      Number.isInteger(options.startLine) &&
      options.startLine >= 1
        ? options.startLine
        : null;
    const rawEnd =
      typeof options?.endLine === 'number' &&
      Number.isInteger(options.endLine) &&
      options.endLine >= 1
        ? options.endLine
        : null;
    const startLine = rawStart;
    const endLine =
      rawEnd !== null && rawStart !== null && rawEnd >= rawStart
        ? rawEnd
        : rawStart;

    return {
      ok: true,
      file: {
        path: targetReal,
        fileName,
        content,
        language,
        sizeBytes: Math.max(0, Math.round(targetStat.size)),
        totalLines,
        truncated,
        startLine,
        endLine,
        artifactSummary,
      },
    };
  }

  async getStatus(): Promise<AgyStatus> {
    let available = false;
    let version: string | null = this.acpVersion;

    if (this.child !== null && this.initialized) {
      available = true;
    } else {
      const nowMs = this.now();
      if (
        this.cachedVersionProbe !== null &&
        nowMs - this.cachedVersionProbe.checkedAt < VERSION_CACHE_TTL_MS
      ) {
        available = this.cachedVersionProbe.available;
        version = this.cachedVersionProbe.version;
      } else {
        const binPath = resolveAgyBinaryPath(this.homeDir, this.fileExists);
        const probed = await this.probeVersionFn(binPath, buildAcpEnv(this.homeDir));
        available = probed !== null;
        version = probed;
        this.cachedVersionProbe = {
          checkedAt: nowMs,
          available,
          version,
        };
      }
    }

    const workspaces = await this.discoverWorkspaces();
    return {
      available,
      version,
      activeCount: this.countActiveSessions(),
      waitingPermissionCount: this.countWaitingPermissions(),
      workspaces,
      availableModels: this.cachedModels.map((m) => ({ ...m })),
      availableModes: this.cachedModes.map((m) => ({ ...m })),
    };
  }

  async listInteractiveSessions(options?: {
    readonly signal?: AbortSignal;
  }): Promise<AgySessionSummary[]> {
    try {
      const raw = await this.sendRpcRequest('session/list', {}, this.rpcTimeoutMs, options?.signal);
      const parsed = AcpSessionListResultSchema.safeParse(raw);
      if (parsed.success) {
        const nowMs = this.now();
        for (const item of parsed.data.sessions) {
          if (this.isSessionTombstoned(item.sessionId)) {
            continue;
          }
          const rec = this.getOrCreateSessionRecord(item.sessionId, {
            cwd: item.cwd,
            title: item.title || '未命名会话',
            updatedAt: parseTimestampMs(item.updatedAt, nowMs),
          });
          if (item.title.trim().length > 0 && rec.title === '新对话') {
            rec.title = truncateText(item.title.trim(), 200);
          }
          if (item.cwd.trim().length > 0 && rec.cwd.length === 0) {
            rec.cwd = item.cwd.trim();
          }
        }
      }
    } catch {
      // Return already-known local sessions if ACP is temporarily unavailable
    }

    return Array.from(this.sessions.values())
      .map((session) => this.toSessionSummary(session))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async createSession(
    input: AgyCreateSessionInput,
    options?: { readonly signal?: AbortSignal },
  ): Promise<AgyBridgeResult<{ readonly session: AgySessionDetail }>> {
    const validatedCwd = await this.resolveAndValidateCwd(input.cwd);
    if (!validatedCwd.ok) {
      return validatedCwd;
    }

    try {
      const raw = await this.sendRpcRequest(
        'session/new',
        {
          cwd: validatedCwd.cwd,
          mcpServers: [],
        },
        this.rpcTimeoutMs,
        options?.signal,
      );
      const parsed = AcpSessionEnvelopeSchema.safeParse(raw);
      const sessionId = parsed.success ? parsed.data.sessionId : undefined;
      if (!sessionId) {
        return {
          ok: false,
          status: 502,
          error: 'acp_invalid_response',
          message: 'AGY ACP 创建会话未返回有效 sessionId',
        };
      }

      this.closedSessionTombstones.delete(sessionId);
      this.cachedWorkspaces = null;
      const session = this.getOrCreateSessionRecord(sessionId, {
        cwd: validatedCwd.cwd,
        title: `新对话 · ${deriveWorkspaceName(validatedCwd.cwd)}`,
        updatedAt: this.now(),
      });
      session.cwd = validatedCwd.cwd;
      session.loadedInCurrentProcess = true;
      session.status = 'idle';
      session.lastError = null;
      this.applySessionEnvelope(session, raw);

      try {
        if (input.modelId && input.modelId !== session.modelId) {
          await this.sendRpcRequest(
            'session/set_model',
            {
              sessionId,
              modelId: input.modelId,
            },
            this.rpcTimeoutMs,
            options?.signal,
          );
          session.modelId = input.modelId;
        }

        if (input.modeId && input.modeId !== session.modeId) {
          await this.sendRpcRequest(
            'session/set_mode',
            {
              sessionId,
              modeId: input.modeId,
            },
            this.rpcTimeoutMs,
            options?.signal,
          );
          session.modeId = input.modeId;
        }
      } catch (configErr: unknown) {
        this.sessions.delete(sessionId);
        if (this.child !== null && this.initialized) {
          void this.sendRpcRequest('session/close', { sessionId }).catch(() => undefined);
        }
        throw configErr;
      }

      session.updatedAt = this.now();
      this.emitSessionUpdated(session);
      return {
        ok: true,
        session: this.toSessionDetail(session),
      };
    } catch (err: unknown) {
      return {
        ok: false,
        status: 502,
        error: 'acp_error',
        message: err instanceof Error ? err.message : '创建 AGY 会话失败',
      };
    }
  }

  private async ensureSessionLoaded(sessionId: string): Promise<InternalSessionState> {
    const existing = this.sessions.get(sessionId);
    if (existing && existing.loadedInCurrentProcess && this.child !== null && this.initialized) {
      return existing;
    }

    const inFlight = this.loadingSessions.get(sessionId);
    if (inFlight) {
      await inFlight;
      const loaded = this.sessions.get(sessionId);
      if (!loaded) {
        throw new Error('会话不存在');
      }
      return loaded;
    }

    const loadTask = (async () => {
      await this.ensureProcessReady();
      let session = this.sessions.get(sessionId);
      if (!session) {
        // Check session/list once so we get the real cwd & title before session/load
        const rawList = await this.sendRpcRequest('session/list', {});
        const parsedList = AcpSessionListResultSchema.safeParse(rawList);
        if (parsedList.success) {
          const found = parsedList.data.sessions.find((s) => s.sessionId === sessionId);
          if (found) {
            session = this.getOrCreateSessionRecord(found.sessionId, {
              cwd: found.cwd,
              title: found.title || '未命名会话',
              updatedAt: parseTimestampMs(found.updatedAt, this.now()),
            });
          }
        }
      }

      if (!session) {
        throw new Error('未找到指定的 AGY 互动会话');
      }

      const preservedAlwaysAllow = session.alwaysAllowInSession;
      const previousMessages = session.messages;
      session.replayingLoad = true;
      session.messages = [];
      try {
        const rawLoad = await this.sendRpcRequest('session/load', {
          sessionId,
          cwd: session.cwd || this.homeDir,
          mcpServers: [],
        });
        this.applySessionEnvelope(session, rawLoad);
        session.loadedInCurrentProcess = true;
        session.alwaysAllowInSession = preservedAlwaysAllow;
      } catch (err) {
        // Restore previous in-memory transcript on failed session/load so history is never wiped
        session.messages = previousMessages;
        throw err;
      } finally {
        session.replayingLoad = false;
      }
    })();

    this.loadingSessions.set(sessionId, loadTask);
    try {
      await loadTask;
    } finally {
      if (this.loadingSessions.get(sessionId) === loadTask) {
        this.loadingSessions.delete(sessionId);
      }
    }

    const finalSession = this.sessions.get(sessionId);
    if (!finalSession) {
      throw new Error('未找到指定的 AGY 互动会话');
    }
    return finalSession;
  }

  async getSessionDetail(
    sessionId: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<AgyBridgeResult<{ readonly session: AgySessionDetail }>> {
    const trimmed = sessionId.trim();
    if (trimmed.length === 0) {
      return {
        ok: false,
        status: 400,
        error: 'invalid_session_id',
        message: '会话 ID 无效',
      };
    }
    if (options?.signal?.aborted) {
      return {
        ok: false,
        status: 499,
        error: 'request_aborted',
        message: '请求已取消',
      };
    }

    try {
      const session = await this.ensureSessionLoaded(trimmed);
      return {
        ok: true,
        session: this.toSessionDetail(session),
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : '加载 AGY 会话失败';
      const isNotFound = /未找到|not found|不存在/i.test(message);
      return {
        ok: false,
        status: isNotFound ? 404 : 502,
        error: isNotFound ? 'not_found' : 'acp_error',
        message,
      };
    }
  }

  async sendPrompt(
    sessionId: string,
    input: AgyPromptInput,
  ): Promise<AgyBridgeResult<AgyPromptAcceptedData>> {
    const trimmedId = sessionId.trim();
    if (trimmedId.length === 0) {
      return {
        ok: false,
        status: 400,
        error: 'invalid_session_id',
        message: '会话 ID 无效',
      };
    }

    const validatedImages = validateAndNormalizePromptImages(input.images);
    if (!validatedImages.ok) {
      return validatedImages;
    }

    // Synchronous single-session concurrency mutex BEFORE any await (eliminates TOCTOU race)
    const existing = this.sessions.get(trimmedId);
    if (
      this.sessionPromptStarting.has(trimmedId) ||
      (existing !== undefined && existing.activeTurnId !== null) ||
      existing?.status === 'running' ||
      existing?.status === 'waiting_permission'
    ) {
      return {
        ok: false,
        status: 409,
        error: 'session_busy',
        message: '该会话正在运行中，请等待完成或先停止当前任务',
      };
    }

    this.sessionPromptStarting.add(trimmedId);
    let session: InternalSessionState;
    try {
      session = await this.ensureSessionLoaded(trimmedId);
    } catch (err: unknown) {
      this.sessionPromptStarting.delete(trimmedId);
      const message = err instanceof Error ? err.message : '加载 AGY 会话失败';
      const isNotFound = /未找到|not found|不存在/i.test(message);
      return {
        ok: false,
        status: isNotFound ? 404 : 502,
        error: isNotFound ? 'not_found' : 'acp_error',
        message,
      };
    }

    if (
      session.activeTurnId !== null ||
      session.status === 'running' ||
      session.status === 'waiting_permission'
    ) {
      this.sessionPromptStarting.delete(trimmedId);
      return {
        ok: false,
        status: 409,
        error: 'session_busy',
        message: '该会话正在运行中，请等待完成或先停止当前任务',
      };
    }

    const nowMs = this.now();
    const turnId = randomUUID();
    const userText = input.text.trim();

    if (
      userText.length > 0 &&
      (session.messages.length === 0 || session.title.startsWith('新对话'))
    ) {
      session.title = truncateText(userText.replace(/\s+/g, ' '), 80);
    }

    const userMessage: AgyChatMessage = {
      id: randomUUID(),
      role: 'user',
      text: userText,
      thinking: '',
      toolCalls: [],
      imageCount: validatedImages.normalized.length,
      error: null,
      createdAt: nowMs,
      streaming: false,
    };
    const assistantMessage: AgyChatMessage = {
      id: randomUUID(),
      role: 'assistant',
      text: '',
      thinking: '',
      toolCalls: [],
      imageCount: 0,
      error: null,
      createdAt: nowMs,
      streaming: true,
    };

    session.messages.push(userMessage, assistantMessage);
    this.trimSessionMessages(session);
    session.activeTurnId = turnId;
    session.activeAssistantMessageId = assistantMessage.id;
    session.status = 'running';
    session.lastError = null;
    session.updatedAt = nowMs;
    this.sessionPromptStarting.delete(trimmedId);

    this.emitSessionUpdated(session);

    const promptBlocks: Array<Record<string, unknown>> = [];
    if (userText.length > 0) {
      promptBlocks.push({ type: 'text', text: userText });
    }
    for (const img of validatedImages.normalized) {
      promptBlocks.push({
        type: 'image',
        data: img.data,
        mimeType: img.mimeType,
      });
    }

    // Run `session/prompt` asynchronously while streaming updates over SSE
    void this.executePromptTurn(session, turnId, assistantMessage.id, promptBlocks);

    return {
      ok: true,
      sessionId: session.sessionId,
      turnId,
      messageId: assistantMessage.id,
      status: 'running',
    };
  }

  private async executePromptTurn(
    session: InternalSessionState,
    turnId: string,
    assistantMessageId: string,
    promptBlocks: readonly Record<string, unknown>[],
  ): Promise<void> {
    let stopReason = 'end_turn';
    let errorMessage: string | null = null;

    try {
      const rawResult = await this.sendRpcRequest(
        'session/prompt',
        {
          sessionId: session.sessionId,
          prompt: promptBlocks,
        },
        this.promptTimeoutMs,
      );
      const parsed = AcpPromptResultSchema.safeParse(rawResult);
      if (parsed.success) {
        if (parsed.data.stopReason) {
          stopReason = parsed.data.stopReason;
        }
        if (parsed.data.usage) {
          session.usage = parseUsageRecord(parsed.data.usage, session.usage);
        }
      }
    } catch (err: unknown) {
      // If process exit already finalized this turn, avoid emitting duplicate turn_finished
      if (session.activeTurnId !== turnId) {
        return;
      }
      // On timeout or RPC failure while child is still alive, explicitly cancel the ACP turn so
      // stray streaming chunks cannot leak into a subsequent prompt.
      if (this.child !== null && this.initialized) {
        this.sendRpcNotification('session/cancel', { sessionId: session.sessionId });
      }
      stopReason = 'error';
      errorMessage = err instanceof Error ? err.message : 'AGY 执行失败';
    }

    if (session.activeTurnId !== turnId) {
      return;
    }

    // Fail-closed cleanup of any lingering permission requests for this session
    this.failCloseSessionPermissions(session.sessionId, true);

    const finishedAt = this.now();
    const assistantMsg = this.findMessageById(session, assistantMessageId);
    if (assistantMsg) {
      assistantMsg.streaming = false;
      if (errorMessage) {
        assistantMsg.error = errorMessage;
      }
    }

    session.activeTurnId = null;
    session.activeAssistantMessageId = null;
    session.status = errorMessage ? 'error' : 'idle';
    session.lastError = errorMessage;
    session.updatedAt = finishedAt;

    const previewSource = assistantMsg?.text.trim() || errorMessage || '本轮回复已完成';
    this.emit({
      type: 'agy_turn_finished',
      sessionId: session.sessionId,
      sessionTitle: session.title,
      messageId: assistantMsg?.id ?? null,
      stopReason,
      error: errorMessage,
      previewText: truncateText(previewSource.replace(/\s+/g, ' '), 180),
      usage: session.usage ? { ...session.usage } : null,
      activeCount: this.countActiveSessions(),
      waitingPermissionCount: this.countWaitingPermissions(),
      finishedAt,
    });
    this.emitSessionUpdated(session);
  }

  private failCloseSessionPermissions(sessionId: string, sendCancelOutcome: boolean): number {
    let cleared = 0;
    for (const [permId, entry] of Array.from(this.pendingPermissions.entries())) {
      if (entry.sessionId !== sessionId) continue;
      this.pendingPermissions.delete(permId);
      cleared += 1;
      if (sendCancelOutcome) {
        this.sendPermissionReply(entry.rpcId, { outcome: 'cancelled' });
      }
      this.emit({
        type: 'agy_permission_resolved',
        sessionId,
        permissionId: permId,
        decision: 'cancelled',
        waitingPermissionCount: this.countWaitingPermissions(),
      });
    }
    return cleared;
  }

  async cancelSession(
    sessionId: string,
  ): Promise<AgyBridgeResult<{ readonly sessionId: string; readonly cancelled: boolean }>> {
    const trimmed = sessionId.trim();
    if (trimmed.length === 0) {
      return {
        ok: false,
        status: 400,
        error: 'invalid_session_id',
        message: '会话 ID 无效',
      };
    }

    const session = this.sessions.get(trimmed);
    const clearedPerms = this.failCloseSessionPermissions(trimmed, true);
    const notified = this.sendRpcNotification('session/cancel', { sessionId: trimmed });

    if (session) {
      if (session.status === 'waiting_permission') {
        session.status = session.activeTurnId !== null ? 'running' : 'idle';
      }
      session.updatedAt = this.now();
      this.emitSessionUpdated(session);
    }

    return {
      ok: true,
      sessionId: trimmed,
      cancelled: notified || clearedPerms > 0,
    };
  }

  async closeSession(
    sessionId: string,
  ): Promise<AgyBridgeResult<{ readonly sessionId: string }>> {
    const trimmed = sessionId.trim();
    if (trimmed.length === 0) {
      return {
        ok: false,
        status: 400,
        error: 'invalid_session_id',
        message: '会话 ID 无效',
      };
    }

    this.markSessionTombstoned(trimmed);
    this.cachedWorkspaces = null;
    this.failCloseSessionPermissions(trimmed, true);
    const session = this.sessions.get(trimmed);
    const wasActive =
      session !== undefined &&
      (session.activeTurnId !== null ||
        session.status === 'running' ||
        session.status === 'waiting_permission');
    if (session) {
      if (wasActive) {
        this.sendRpcNotification('session/cancel', { sessionId: trimmed });
      }
      session.activeTurnId = null;
      session.activeAssistantMessageId = null;
      session.status = 'idle';
      session.updatedAt = this.now();
      const closedSummary = this.toSessionSummary(session);
      this.sessions.delete(trimmed);
      this.emit({
        type: 'agy_session_updated',
        session: closedSummary,
        usage: session.usage ? { ...session.usage } : null,
        activeCount: this.countActiveSessions(),
        waitingPermissionCount: this.countWaitingPermissions(),
      });
    }

    if (this.child !== null && this.initialized) {
      await this.sendRpcRequest('session/close', { sessionId: trimmed }).catch(() => undefined);
    }

    return { ok: true, sessionId: trimmed };
  }

  async updateSessionConfig(
    sessionId: string,
    input: AgySessionConfigInput,
    options?: { readonly signal?: AbortSignal },
  ): Promise<AgyBridgeResult<AgyConfigUpdatedData>> {
    const trimmed = sessionId.trim();
    if (trimmed.length === 0) {
      return {
        ok: false,
        status: 400,
        error: 'invalid_session_id',
        message: '会话 ID 无效',
      };
    }

    let session: InternalSessionState;
    try {
      session = await this.ensureSessionLoaded(trimmed);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : '加载 AGY 会话失败';
      const isNotFound = /未找到|not found|不存在/i.test(message);
      return {
        ok: false,
        status: isNotFound ? 404 : 502,
        error: isNotFound ? 'not_found' : 'acp_error',
        message,
      };
    }

    try {
      if (input.modelId !== undefined) {
        await this.sendRpcRequest(
          'session/set_model',
          {
            sessionId: trimmed,
            modelId: input.modelId,
          },
          this.rpcTimeoutMs,
          options?.signal,
        );
        const latestForModel = this.sessions.get(trimmed);
        if (latestForModel) {
          latestForModel.modelId = input.modelId;
        }
      }

      if (input.modeId !== undefined) {
        await this.sendRpcRequest(
          'session/set_mode',
          {
            sessionId: trimmed,
            modeId: input.modeId,
          },
          this.rpcTimeoutMs,
          options?.signal,
        );
        const latestForMode = this.sessions.get(trimmed);
        if (latestForMode) {
          latestForMode.modeId = input.modeId;
        }
      }

      const latestSession = this.sessions.get(trimmed);
      if (!latestSession) {
        return {
          ok: false,
          status: 404,
          error: 'not_found',
          message: '会话已关闭',
        };
      }

      if (input.alwaysAllowInSession !== undefined) {
        latestSession.alwaysAllowInSession = input.alwaysAllowInSession;
        if (input.alwaysAllowInSession) {
          this.autoApproveQueuedPermissionsForSession(trimmed, 'allow_session');
        }
      }

      latestSession.updatedAt = this.now();
      this.emitSessionUpdated(latestSession);

      return {
        ok: true,
        sessionId: trimmed,
        modelId: latestSession.modelId,
        modeId: latestSession.modeId,
        alwaysAllowInSession: latestSession.alwaysAllowInSession,
      };
    } catch (err: unknown) {
      return {
        ok: false,
        status: 502,
        error: 'acp_error',
        message: err instanceof Error ? err.message : '更新会话配置失败',
      };
    }
  }

  private autoApproveQueuedPermissionsForSession(
    sessionId: string,
    decision: 'allow_session' | 'switch_auto',
  ): void {
    for (const [permId, entry] of Array.from(this.pendingPermissions.entries())) {
      if (entry.sessionId !== sessionId) continue;
      const optionId = choosePermissionOptionId(entry.options, 'allow');
      if (optionId === null) continue;
      this.pendingPermissions.delete(permId);
      this.sendPermissionReply(entry.rpcId, {
        outcome: 'selected',
        optionId,
      });
      this.emit({
        type: 'agy_permission_resolved',
        sessionId,
        permissionId: permId,
        decision,
        waitingPermissionCount: this.countWaitingPermissions(),
      });
    }
    const session = this.sessions.get(sessionId);
    if (session && this.countSessionPendingPermissions(sessionId) === 0) {
      if (session.status === 'waiting_permission') {
        session.status = session.activeTurnId !== null ? 'running' : 'idle';
      }
    }
  }

  async respondPermission(
    sessionId: string,
    permissionId: string,
    decision: AgyPermissionDecision,
    options?: { readonly signal?: AbortSignal },
  ): Promise<AgyBridgeResult<AgyPermissionRespondedData>> {
    const trimmedSessionId = sessionId.trim();
    const trimmedPermId = permissionId.trim();

    // Atomic single-use pop BEFORE any await or I/O so duplicate taps can never double-reply
    const entry = this.pendingPermissions.get(trimmedPermId);
    if (!entry || entry.sessionId !== trimmedSessionId) {
      return {
        ok: false,
        status: 404,
        error: 'permission_not_found',
        message: '审批请求不存在或已被处理',
      };
    }

    const chosenOptionId = choosePermissionOptionId(
      entry.options,
      decision === 'deny' ? 'deny' : 'allow',
    );
    if (chosenOptionId === null && decision !== 'deny') {
      return {
        ok: false,
        status: 400,
        error: 'no_matching_option',
        message: '审批请求缺少匹配的选项',
      };
    }

    // Pop atomically now that decision outcome is verified
    this.pendingPermissions.delete(trimmedPermId);

    const session = this.sessions.get(trimmedSessionId);
    const replied =
      chosenOptionId !== null
        ? this.sendPermissionReply(entry.rpcId, {
            outcome: 'selected',
            optionId: chosenOptionId,
          })
        : this.sendPermissionReply(entry.rpcId, {
            outcome: 'cancelled',
          });
    if (!replied) {
      this.emit({
        type: 'agy_permission_resolved',
        sessionId: trimmedSessionId,
        permissionId: trimmedPermId,
        decision: 'cancelled',
        waitingPermissionCount: this.countWaitingPermissions(),
      });
      return {
        ok: false,
        status: 503,
        error: 'acp_unavailable',
        message: 'AGY 后台进程已断开，审批未能送达',
      };
    }

    if (decision === 'allow_session' && session) {
      session.alwaysAllowInSession = true;
    }

    this.emit({
      type: 'agy_permission_resolved',
      sessionId: trimmedSessionId,
      permissionId: trimmedPermId,
      decision,
      waitingPermissionCount: this.countWaitingPermissions(),
    });

    if (decision === 'allow_session') {
      this.autoApproveQueuedPermissionsForSession(trimmedSessionId, 'allow_session');
    }

    if (decision === 'switch_auto') {
      try {
        await this.sendRpcRequest(
          'session/set_mode',
          {
            sessionId: trimmedSessionId,
            modeId: 'auto',
          },
          this.rpcTimeoutMs,
          options?.signal,
        );
        const latestAfterMode = this.sessions.get(trimmedSessionId);
        if (latestAfterMode) {
          latestAfterMode.modeId = 'auto';
        }
        this.autoApproveQueuedPermissionsForSession(trimmedSessionId, 'switch_auto');
      } catch {
        // Permission was already approved; keep truthful modeId if set_mode failed
      }
    }

    const latestSession = this.sessions.get(trimmedSessionId);
    if (latestSession) {
      if (this.countSessionPendingPermissions(trimmedSessionId) === 0) {
        latestSession.status = latestSession.activeTurnId !== null ? 'running' : 'idle';
      }
      latestSession.updatedAt = this.now();
      this.emitSessionUpdated(latestSession);
    }

    return {
      ok: true,
      sessionId: trimmedSessionId,
      permissionId: trimmedPermId,
      decision,
      modeId: latestSession?.modeId ?? null,
      alwaysAllowInSession: latestSession?.alwaysAllowInSession ?? false,
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const proc = this.child;
    if (proc) {
      this.failCloseAllPermissionsOnDispose();
      this.killProcess(proc);
      this.handleProcessExit(proc, 'Spacefold Desk 正在退出');
    } else {
      this.failCloseAllPermissionsOnDispose();
    }
  }

  private failCloseAllPermissionsOnDispose(): void {
    for (const [permId, entry] of Array.from(this.pendingPermissions.entries())) {
      this.pendingPermissions.delete(permId);
      this.sendPermissionReply(entry.rpcId, { outcome: 'cancelled' });
      this.emit({
        type: 'agy_permission_resolved',
        sessionId: entry.sessionId,
        permissionId: permId,
        decision: 'cancelled',
        waitingPermissionCount: this.countWaitingPermissions(),
      });
    }
  }
}
