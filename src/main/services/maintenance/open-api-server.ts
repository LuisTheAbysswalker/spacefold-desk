import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import {
  DEFAULT_MAINTENANCE_OPEN_API_PORT,
  MaintenanceCategorySchema,
  MaintenanceDeepAuditLensSchema,
  MaintenanceIdSchema,
  MaintenanceImportDedupModeSchema,
  MaintenanceIsoDateSchema,
  MaintenanceItemStatusSchema,
  MaintenancePatchItemBodySchema,
  MaintenancePrioritySchema,
  MaintenanceSourceKindSchema,
  MaintenanceStandupFormatSchema,
  MaintenanceSyncModeSchema,
  type MaintenanceAntigravityMcpState,
  type MaintenanceItem,
  type MaintenanceOpenApiStatus,
  type MaintenanceProject,
  type MaintenancePushEvent,
  type MaintenanceTriggerSyncResult,
} from '../../../shared/maintenance-types';
import { resolveCliBinaryPath } from '../env-utils';
import type { SafeStorageLike } from '../preferences';
import { isPathInsideRoot } from '../safe-file-preview';
import type { MaintenanceStore } from './store';

const OPEN_API_TOKEN_FILENAME = 'maintenance-open-api-token.enc';
const OPEN_API_ENABLED_SETTING_KEY = 'open_api_enabled';
const DEFAULT_MAX_BODY_BYTES = 256 * 1024;
const MAX_INGEST_BODY_BYTES = 2 * 1024 * 1024;
const MAX_PORT_FALLBACK_ATTEMPTS = 10;
const MAX_MCP_BATCH_SIZE = 20;
const MCP_SERVER_CONFIG_KEY = 'spacefold-maintenance';
const MCP_SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-03-26', '2024-11-05']);
const MCP_DEFAULT_PROTOCOL_VERSION = '2025-03-26';
const ALLOWED_LIST_STATUS_FILTERS = new Set([
  'open',
  'all',
  'suspected_fixed',
  'backlog',
  'today',
  'in_progress',
  'done',
  'ignored',
]);

const FORBIDDEN_PROXY_HEADERS = [
  'x-forwarded-for',
  'forwarded',
  'x-real-ip',
  'cf-connecting-ip',
  'x-forwarded-host',
  'x-forwarded-proto',
  'true-client-ip',
] as const;

const FORBIDDEN_BROWSER_HEADERS = [
  'origin',
  'sec-fetch-site',
] as const;

const StoredTokenRecordSchema = z.object({
  version: z.literal(1),
  mode: z.enum(['safeStorage', 'plain-fallback']),
  data: z.string().min(1),
});

const DiscoveryFileSchema = z.object({
  version: z.literal(1),
  url: z.string(),
  mcpUrl: z.string(),
  port: z.number().int(),
  token: z.string(),
  pid: z.number().int(),
  updatedAt: z.string(),
});

const OpenApiIngestBodySchema = z.object({
  projectId: MaintenanceIdSchema.optional(),
  projectSlug: z.string().trim().min(1).max(64).optional(),
  repoPath: z.string().trim().min(1).max(2048).optional(),
  projectName: z.string().trim().min(1).max(120).optional(),
  items: z.array(z.unknown()).optional(),
  findings: z.array(z.unknown()).optional(),
  issues: z.array(z.unknown()).optional(),
  item: z.record(z.string(), z.unknown()).optional(),
  // Also allow flat single-item fields directly at top level
  title: z.string().trim().min(1).max(240).optional(),
  name: z.string().trim().min(1).max(240).optional(),
  summary: z.string().max(4000).optional(),
  description: z.string().max(4000).optional(),
  standupLine: z.string().max(500).optional(),
  standup: z.string().max(500).optional(),
  category: z.string().optional(),
  priority: z.string().optional(),
  effort: z.string().optional(),
  status: z.string().optional(),
  files: z.union([z.array(z.string()), z.string()]).optional(),
  tags: z.array(z.string()).optional(),
  fingerprint: z.string().trim().min(1).max(128).optional(),
  externalIssueKey: z.string().trim().max(64).nullable().optional(),
  externalIssueUrl: z.string().trim().max(2048).nullable().optional(),
  prUrl: z.string().trim().max(2048).nullable().optional(),
  notes: z.string().max(4000).nullable().optional(),
  dedupMode: MaintenanceImportDedupModeSchema.optional(),
  dryRun: z.boolean().optional(),
  addToToday: z.boolean().optional(),
  verifyFiles: z.boolean().optional(),
  sourceKind: MaintenanceSourceKindSchema.optional(),
});

const OpenApiPatchBodySchema = MaintenancePatchItemBodySchema.extend({
  appendNotes: z.string().trim().min(1).max(2000).optional(),
});

const OpenApiSyncBodySchema = z.object({
  projectId: MaintenanceIdSchema.optional(),
  projectSlug: z.string().trim().min(1).max(64).optional(),
  repoPath: z.string().trim().min(1).max(2048).optional(),
  projectName: z.string().trim().min(1).max(120).optional(),
  mode: MaintenanceSyncModeSchema.default('incremental'),
  auditLens: MaintenanceDeepAuditLensSchema.optional(),
  focusOverride: z.string().trim().max(2000).optional(),
});

const JsonRpcRequestSchema = z.object({
  jsonrpc: z.literal('2.0'),
  id: z.union([z.string(), z.number(), z.null()]).optional(),
  method: z.string().min(1),
  params: z.unknown().optional(),
});

const McpToolsCallParamsSchema = z.object({
  name: z.string().min(1),
  arguments: z.record(z.string(), z.unknown()).optional(),
});

export function defaultOpenApiDiscoveryPath(home: string = homedir()): string {
  return join(home, '.config', 'spacefold-desk', 'maintenance-api.json');
}

export function defaultAntigravityMcpConfigPath(home: string = homedir()): string {
  const primary = join(home, '.gemini', 'config', 'mcp_config.json');
  if (existsSync(primary)) {
    return primary;
  }
  const alt = join(home, '.gemini', 'antigravity', 'mcp_config.json');
  if (existsSync(alt)) {
    return alt;
  }
  return primary;
}

export function resolveNodeExecutablePath(
  home: string = homedir(),
  fileExists: (path: string) => boolean = existsSync,
): string {
  const standard = resolveCliBinaryPath('node', home, fileExists);
  if (standard !== 'node') {
    return standard;
  }
  const extraCandidates = [
    join(home, '.volta', 'bin', 'node'),
    join(home, '.nvm', 'current', 'bin', 'node'),
    join(home, '.fnm', 'current', 'bin', 'node'),
  ];
  for (const candidate of extraCandidates) {
    if (fileExists(candidate)) {
      return candidate;
    }
  }
  const pathDirs = (process.env.PATH ?? '').split(':').filter((p) => p.length > 0);
  for (const dir of pathDirs) {
    const candidate = join(dir, 'node');
    if (fileExists(candidate)) {
      return candidate;
    }
  }
  return 'node';
}

export function resolveMaintenanceMcpBridgeScriptPath(
  appRoot: string,
  resourcesPath?: string,
): string | null {
  const candidates = [
    ...(resourcesPath ? [join(resourcesPath, 'scripts', 'maintenance-mcp-bridge.mjs')] : []),
    join(appRoot, 'scripts', 'maintenance-mcp-bridge.mjs'),
    join(process.cwd(), 'scripts', 'maintenance-mcp-bridge.mjs'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function maskOpenApiToken(token: string | null): string | null {
  if (!token || token.length < 10) return null;
  return `${token.slice(0, 6)}••••••${token.slice(-4)}`;
}

function sha256Buffer(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest();
}

function isLoopbackRemoteAddress(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) return false;
  const normalized = remoteAddress.trim().toLowerCase();
  return (
    normalized === '127.0.0.1' ||
    normalized === '::ffff:127.0.0.1' ||
    normalized === '::1'
  );
}

export function isAllowedOpenApiHostHeader(
  rawHost: string | undefined,
  boundPort: number,
): boolean {
  if (!rawHost) return false;
  const trimmed = rawHost.trim().toLowerCase();
  if (trimmed.length === 0 || /[\s/\\@?#]/.test(trimmed)) return false;
  return (
    trimmed === `127.0.0.1:${boundPort}` ||
    trimmed === `localhost:${boundPort}` ||
    trimmed === `[::1]:${boundPort}`
  );
}

function hasForbiddenHeader(
  headers: IncomingMessage['headers'],
  names: readonly string[],
): string | null {
  for (const name of names) {
    if (headers[name] !== undefined) {
      return name;
    }
  }
  return null;
}

function hasTailscaleProxyHeader(headers: IncomingMessage['headers']): string | null {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase().startsWith('tailscale-')) {
      return key;
    }
  }
  return null;
}

function extractBearerToken(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  const match = /^Bearer\s+([^\s]+)$/i.exec(authHeader.trim());
  return match?.[1] ?? null;
}

function generateOpenApiToken(): string {
  return `sfm_${randomBytes(24).toString('hex')}`;
}

function isNodeErrno(err: unknown): err is NodeJS.ErrnoException {
  return typeof err === 'object' && err !== null && 'code' in err;
}

function stripLineFragment(rawFilePath: string): string {
  let cleaned = rawFilePath.trim();
  const hashIdx = cleaned.indexOf('#');
  if (hashIdx !== -1) {
    cleaned = cleaned.slice(0, hashIdx);
  }
  cleaned = cleaned.replace(/:\d+(?::\d+)?$/, '');
  return cleaned.trim();
}

export interface MaintenanceOpenApiSyncTriggerLike {
  triggerSync(
    projectId: string,
    mode: 'incremental' | 'verify_only' | 'deep',
    options?: {
      readonly focusOverride?: string | null;
      readonly auditLens?: 'balanced' | 'defects' | 'enhancements';
    },
  ): MaintenanceTriggerSyncResult;
}

export interface MaintenanceOpenApiServerOptions {
  readonly store: MaintenanceStore;
  readonly syncService?: MaintenanceOpenApiSyncTriggerLike | null;
  readonly userDataPath: string;
  readonly safeStorage?: SafeStorageLike;
  readonly preferredPort?: number;
  readonly discoveryFilePath?: string;
  readonly mcpBridgeScriptPath?: string | null;
  readonly nodeExecutablePath?: string;
  readonly antigravityMcpConfigPath?: string | null;
  readonly onMutation?: (event: MaintenancePushEvent) => void;
  readonly onP0Discovered?: (
    project: MaintenanceProject,
    p0Items: readonly MaintenanceItem[],
  ) => void;
  readonly now?: () => Date;
}

const MCP_TOOL_DEFINITIONS = [
  {
    name: 'maintenance_list_projects',
    description:
      'List all Git repositories registered in Spacefold Maintenance Board (id, slug, name, repoPath, defaultBranch, and backlog/today/p0 counts).',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: 'maintenance_list_items',
    description:
      'List or search existing maintenance items for a repository (open, backlog, today, in_progress, done, ignored, or suspected_fixed). Call this before ingesting new issues to inspect already-tracked or resolved work.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Project ID (optional if repoPath or projectSlug is given)' },
        projectSlug: { type: 'string', description: 'Project slug (optional)' },
        projectName: { type: 'string', description: 'Exact project display name (optional)' },
        repoPath: {
          type: 'string',
          description: 'Local repository path, subdirectory, or linked Git worktree inside the repository (auto-matched)',
        },
        status: {
          type: 'string',
          enum: ['open', 'backlog', 'today', 'in_progress', 'done', 'ignored', 'suspected_fixed', 'all'],
          description: 'Filter by item status (default: open)',
        },
        priority: { type: 'string', enum: ['P0', 'P1', 'P2'] },
        category: {
          type: 'string',
          enum: ['security', 'cost', 'feature', 'performance', 'reliability', 'structure', 'bug'],
        },
        q: { type: 'string', description: 'Case-insensitive substring search across title, standupLine, summary, files, tags' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Max items to return (default: 50)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'maintenance_get_item',
    description:
      'Fetch full details of a single maintenance item by ID (including summary, standupLine, files, notes, conflictNote, resolutionCommit, and prUrl). Useful when executing or closing a handed-off task.',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'Maintenance item ID (e.g. item_...)' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'maintenance_ingest_issues',
    description:
      'Incrementally push one or more discovered engineering issues or feature enhancements into Spacefold Maintenance Board with fingerprint + semantic deduplication. Never overwrites done/ignored/today/in_progress items or user-polished standupLine. Always provide a concise product/user-value standupLine (15-30 chars, zero code symbols or filenames) alongside technical title and Markdown summary.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: 'Target project ID' },
        projectSlug: { type: 'string', description: 'Target project slug' },
        projectName: { type: 'string', description: 'Target exact project display name' },
        repoPath: {
          type: 'string',
          description: 'Target local repository path, subdirectory, or linked Git worktree (auto-matched to registered project)',
        },
        items: {
          type: 'array',
          minItems: 1,
          description: 'Array of discovered issues/enhancements to incrementally upsert',
          items: {
            type: 'object',
            required: ['title'],
            properties: {
              title: { type: 'string', description: 'Concise technical title for engineers/agents' },
              standupLine: {
                type: 'string',
                description:
                  'Product/user-value 1-line subtitle (15-30 chars, NO function names, identifiers, or filenames)',
              },
              summary: {
                type: 'string',
                description: 'Scannable Markdown bullets: 现状与证据 / 缺口或风险 / 建议方案',
              },
              category: {
                type: 'string',
                enum: ['security', 'cost', 'feature', 'performance', 'reliability', 'structure', 'bug'],
              },
              priority: { type: 'string', enum: ['P0', 'P1', 'P2'] },
              effort: { type: 'string', enum: ['S', 'M', 'L'] },
              files: {
                type: 'array',
                items: { type: 'string' },
                description: 'Verified relative file paths inside the repository',
              },
              tags: { type: 'array', items: { type: 'string' } },
              externalIssueKey: { type: 'string' },
              externalIssueUrl: { type: 'string' },
              prUrl: { type: 'string' },
              notes: { type: 'string' },
            },
          },
        },
        dedupMode: {
          type: 'string',
          enum: ['semantic', 'fingerprint', 'off'],
          description: 'Deduplication mode (default: semantic)',
        },
        verifyFiles: {
          type: 'boolean',
          description: 'When true, verify cited files exist inside repoPath and strip fabricated paths',
        },
        addToToday: {
          type: 'boolean',
          description: 'When true, schedule newly added items directly into Today',
        },
        dryRun: {
          type: 'boolean',
          description: 'When true, preview add/update/skip counts without writing to SQLite',
        },
      },
      required: ['items'],
      additionalProperties: false,
    },
  },
  {
    name: 'maintenance_update_item',
    description:
      'Update an existing maintenance item (e.g. move to in_progress when starting work, mark done with resolutionCommit/prUrl/resolutionNote when fixed, polish standupLine, or append notes).',
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string', description: 'Maintenance item ID (e.g. item_...)' },
        status: { type: 'string', enum: ['backlog', 'today', 'in_progress', 'done', 'ignored'] },
        priority: { type: 'string', enum: ['P0', 'P1', 'P2'] },
        effort: { type: 'string', enum: ['S', 'M', 'L'] },
        category: {
          type: 'string',
          enum: ['security', 'cost', 'feature', 'performance', 'reliability', 'structure', 'bug'],
        },
        title: { type: 'string' },
        standupLine: { type: 'string' },
        summary: { type: 'string' },
        files: { type: 'array', items: { type: 'string' } },
        tags: { type: 'array', items: { type: 'string' } },
        resolutionCommit: { type: ['string', 'null'] },
        resolutionNote: { type: ['string', 'null'] },
        resolutionHint: { type: ['string', 'null'], enum: ['suspected_fixed', null] },
        conflictNote: { type: ['string', 'null'] },
        prUrl: { type: ['string', 'null'] },
        externalIssueKey: { type: ['string', 'null'] },
        externalIssueUrl: { type: ['string', 'null'] },
        notes: { type: ['string', 'null'] },
        appendNotes: { type: 'string', description: 'Append a timestamped/newline note instead of replacing notes' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'maintenance_get_standup',
    description:
      'Generate formatted standup report text (compact, detailed, or markdown) for today or a specified YYYY-MM-DD date.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        projectSlug: { type: 'string' },
        projectName: { type: 'string' },
        repoPath: { type: 'string' },
        format: { type: 'string', enum: ['compact', 'detailed', 'markdown'] },
        todayDate: { type: 'string', description: 'Optional YYYY-MM-DD date' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'maintenance_trigger_sync',
    description:
      'Trigger read-only git fetch, suspected-fixed verification, tracker conflict scan, and optional AI review for a registered repository.',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string' },
        projectSlug: { type: 'string' },
        projectName: { type: 'string' },
        repoPath: { type: 'string' },
        mode: { type: 'string', enum: ['incremental', 'verify_only', 'deep'] },
        auditLens: { type: 'string', enum: ['balanced', 'defects', 'enhancements'] },
        focusOverride: { type: 'string' },
      },
      additionalProperties: false,
    },
  },
] as const;

const MCP_SERVER_INSTRUCTIONS = [
  'Spacefold Maintenance Board MCP Server: sync discovered code issues/enhancements incrementally and close the loop on resolved tasks.',
  '1. Identify the target repo by passing `repoPath` (current workspace directory or subdirectory), `projectSlug`, or `projectId`.',
  '2. Prefer calling `maintenance_list_items` first when doing a broad scan so you avoid repeating tracked/done/ignored items.',
  '3. When calling `maintenance_ingest_issues`, always provide both a technical `title` AND a product/user-value `standupLine` (15-30 chars, zero code symbols/filenames).',
  '4. When finishing a task handed off from Maintenance Board, call `maintenance_update_item` with `status: "done"`, `resolutionCommit`, and `prUrl` / `resolutionNote`.',
].join('\n');

/**
 * Local loopback-only HTTP Open API + Streamable HTTP MCP server for Spacefold Maintenance Board.
 * Hardened against browser CSRF, DNS rebinding, and reverse-proxy/tunnel forwarding.
 */
export class MaintenanceOpenApiServer {
  private readonly store: MaintenanceStore;
  private readonly syncService: MaintenanceOpenApiSyncTriggerLike | null;
  private readonly tokenFilePath: string;
  private readonly discoveryFilePath: string;
  private readonly mcpBridgeScriptPath: string | null;
  private readonly nodeExecutablePath: string;
  private readonly antigravityMcpConfigPath: string | null;
  private readonly safeStorage?: SafeStorageLike;
  private readonly preferredPort: number;
  private readonly onMutation?: (event: MaintenancePushEvent) => void;
  private readonly onP0Discovered?: (
    project: MaintenanceProject,
    p0Items: readonly MaintenanceItem[],
  ) => void;
  private readonly nowFn: () => Date;

  private server: Server | null = null;
  private enabled = true;
  private running = false;
  private boundPort: number;
  private token: string | null = null;
  private lastError: string | null = null;
  private lifecycleQueue: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(options: MaintenanceOpenApiServerOptions) {
    this.store = options.store;
    this.syncService = options.syncService ?? null;
    this.tokenFilePath = join(options.userDataPath, OPEN_API_TOKEN_FILENAME);
    this.discoveryFilePath = options.discoveryFilePath ?? defaultOpenApiDiscoveryPath();
    this.mcpBridgeScriptPath = options.mcpBridgeScriptPath ?? null;
    this.nodeExecutablePath = options.nodeExecutablePath ?? resolveNodeExecutablePath();
    this.antigravityMcpConfigPath =
      options.antigravityMcpConfigPath !== undefined
        ? options.antigravityMcpConfigPath
        : defaultAntigravityMcpConfigPath();
    this.safeStorage = options.safeStorage;
    this.preferredPort = options.preferredPort ?? DEFAULT_MAINTENANCE_OPEN_API_PORT;
    this.boundPort = this.preferredPort;
    this.onMutation = options.onMutation;
    this.onP0Discovered = options.onP0Discovered;
    this.nowFn = options.now ?? (() => new Date());

    const persistedEnabled = this.store.getSetting(OPEN_API_ENABLED_SETTING_KEY);
    if (persistedEnabled === '0' || persistedEnabled === 'false') {
      this.enabled = false;
    } else {
      this.enabled = true;
    }
  }

  private inspectAntigravityMcpConfig(): {
    readonly configPath: string | null;
    readonly state: MaintenanceAntigravityMcpState;
    readonly error: string | null;
  } {
    const configPath = this.antigravityMcpConfigPath;
    if (!configPath) {
      return { configPath: null, state: 'not_installed', error: null };
    }
    if (!existsSync(configPath)) {
      return { configPath, state: 'not_installed', error: null };
    }
    try {
      const raw = readFileSync(configPath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return {
          configPath,
          state: 'config_error',
          error: 'Antigravity MCP 配置文件根节点不是 JSON 对象',
        };
      }
      const root = parsed as Record<string, unknown>;
      if (root.mcpServers === undefined) {
        return { configPath, state: 'not_installed', error: null };
      }
      if (
        typeof root.mcpServers !== 'object' ||
        root.mcpServers === null ||
        Array.isArray(root.mcpServers)
      ) {
        return {
          configPath,
          state: 'config_error',
          error: 'Antigravity MCP 配置文件中 mcpServers 字段格式无效',
        };
      }
      const servers = root.mcpServers as Record<string, unknown>;
      const entry = servers[MCP_SERVER_CONFIG_KEY];
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        return { configPath, state: 'not_installed', error: null };
      }
      const rec = entry as Record<string, unknown>;
      const expectedScript = this.mcpBridgeScriptPath;
      const actualCommand = typeof rec.command === 'string' ? rec.command.trim() : '';
      const actualArgs = Array.isArray(rec.args) ? rec.args : [];
      const matchesScript = expectedScript !== null && actualArgs[0] === expectedScript;
      const matchesCommand = actualCommand === this.nodeExecutablePath;
      return {
        configPath,
        state: matchesScript && matchesCommand ? 'installed' : 'outdated',
        error: null,
      };
    } catch {
      return {
        configPath,
        state: 'config_error',
        error: 'Antigravity MCP 配置文件不是合法 JSON，为保护现有配置已跳过自动写入',
      };
    }
  }

  getStatus(): MaintenanceOpenApiStatus {
    const baseUrl = this.running ? `http://127.0.0.1:${this.boundPort}` : null;
    const agyMcp = this.inspectAntigravityMcpConfig();
    return {
      enabled: this.enabled,
      running: this.running,
      host: '127.0.0.1',
      port: this.boundPort,
      baseUrl,
      mcpUrl: baseUrl ? `${baseUrl}/mcp` : null,
      token: this.token,
      tokenMasked: maskOpenApiToken(this.token),
      discoveryFilePath: this.discoveryFilePath,
      mcpBridgeScriptPath: this.mcpBridgeScriptPath,
      nodeExecutablePath: this.nodeExecutablePath,
      antigravityMcpConfigPath: agyMcp.configPath,
      antigravityMcpState: agyMcp.state,
      antigravityMcpError: agyMcp.error,
      error: this.lastError,
    };
  }

  async syncAntigravityMcp(action: 'install' | 'uninstall'): Promise<MaintenanceOpenApiStatus> {
    return this.enqueue(async () => {
      if (this.disposed) return this.getStatus();
      const configPath = this.antigravityMcpConfigPath;
      if (!configPath) {
        throw new Error('未配置 Antigravity MCP 配置文件路径');
      }
      if (action === 'install' && !this.mcpBridgeScriptPath) {
        throw new Error('未找到本地 MCP 桥接脚本（maintenance-mcp-bridge.mjs）');
      }

      let root: Record<string, unknown> = {};
      let existingMode = 0o600;
      const fileExists = existsSync(configPath);
      if (fileExists) {
        const info = await stat(configPath).catch(() => null);
        if (info) {
          existingMode = info.mode & 0o777;
        }
        const raw = await readFile(configPath, 'utf8');
        let parsed: unknown;
        try {
          parsed = JSON.parse(raw);
        } catch {
          throw new Error(
            '现有 Antigravity mcp_config.json 不是合法 JSON，为避免覆盖原有配置已取消写入',
          );
        }
        if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
          throw new Error('现有 Antigravity mcp_config.json 根节点不是 JSON 对象，已取消写入');
        }
        root = { ...(parsed as Record<string, unknown>) };
      } else if (action === 'uninstall') {
        return this.getStatus();
      }

      if (
        root.mcpServers !== undefined &&
        (typeof root.mcpServers !== 'object' ||
          root.mcpServers === null ||
          Array.isArray(root.mcpServers))
      ) {
        throw new Error('现有 Antigravity mcp_config.json 中 mcpServers 格式无效，已取消写入');
      }

      const servers: Record<string, unknown> =
        root.mcpServers && typeof root.mcpServers === 'object'
          ? { ...(root.mcpServers as Record<string, unknown>) }
          : {};

      if (action === 'install') {
        servers[MCP_SERVER_CONFIG_KEY] = {
          command: this.nodeExecutablePath,
          args: [this.mcpBridgeScriptPath!],
        };
      } else {
        delete servers[MCP_SERVER_CONFIG_KEY];
      }

      const nextRoot: Record<string, unknown> = {
        ...root,
        mcpServers: servers,
      };

      const dir = dirname(configPath);
      await mkdir(dir, { recursive: true });
      const tmpPath = `${configPath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
      try {
        await writeFile(tmpPath, `${JSON.stringify(nextRoot, null, 2)}\n`, {
          encoding: 'utf8',
          mode: existingMode,
        });
        await chmod(tmpPath, existingMode).catch(() => undefined);
        await rename(tmpPath, configPath);
      } catch (err: unknown) {
        await unlink(tmpPath).catch(() => undefined);
        throw err;
      }
      return this.getStatus();
    });
  }

  async startIfEnabled(): Promise<MaintenanceOpenApiStatus> {
    return this.enqueue(async () => {
      if (this.disposed) return this.getStatus();
      if (!this.enabled) {
        // When disabled, only hydrate an already-stored token silently without generating/writing
        if (!this.token) {
          this.token = await this.readStoredToken();
        }
        return this.getStatus();
      }
      await this.ensureTokenLoaded();
      await this.startServerInternal();
      return this.getStatus();
    });
  }

  async setEnabled(enabled: boolean): Promise<MaintenanceOpenApiStatus> {
    return this.enqueue(async () => {
      if (this.disposed) return this.getStatus();
      this.enabled = enabled;
      this.store.setSetting(OPEN_API_ENABLED_SETTING_KEY, enabled ? '1' : '0');
      if (enabled) {
        await this.ensureTokenLoaded();
        await this.startServerInternal();
      } else {
        await this.stopServerInternal();
      }
      return this.getStatus();
    });
  }

  async rotateToken(): Promise<MaintenanceOpenApiStatus> {
    return this.enqueue(async () => {
      if (this.disposed) return this.getStatus();
      const nextToken = generateOpenApiToken();
      await this.persistToken(nextToken);
      this.token = nextToken;
      if (this.running) {
        await this.writeDiscoveryFile();
      }
      return this.getStatus();
    });
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await this.enqueue(async () => {
      await this.stopServerInternal();
    });
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.lifecycleQueue.then(fn, fn);
    this.lifecycleQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async ensureTokenLoaded(): Promise<string> {
    if (this.token) return this.token;
    const loaded = await this.readStoredToken();
    if (loaded) {
      this.token = loaded;
      return loaded;
    }
    const generated = generateOpenApiToken();
    try {
      await this.persistToken(generated);
    } catch (err: unknown) {
      this.lastError = err instanceof Error ? err.message : '初始化开放接口 Token 失败';
      throw err;
    }
    this.token = generated;
    return generated;
  }

  private async readStoredToken(): Promise<string | null> {
    let raw: string;
    try {
      raw = await readFile(this.tokenFilePath, 'utf8');
    } catch {
      return null;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      return null;
    }
    const parsed = StoredTokenRecordSchema.safeParse(parsedJson);
    if (!parsed.success) return null;
    const buf = Buffer.from(parsed.data.data, 'base64');
    if (buf.length === 0) return null;
    try {
      if (parsed.data.mode === 'safeStorage') {
        if (!this.safeStorage || !this.safeStorage.isEncryptionAvailable()) {
          return null;
        }
        const plain = this.safeStorage.decryptString(buf).trim();
        return plain.length > 0 ? plain : null;
      }
      const plain = buf.toString('utf8').trim();
      return plain.length > 0 ? plain : null;
    } catch {
      return null;
    }
  }

  private async persistToken(token: string): Promise<void> {
    let record:
      | { version: 1; mode: 'safeStorage'; data: string }
      | { version: 1; mode: 'plain-fallback'; data: string };

    if (this.safeStorage !== undefined) {
      if (!this.safeStorage.isEncryptionAvailable()) {
        throw new Error('系统安全钥匙串（safeStorage）不可用，拒绝以明文保存开放接口 Token');
      }
      record = {
        version: 1,
        mode: 'safeStorage',
        data: this.safeStorage.encryptString(token).toString('base64'),
      };
    } else {
      record = {
        version: 1,
        mode: 'plain-fallback',
        data: Buffer.from(token, 'utf8').toString('base64'),
      };
    }

    await mkdir(dirname(this.tokenFilePath), { recursive: true, mode: 0o700 });
    const tmpPath = `${this.tokenFilePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
    try {
      await writeFile(tmpPath, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
      await chmod(tmpPath, 0o600);
      await rename(tmpPath, this.tokenFilePath);
    } catch (err: unknown) {
      await unlink(tmpPath).catch(() => undefined);
      throw err;
    }
  }

  private async writeDiscoveryFile(): Promise<void> {
    if (!this.running || !this.token) return;
    const baseUrl = `http://127.0.0.1:${this.boundPort}`;
    const payload = {
      version: 1,
      url: baseUrl,
      mcpUrl: `${baseUrl}/mcp`,
      port: this.boundPort,
      token: this.token,
      pid: process.pid,
      updatedAt: this.nowFn().toISOString(),
    };
    const dir = dirname(this.discoveryFilePath);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chmod(dir, 0o700).catch(() => undefined);
    const tmpPath = `${this.discoveryFilePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
    try {
      await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, {
        encoding: 'utf8',
        mode: 0o600,
      });
      await chmod(tmpPath, 0o600);
      await rename(tmpPath, this.discoveryFilePath);
    } catch (err: unknown) {
      await unlink(tmpPath).catch(() => undefined);
      throw err;
    }
  }

  private async removeDiscoveryFileIfOwned(): Promise<void> {
    try {
      const raw = await readFile(this.discoveryFilePath, 'utf8');
      const parsed = DiscoveryFileSchema.safeParse(JSON.parse(raw));
      if (
        parsed.success &&
        (parsed.data.pid === process.pid ||
          (this.token !== null && parsed.data.token === this.token))
      ) {
        await unlink(this.discoveryFilePath).catch(() => undefined);
      }
    } catch {
      // Missing or unreadable discovery file — nothing to remove
    }
  }

  private async startServerInternal(): Promise<void> {
    if (this.running && this.server) {
      return;
    }
    this.lastError = null;
    try {
      await this.ensureTokenLoaded();
    } catch (err: unknown) {
      this.lastError = err instanceof Error ? err.message : '初始化开放接口 Token 失败';
      return;
    }

    const portsToTry: number[] =
      this.preferredPort === 0
        ? [0]
        : Array.from(
            { length: MAX_PORT_FALLBACK_ATTEMPTS },
            (_, idx) => this.preferredPort + idx,
          ).filter((p) => p <= 65535);

    let lastBindErr: unknown = null;
    for (const candidatePort of portsToTry) {
      const server = createServer((req, res) => {
        void this.handleHttpRequest(req, res);
      });
      server.headersTimeout = 10_000;
      server.requestTimeout = 30_000;

      const bound = await new Promise<{ readonly ok: true; readonly port: number } | { readonly ok: false; readonly err: unknown }>(
        (resolvePromise) => {
          const onError = (err: Error): void => {
            server.close(() => undefined);
            resolvePromise({ ok: false, err });
          };
          server.once('error', onError);
          server.listen(candidatePort, '127.0.0.1', () => {
            server.removeListener('error', onError);
            const addr = server.address();
            if (!addr || typeof addr === 'string') {
              server.close(() => undefined);
              resolvePromise({ ok: false, err: new Error('无法解析本地监听端口') });
              return;
            }
            resolvePromise({ ok: true, port: addr.port });
          });
        },
      );

      if (bound.ok) {
        this.server = server;
        this.boundPort = bound.port;
        this.running = true;
        this.lastError = null;
        server.on('error', (err: Error) => {
          this.lastError = err.message;
        });
        try {
          await this.writeDiscoveryFile();
        } catch (err: unknown) {
          this.lastError = err instanceof Error ? err.message : '写入发现文件失败';
        }
        return;
      }

      lastBindErr = bound.err;
      if (!isNodeErrno(bound.err) || bound.err.code !== 'EADDRINUSE') {
        break;
      }
    }

    this.running = false;
    this.server = null;
    this.lastError =
      lastBindErr instanceof Error
        ? `本地开放接口启动失败：${lastBindErr.message}`
        : '本地开放接口监听 127.0.0.1 失败';
  }

  private async stopServerInternal(): Promise<void> {
    const active = this.server;
    this.server = null;
    this.running = false;
    if (active) {
      await new Promise<void>((resolvePromise) => {
        active.close(() => resolvePromise());
        if (typeof active.closeAllConnections === 'function') {
          active.closeAllConnections();
        }
      });
    }
    await this.removeDiscoveryFileIfOwned();
  }

  // -------------------------------------------------------------------------
  // HTTP Security Gate & Request Dispatch
  // -------------------------------------------------------------------------

  private sendJson(
    res: ServerResponse,
    statusCode: number,
    body: unknown,
    extraHeaders?: Record<string, string>,
  ): void {
    if (res.writableEnded) return;
    const payload = JSON.stringify(body);
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...(extraHeaders ?? {}),
    });
    res.end(payload);
  }

  private async readJsonBody(
    req: IncomingMessage,
    res: ServerResponse,
    allowEmpty: boolean,
    maxBytes: number = DEFAULT_MAX_BODY_BYTES,
    mode: 'rest' | 'mcp' = 'rest',
  ): Promise<unknown> {
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    return new Promise<unknown>((resolvePromise) => {
      let settled = false;
      const done = (val: unknown): void => {
        if (settled) return;
        settled = true;
        resolvePromise(val);
      };

      req.on('data', (chunk: Buffer) => {
        if (settled) return;
        totalBytes += chunk.length;
        if (totalBytes > maxBytes) {
          this.sendJson(
            res,
            413,
            mode === 'mcp'
              ? {
                  jsonrpc: '2.0',
                  id: null,
                  error: {
                    code: -32600,
                    message: `Payload too large (exceeds ${Math.round(maxBytes / 1024)} KB limit)`,
                  },
                }
              : {
                  ok: false,
                  error: 'payload_too_large',
                  message: `请求体超过 ${Math.round(maxBytes / 1024)} KB 上限`,
                },
            { Connection: 'close' },
          );
          req.resume();
          done(undefined);
          return;
        }
        chunks.push(chunk);
      });

      req.on('end', () => {
        if (settled) return;
        const raw = Buffer.concat(chunks).toString('utf8').trim();
        if (raw.length === 0) {
          if (allowEmpty) {
            done({});
            return;
          }
          this.sendJson(
            res,
            400,
            mode === 'mcp'
              ? {
                  jsonrpc: '2.0',
                  id: null,
                  error: { code: -32700, message: 'Parse error: empty request body' },
                }
              : {
                  ok: false,
                  error: 'empty_body',
                  message: '请求体不能为空',
                },
          );
          done(undefined);
          return;
        }
        try {
          done(JSON.parse(raw));
        } catch {
          this.sendJson(
            res,
            400,
            mode === 'mcp'
              ? {
                  jsonrpc: '2.0',
                  id: null,
                  error: { code: -32700, message: 'Parse error: invalid JSON' },
                }
              : {
                  ok: false,
                  error: 'invalid_json',
                  message: '请求体不是合法的 JSON',
                },
          );
          done(undefined);
        }
      });

      req.on('error', () => {
        if (settled) return;
        this.sendJson(
          res,
          400,
          mode === 'mcp'
            ? {
                jsonrpc: '2.0',
                id: null,
                error: { code: -32700, message: 'Parse error: failed reading request body' },
              }
            : {
                ok: false,
                error: 'read_error',
                message: '读取请求体失败',
              },
        );
        done(undefined);
      });
    });
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // 1. Strict loopback source IP check (fail-closed if missing or non-loopback)
    if (!isLoopbackRemoteAddress(req.socket?.remoteAddress)) {
      req.resume();
      this.sendJson(res, 403, {
        ok: false,
        error: 'forbidden_remote_address',
        message: '仅允许本机 127.0.0.1 回环访问',
      });
      return;
    }

    // 2. Reject any reverse-proxy / tunnel forwarding headers
    const proxyHeader =
      hasForbiddenHeader(req.headers, FORBIDDEN_PROXY_HEADERS) ??
      hasTailscaleProxyHeader(req.headers);
    if (proxyHeader) {
      req.resume();
      this.sendJson(res, 403, {
        ok: false,
        error: 'forbidden_proxy_header',
        message: `拒绝携带代理转发头 (${proxyHeader}) 的请求`,
      });
      return;
    }

    // 3. Reject browser cross-origin / fetch requests (blocks CSRF completely)
    const browserHeader = hasForbiddenHeader(req.headers, FORBIDDEN_BROWSER_HEADERS);
    if (browserHeader) {
      req.resume();
      this.sendJson(res, 403, {
        ok: false,
        error: 'forbidden_browser_origin',
        message: '拒绝浏览器跨域请求，请从本机 CLI、Agent 或 MCP 客户端调用',
      });
      return;
    }

    // 4. Strict Host header check (blocks DNS rebinding)
    const rawHost = Array.isArray(req.headers.host) ? req.headers.host[0] : req.headers.host;
    if (!isAllowedOpenApiHostHeader(rawHost, this.boundPort)) {
      req.resume();
      this.sendJson(res, 403, {
        ok: false,
        error: 'forbidden_host',
        message: 'Host 请求头与本地监听地址不匹配',
      });
      return;
    }

    // 5. Constant-time Bearer Token auth
    const authHeader = Array.isArray(req.headers.authorization)
      ? req.headers.authorization[0]
      : req.headers.authorization;
    const provided = extractBearerToken(authHeader);
    if (
      !this.token ||
      !provided ||
      !timingSafeEqual(sha256Buffer(provided), sha256Buffer(this.token))
    ) {
      req.resume();
      this.sendJson(res, 401, {
        ok: false,
        error: 'unauthorized',
        message: '缺少或无效的 Bearer Token',
      });
      return;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? '/', `http://127.0.0.1:${this.boundPort}`);
    } catch {
      req.resume();
      this.sendJson(res, 400, { ok: false, error: 'invalid_url', message: '请求路径无效' });
      return;
    }
    const pathname = parsedUrl.pathname;

    try {
      // MCP Streamable HTTP endpoint
      if (pathname === '/mcp') {
        await this.handleMcpRequest(req, res, method);
        return;
      }

      // Open REST API endpoints
      if (pathname === '/api/v1/open/maintenance/health' && method === 'GET') {
        const projects = this.store.listProjects();
        this.sendJson(res, 200, {
          ok: true,
          service: 'spacefold-maintenance-open-api',
          version: 1,
          projectCount: projects.length,
        });
        return;
      }

      if (pathname === '/api/v1/open/maintenance/schema' && method === 'GET') {
        this.sendJson(res, 200, {
          ok: true,
          service: 'spacefold-maintenance-open-api',
          version: 1,
          endpoints: {
            health: 'GET /api/v1/open/maintenance/health',
            projects: 'GET /api/v1/open/maintenance/projects',
            items: 'GET /api/v1/open/maintenance/items?projectId|projectSlug|repoPath|projectName&status=open&q=',
            getItem: 'GET /api/v1/open/maintenance/items/:id',
            ingest: 'POST /api/v1/open/maintenance/ingest',
            patchItem: 'PATCH /api/v1/open/maintenance/items/:id',
            deleteItem: 'DELETE /api/v1/open/maintenance/items/:id',
            standup: 'GET /api/v1/open/maintenance/standup?projectId|projectSlug|repoPath|projectName&format=compact',
            sync: 'POST /api/v1/open/maintenance/sync',
            mcp: 'POST /mcp (Streamable HTTP JSON-RPC 2.0)',
          },
          mcpTools: MCP_TOOL_DEFINITIONS.map((t) => ({ name: t.name, description: t.description })),
        });
        return;
      }

      if (pathname === '/api/v1/open/maintenance/projects' && method === 'GET') {
        const projects = this.store.listProjects();
        this.sendJson(res, 200, { ok: true, projects });
        return;
      }

      if (pathname === '/api/v1/open/maintenance/items' && method === 'GET') {
        const result = await this.executeListItems({
          projectId: parsedUrl.searchParams.get('projectId') ?? undefined,
          projectSlug: parsedUrl.searchParams.get('projectSlug') ?? undefined,
          repoPath: parsedUrl.searchParams.get('repoPath') ?? undefined,
          projectName: parsedUrl.searchParams.get('projectName') ?? undefined,
          status: parsedUrl.searchParams.get('status') ?? undefined,
          priority: parsedUrl.searchParams.get('priority') ?? undefined,
          category: parsedUrl.searchParams.get('category') ?? undefined,
          q: parsedUrl.searchParams.get('q') ?? undefined,
          limit: parsedUrl.searchParams.get('limit')
            ? Number(parsedUrl.searchParams.get('limit'))
            : undefined,
        });
        this.sendJson(res, result.ok ? 200 : result.statusCode, result.body);
        return;
      }

      if (pathname === '/api/v1/open/maintenance/ingest' && method === 'POST') {
        const body = await this.readJsonBody(req, res, false, MAX_INGEST_BODY_BYTES);
        if (body === undefined) return;
        const result = await this.executeIngest(body);
        this.sendJson(res, result.ok ? 200 : result.statusCode, result.body);
        return;
      }

      const itemMatch = /^\/api\/v1\/open\/maintenance\/items\/([^/]+)$/.exec(pathname);
      if (itemMatch && method === 'GET') {
        let decodedId = '';
        try {
          decodedId = decodeURIComponent(itemMatch[1] ?? '');
        } catch {
          req.resume();
          this.sendJson(res, 400, { ok: false, error: 'invalid_item_id', message: '任务 ID 编码无效' });
          return;
        }
        const result = this.executeGetItem(decodedId);
        this.sendJson(res, result.ok ? 200 : result.statusCode, result.body);
        return;
      }

      if (itemMatch && method === 'PATCH') {
        let decodedId = '';
        try {
          decodedId = decodeURIComponent(itemMatch[1] ?? '');
        } catch {
          req.resume();
          this.sendJson(res, 400, { ok: false, error: 'invalid_item_id', message: '任务 ID 编码无效' });
          return;
        }
        const body = await this.readJsonBody(req, res, false);
        if (body === undefined) return;
        if (typeof body !== 'object' || body === null || Array.isArray(body)) {
          this.sendJson(res, 400, { ok: false, error: 'invalid_request', message: '请求体必须为 JSON 对象' });
          return;
        }
        const result = this.executeUpdateItem({ ...(body as Record<string, unknown>), id: decodedId });
        this.sendJson(res, result.ok ? 200 : result.statusCode, result.body);
        return;
      }

      if (itemMatch && method === 'DELETE') {
        let decodedId = '';
        try {
          decodedId = decodeURIComponent(itemMatch[1] ?? '');
        } catch {
          req.resume();
          this.sendJson(res, 400, { ok: false, error: 'invalid_item_id', message: '任务 ID 编码无效' });
          return;
        }
        const parsedId = MaintenanceIdSchema.safeParse(decodedId);
        if (!parsedId.success) {
          this.sendJson(res, 400, { ok: false, error: 'invalid_item_id', message: '任务 ID 无效' });
          return;
        }
        const deleted = this.store.deleteItem(parsedId.data);
        if (!deleted.deleted) {
          this.sendJson(res, 404, { ok: false, error: 'item_not_found', message: '任务不存在' });
          return;
        }
        this.onMutation?.({
          kind: 'items_changed',
          projectId: deleted.projectId,
          updatedAt: this.nowFn().getTime(),
        });
        this.sendJson(res, 200, { ok: true, id: parsedId.data, projectId: deleted.projectId });
        return;
      }

      if (pathname === '/api/v1/open/maintenance/standup' && method === 'GET') {
        const result = await this.executeGetStandup({
          projectId: parsedUrl.searchParams.get('projectId') ?? undefined,
          projectSlug: parsedUrl.searchParams.get('projectSlug') ?? undefined,
          repoPath: parsedUrl.searchParams.get('repoPath') ?? undefined,
          projectName: parsedUrl.searchParams.get('projectName') ?? undefined,
          format: parsedUrl.searchParams.get('format') ?? undefined,
          todayDate: parsedUrl.searchParams.get('todayDate') ?? undefined,
        });
        this.sendJson(res, result.ok ? 200 : result.statusCode, result.body);
        return;
      }

      if (pathname === '/api/v1/open/maintenance/sync' && method === 'POST') {
        const body = await this.readJsonBody(req, res, false);
        if (body === undefined) return;
        const result = await this.executeTriggerSync(body);
        this.sendJson(res, result.ok ? 200 : result.statusCode, result.body);
        return;
      }

      req.resume();
      this.sendJson(res, 404, {
        ok: false,
        error: 'not_found',
        message: `未找到开放接口路由：${method} ${pathname}`,
      });
    } catch (err: unknown) {
      this.sendJson(res, 500, {
        ok: false,
        error: 'internal_error',
        message: err instanceof Error ? err.message : '开放接口内部处理异常',
      });
    }
  }

  // -------------------------------------------------------------------------
  // Native Streamable HTTP MCP Protocol Handler (POST /mcp)
  // -------------------------------------------------------------------------

  private async handleMcpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    method: string,
  ): Promise<void> {
    if (method === 'GET' || method === 'DELETE') {
      req.resume();
      res.writeHead(405, {
        Allow: 'POST',
        'Content-Type': 'application/json; charset=utf-8',
      });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Streamable HTTP MCP expects POST JSON-RPC requests' },
        }),
      );
      return;
    }

    if (method !== 'POST') {
      req.resume();
      this.sendJson(res, 405, { ok: false, error: 'method_not_allowed', message: '仅支持 POST /mcp' });
      return;
    }

    const rawBody = await this.readJsonBody(req, res, false, MAX_INGEST_BODY_BYTES, 'mcp');
    if (rawBody === undefined) return;

    if (Array.isArray(rawBody)) {
      if (rawBody.length === 0 || rawBody.length > MAX_MCP_BATCH_SIZE) {
        this.sendJson(res, 400, {
          jsonrpc: '2.0',
          id: null,
          error: {
            code: -32600,
            message:
              rawBody.length === 0
                ? 'Invalid Request: empty JSON-RPC batch'
                : `Invalid Request: JSON-RPC batch exceeds max size (${MAX_MCP_BATCH_SIZE})`,
          },
        });
        return;
      }
      const responses: Array<Record<string, unknown>> = [];
      for (const entry of rawBody) {
        const outcome = await this.processSingleMcpMessage(entry);
        if (outcome.response !== null) {
          responses.push(outcome.response);
        }
      }
      if (responses.length === 0) {
        res.writeHead(202, { 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      this.sendJson(res, 200, responses);
      return;
    }

    const outcome = await this.processSingleMcpMessage(rawBody);
    if (outcome.response === null) {
      res.writeHead(202, { 'Cache-Control': 'no-store' });
      res.end();
      return;
    }
    this.sendJson(res, outcome.statusCode, outcome.response);
  }

  private async processSingleMcpMessage(rawMessage: unknown): Promise<{
    readonly statusCode: number;
    readonly response: Record<string, unknown> | null;
  }> {
    const rawId =
      typeof rawMessage === 'object' &&
      rawMessage !== null &&
      !Array.isArray(rawMessage) &&
      'id' in rawMessage &&
      (typeof (rawMessage as { id?: unknown }).id === 'string' ||
        typeof (rawMessage as { id?: unknown }).id === 'number' ||
        (rawMessage as { id?: unknown }).id === null)
        ? ((rawMessage as { id: string | number | null }).id)
        : null;

    const parsed = JsonRpcRequestSchema.safeParse(rawMessage);
    if (!parsed.success) {
      return {
        statusCode: 400,
        response: {
          jsonrpc: '2.0',
          id: rawId,
          error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
        },
      };
    }

    const { id, method: rpcMethod, params } = parsed.data;
    const isNotification = id === undefined;

    if (rpcMethod === 'notifications/initialized' || rpcMethod === 'notifications/cancelled') {
      return { statusCode: 202, response: null };
    }

    if (rpcMethod === 'initialize') {
      const clientVersion =
        typeof params === 'object' &&
        params !== null &&
        'protocolVersion' in params &&
        typeof params.protocolVersion === 'string'
          ? params.protocolVersion
          : MCP_DEFAULT_PROTOCOL_VERSION;
      const protocolVersion = MCP_SUPPORTED_PROTOCOL_VERSIONS.has(clientVersion)
        ? clientVersion
        : MCP_DEFAULT_PROTOCOL_VERSION;
      return {
        statusCode: 200,
        response: {
          jsonrpc: '2.0',
          id: id ?? null,
          result: {
            protocolVersion,
            capabilities: {
              tools: { listChanged: false },
            },
            serverInfo: {
              name: 'spacefold-maintenance',
              version: '1.0.0',
            },
            instructions: MCP_SERVER_INSTRUCTIONS,
          },
        },
      };
    }

    if (rpcMethod === 'ping') {
      return {
        statusCode: 200,
        response: { jsonrpc: '2.0', id: id ?? null, result: {} },
      };
    }

    if (rpcMethod === 'tools/list') {
      return {
        statusCode: 200,
        response: {
          jsonrpc: '2.0',
          id: id ?? null,
          result: { tools: MCP_TOOL_DEFINITIONS },
        },
      };
    }

    if (rpcMethod === 'tools/call') {
      const callParsed = McpToolsCallParamsSchema.safeParse(params);
      if (!callParsed.success) {
        return {
          statusCode: 200,
          response: {
            jsonrpc: '2.0',
            id: id ?? null,
            error: { code: -32602, message: 'Invalid tools/call parameters' },
          },
        };
      }
      const toolResult = await this.executeMcpTool(
        callParsed.data.name,
        callParsed.data.arguments ?? {},
      );
      if (isNotification) {
        return { statusCode: 202, response: null };
      }
      return {
        statusCode: 200,
        response: {
          jsonrpc: '2.0',
          id: id ?? null,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify(toolResult.body, null, 2),
              },
            ],
            isError: !toolResult.ok,
          },
        },
      };
    }

    if (isNotification) {
      return { statusCode: 202, response: null };
    }

    return {
      statusCode: 200,
      response: {
        jsonrpc: '2.0',
        id: id ?? null,
        error: { code: -32601, message: `Method not found: ${rpcMethod}` },
      },
    };
  }

  private async executeMcpTool(
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<{ readonly ok: boolean; readonly statusCode: number; readonly body: unknown }> {
    switch (toolName) {
      case 'maintenance_list_projects': {
        const projects = this.store.listProjects();
        return { ok: true, statusCode: 200, body: { ok: true, projects } };
      }
      case 'maintenance_list_items':
        return this.executeListItems({
          projectId: typeof args.projectId === 'string' ? args.projectId : undefined,
          projectSlug: typeof args.projectSlug === 'string' ? args.projectSlug : undefined,
          repoPath: typeof args.repoPath === 'string' ? args.repoPath : undefined,
          projectName: typeof args.projectName === 'string' ? args.projectName : undefined,
          status: typeof args.status === 'string' ? args.status : undefined,
          priority: typeof args.priority === 'string' ? args.priority : undefined,
          category: typeof args.category === 'string' ? args.category : undefined,
          q: typeof args.q === 'string' ? args.q : undefined,
          limit: typeof args.limit === 'number' ? args.limit : undefined,
        });
      case 'maintenance_get_item':
        return this.executeGetItem(typeof args.id === 'string' ? args.id : '');
      case 'maintenance_ingest_issues':
        return this.executeIngest(args);
      case 'maintenance_update_item':
        return this.executeUpdateItem(args);
      case 'maintenance_get_standup':
        return this.executeGetStandup({
          projectId: typeof args.projectId === 'string' ? args.projectId : undefined,
          projectSlug: typeof args.projectSlug === 'string' ? args.projectSlug : undefined,
          repoPath: typeof args.repoPath === 'string' ? args.repoPath : undefined,
          projectName: typeof args.projectName === 'string' ? args.projectName : undefined,
          format: typeof args.format === 'string' ? args.format : undefined,
          todayDate: typeof args.todayDate === 'string' ? args.todayDate : undefined,
        });
      case 'maintenance_trigger_sync':
        return this.executeTriggerSync(args);
      default:
        return {
          ok: false,
          statusCode: 404,
          body: { ok: false, error: 'unknown_tool', message: `未知工具：${toolName}` },
        };
    }
  }

  // -------------------------------------------------------------------------
  // Shared Domain Operations (Used by both REST Open API & MCP Tools)
  // -------------------------------------------------------------------------

  /**
   * Resolves a linked Git worktree path (or subdirectory inside one) back to its main
   * repository root by reading `.git` file `gitdir:` + `commondir` without spawning git.
   */
  private async resolveGitWorktreeMainRoot(startPath: string): Promise<string | null> {
    let cur = await realpath(startPath).catch(() => resolve(startPath));
    for (let depth = 0; depth < 25; depth += 1) {
      const dotGitPath = join(cur, '.git');
      const info = await stat(dotGitPath).catch(() => null);
      if (info) {
        if (info.isDirectory()) {
          return null;
        }
        if (info.isFile()) {
          const content = await readFile(dotGitPath, 'utf8').catch(() => '');
          const match = /^gitdir:\s*(.+)$/im.exec(content.trim());
          const rawGitDir = match?.[1]?.trim();
          if (!rawGitDir) return null;
          const gitDir = isAbsolute(rawGitDir) ? resolve(rawGitDir) : resolve(cur, rawGitDir);
          let commonDir: string | null = null;
          const rawCommon = (await readFile(join(gitDir, 'commondir'), 'utf8').catch(() => '')).trim();
          if (rawCommon.length > 0) {
            commonDir = isAbsolute(rawCommon) ? resolve(rawCommon) : resolve(gitDir, rawCommon);
          } else {
            const wtMatch = /^(.*)[/\\]worktrees[/\\][^/\\]+$/.exec(gitDir);
            if (wtMatch?.[1]) {
              commonDir = wtMatch[1];
            }
          }
          if (commonDir && basename(commonDir) === '.git') {
            const mainRoot = dirname(commonDir);
            return realpath(mainRoot).catch(() => resolve(mainRoot));
          }
          return null;
        }
      }
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return null;
  }

  private async resolveProject(selector: {
    readonly projectId?: string;
    readonly projectSlug?: string;
    readonly repoPath?: string;
    readonly projectName?: string;
  }): Promise<MaintenanceProject | null> {
    // 1. Direct selector lookup (id / slug / exact raw repoPath / name)
    const direct = this.store.resolveProjectBySelector(selector);
    if (direct) return direct;

    // 2. Canonical realpath + Git worktree main-root matching (symlinks, /var <-> /private/var, .worktrees)
    const rawRepoPath = selector.repoPath?.trim();
    if (rawRepoPath) {
      const normalizeDir = (p: string): string => {
        const unix = p.replace(/\\/g, '/').replace(/\/+$/, '');
        return unix.length === 0 ? '/' : unix;
      };
      const canonicalTarget = normalizeDir(
        await realpath(rawRepoPath).catch(() => resolve(rawRepoPath)),
      );
      const worktreeMainRoot = await this.resolveGitWorktreeMainRoot(rawRepoPath);
      const candidates = [canonicalTarget];
      if (worktreeMainRoot) {
        const normalizedMain = normalizeDir(worktreeMainRoot);
        if (!candidates.includes(normalizedMain)) {
          candidates.push(normalizedMain);
        }
      }

      const summaries = this.store.listProjects();
      let bestProjectId: string | null = null;
      let bestLen = -1;
      for (const proj of summaries) {
        const canonicalProjRoot = normalizeDir(
          await realpath(proj.repoPath).catch(() => resolve(proj.repoPath)),
        );
        for (const target of candidates) {
          if (
            target === canonicalProjRoot ||
            (canonicalProjRoot !== '/' && target.startsWith(`${canonicalProjRoot}/`))
          ) {
            if (canonicalProjRoot.length > bestLen) {
              bestLen = canonicalProjRoot.length;
              bestProjectId = proj.id;
            }
          }
        }
      }
      if (bestProjectId) {
        return this.store.getProjectById(bestProjectId);
      }
    }

    // 3. Convenience fallback: if caller omitted all selectors and exactly 1 project exists
    const hasAnySelector = Boolean(
      selector.projectId?.trim() ||
        selector.projectSlug?.trim() ||
        selector.repoPath?.trim() ||
        selector.projectName?.trim(),
    );
    if (!hasAnySelector) {
      const all = this.store.listProjects();
      if (all.length === 1 && all[0]) {
        return this.store.getProjectById(all[0].id);
      }
    }
    return null;
  }

  private async verifyItemFilesInRepo(
    repoPath: string,
    rawItems: readonly unknown[],
  ): Promise<{ readonly items: unknown[]; readonly warnings: string[] }> {
    let repoReal: string;
    try {
      repoReal = await realpath(repoPath);
    } catch {
      return { items: [...rawItems], warnings: ['无法访问仓库目录，已跳过文件路径核验'] };
    }

    const repoResolved = resolve(repoPath);
    const warnings: string[] = [];
    const nextItems: unknown[] = [];

    for (const entry of rawItems) {
      if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
        nextItems.push(entry);
        continue;
      }
      const rec = entry as Record<string, unknown>;
      const rawFiles = rec.files ?? rec.file ?? rec.paths;
      const list =
        typeof rawFiles === 'string'
          ? [rawFiles]
          : Array.isArray(rawFiles)
            ? rawFiles.filter((f): f is string => typeof f === 'string')
            : [];
      if (list.length === 0) {
        nextItems.push(entry);
        continue;
      }

      const verifiedSet = new Set<string>();
      for (const rawFile of list) {
        const cleaned = stripLineFragment(rawFile);
        if (!cleaned || /[\0\r\n]/.test(cleaned)) continue;
        const candidate = isAbsolute(cleaned) ? resolve(cleaned) : resolve(repoReal, cleaned);
        if (!isPathInsideRoot(candidate, repoReal) && !isPathInsideRoot(candidate, repoResolved)) {
          warnings.push(`已剔除越界路径：${rawFile}`);
          continue;
        }
        try {
          const targetReal = await realpath(candidate);
          if (!isPathInsideRoot(targetReal, repoReal)) {
            warnings.push(`已剔除仓外符号链接：${rawFile}`);
            continue;
          }
          const st = await stat(targetReal);
          if (st.isFile() || st.isDirectory()) {
            const rel = relative(repoReal, targetReal).split(sep).join('/');
            if (rel.length > 0 && !rel.startsWith('..')) {
              verifiedSet.add(rel);
            }
          }
        } catch {
          warnings.push(`仓库中未找到路径：${rawFile}`);
        }
      }

      const { file: _droppedFile, paths: _droppedPaths, ...rest } = rec;
      nextItems.push({
        ...rest,
        files: Array.from(verifiedSet),
      });
    }

    return { items: nextItems, warnings: warnings.slice(0, 30) };
  }

  private executeGetItem(
    rawId: string,
  ): { readonly ok: boolean; readonly statusCode: number; readonly body: unknown } {
    const parsedId = MaintenanceIdSchema.safeParse(rawId);
    if (!parsedId.success) {
      return {
        ok: false,
        statusCode: 400,
        body: { ok: false, error: 'invalid_item_id', message: '任务 ID 无效' },
      };
    }
    const item = this.store.getItemById(parsedId.data);
    if (!item) {
      return {
        ok: false,
        statusCode: 404,
        body: { ok: false, error: 'item_not_found', message: '任务不存在' },
      };
    }
    const project = this.store.getProjectById(item.projectId);
    return {
      ok: true,
      statusCode: 200,
      body: {
        ok: true,
        item,
        project: project
          ? { id: project.id, slug: project.slug, name: project.name, repoPath: project.repoPath }
          : null,
      },
    };
  }

  private async executeListItems(params: {
    readonly projectId?: string;
    readonly projectSlug?: string;
    readonly repoPath?: string;
    readonly projectName?: string;
    readonly status?: string;
    readonly priority?: string;
    readonly category?: string;
    readonly q?: string;
    readonly limit?: number;
  }): Promise<{ readonly ok: boolean; readonly statusCode: number; readonly body: unknown }> {
    const hasSelector = Boolean(
      params.projectId?.trim() ||
        params.projectSlug?.trim() ||
        params.repoPath?.trim() ||
        params.projectName?.trim(),
    );
    const project = hasSelector ? await this.resolveProject(params) : null;
    if (hasSelector && !project) {
      return {
        ok: false,
        statusCode: 404,
        body: {
          ok: false,
          error: 'project_not_found',
          message: '未找到匹配的维护仓库，请先通过 /projects 查看已接入仓库列表',
        },
      };
    }

    const rawItems = this.store.listItems({ projectId: project?.id ?? null });
    const statusFilter = (params.status ?? 'open').trim().toLowerCase();
    const priorityFilter = params.priority?.trim().toUpperCase();
    const categoryFilter = params.category?.trim().toLowerCase();
    const q = params.q?.trim().toLowerCase() ?? '';
    const limit =
      typeof params.limit === 'number' && Number.isFinite(params.limit)
        ? Math.max(1, Math.min(200, Math.floor(params.limit)))
        : 50;

    if (!ALLOWED_LIST_STATUS_FILTERS.has(statusFilter)) {
      return {
        ok: false,
        statusCode: 400,
        body: {
          ok: false,
          error: 'invalid_status',
          message:
            'status 仅支持 open / all / suspected_fixed / backlog / today / in_progress / done / ignored',
        },
      };
    }
    if (priorityFilter && !MaintenancePrioritySchema.safeParse(priorityFilter).success) {
      return {
        ok: false,
        statusCode: 400,
        body: { ok: false, error: 'invalid_priority', message: 'priority 仅支持 P0 / P1 / P2' },
      };
    }
    if (categoryFilter && !MaintenanceCategorySchema.safeParse(categoryFilter).success) {
      return {
        ok: false,
        statusCode: 400,
        body: { ok: false, error: 'invalid_category', message: 'category 参数无效' },
      };
    }

    const filtered = rawItems.filter((item) => {
      if (statusFilter === 'open') {
        if (item.status === 'done' || item.status === 'ignored') return false;
      } else if (statusFilter === 'suspected_fixed') {
        if (
          item.status === 'done' ||
          item.status === 'ignored' ||
          item.resolutionHint !== 'suspected_fixed'
        ) {
          return false;
        }
      } else if (statusFilter !== 'all') {
        const parsedStatus = MaintenanceItemStatusSchema.safeParse(statusFilter);
        if (parsedStatus.success && item.status !== parsedStatus.data) {
          return false;
        }
      }
      if (priorityFilter && item.priority !== priorityFilter) return false;
      if (categoryFilter && item.category !== categoryFilter) return false;
      if (q.length > 0) {
        const haystack = [
          item.title,
          item.standupLine,
          item.summary,
          item.notes ?? '',
          item.externalIssueKey ?? '',
          ...item.files,
          ...item.tags,
        ]
          .join(' ')
          .toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      return true;
    });

    return {
      ok: true,
      statusCode: 200,
      body: {
        ok: true,
        project: project
          ? { id: project.id, slug: project.slug, name: project.name, repoPath: project.repoPath }
          : null,
        total: filtered.length,
        items: filtered.slice(0, limit),
      },
    };
  }

  private async executeIngest(
    rawBody: unknown,
  ): Promise<{ readonly ok: boolean; readonly statusCode: number; readonly body: unknown }> {
    // Allow top-level array shorthand when exactly 1 project exists
    if (Array.isArray(rawBody)) {
      const onlyProject = await this.resolveProject({});
      if (!onlyProject) {
        return {
          ok: false,
          statusCode: 400,
          body: {
            ok: false,
            error: 'project_required',
            message: '当前存在多个（或零个）仓库，请传对象并指定 projectId、projectSlug 或 repoPath',
          },
        };
      }
      const res = this.store.importJsonItems(onlyProject.id, JSON.stringify(rawBody), {
        dedupMode: 'semantic',
        defaultSourceKind: 'external_api',
      });
      if (!res.ok) {
        return {
          ok: false,
          statusCode: 400,
          body: { ok: false, error: 'ingest_failed', message: res.message },
        };
      }
      this.notifyIngestSuccess(onlyProject, res.addedItems ?? [], res.added + res.updated > 0);
      return {
        ok: true,
        statusCode: 200,
        body: { ...res, projectName: onlyProject.name },
      };
    }

    const parsed = OpenApiIngestBodySchema.safeParse(rawBody);
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        body: {
          ok: false,
          error: 'invalid_request',
          message: `增量导入参数无效：${parsed.error.issues[0]?.message ?? 'invalid'}`,
        },
      };
    }
    const data = parsed.data;
    const project = await this.resolveProject({
      projectId: data.projectId,
      projectSlug: data.projectSlug,
      repoPath: data.repoPath,
      projectName: data.projectName,
    });
    if (!project) {
      return {
        ok: false,
        statusCode: 404,
        body: {
          ok: false,
          error: 'project_not_found',
          message:
            '未找到目标维护仓库，请检查 projectId / projectSlug / repoPath 或先在 Spacefold Desk 维护看板中添加该仓库',
        },
      };
    }

    let candidateItems: unknown[] = [];
    if (data.items) {
      candidateItems = data.items;
    } else if (data.findings) {
      candidateItems = data.findings;
    } else if (data.issues) {
      candidateItems = data.issues;
    } else if (data.item) {
      candidateItems = [data.item];
    } else if (data.title || data.name) {
      candidateItems = [
        {
          title: data.title ?? data.name,
          summary: data.summary ?? data.description,
          standupLine: data.standupLine ?? data.standup,
          category: data.category,
          priority: data.priority,
          effort: data.effort,
          status: data.status,
          files: data.files,
          tags: data.tags,
          fingerprint: data.fingerprint,
          externalIssueKey: data.externalIssueKey,
          externalIssueUrl: data.externalIssueUrl,
          prUrl: data.prUrl,
          notes: data.notes,
        },
      ];
    }

    if (candidateItems.length === 0) {
      return {
        ok: false,
        statusCode: 400,
        body: {
          ok: false,
          error: 'empty_items',
          message: '请至少提供 1 条待导入任务（items / item / title）',
        },
      };
    }

    let warnings: string[] = [];
    if (data.verifyFiles) {
      const verified = await this.verifyItemFilesInRepo(project.repoPath, candidateItems);
      candidateItems = verified.items;
      warnings = verified.warnings;
    }

    const res = this.store.importJsonItems(project.id, JSON.stringify({ items: candidateItems }), {
      dedupMode: data.dedupMode ?? 'semantic',
      dryRun: data.dryRun === true,
      addToToday: data.addToToday === true,
      defaultSourceKind: data.sourceKind ?? 'external_api',
    });

    if (!res.ok) {
      return {
        ok: false,
        statusCode: 400,
        body: { ok: false, error: 'ingest_failed', message: res.message },
      };
    }

    if (!res.dryRun) {
      this.notifyIngestSuccess(project, res.addedItems ?? [], res.added + res.updated > 0);
    }

    return {
      ok: true,
      statusCode: 200,
      body: {
        ...res,
        projectName: project.name,
        ...(warnings.length > 0 ? { warnings } : {}),
      },
    };
  }

  private notifyIngestSuccess(
    project: MaintenanceProject,
    addedItems: readonly MaintenanceItem[],
    mutated: boolean,
  ): void {
    if (mutated) {
      this.onMutation?.({
        kind: 'items_changed',
        projectId: project.id,
        updatedAt: this.nowFn().getTime(),
      });
    }
    const p0Items = addedItems.filter((item) => item.priority === 'P0');
    if (p0Items.length > 0) {
      this.onP0Discovered?.(project, p0Items);
    }
  }

  private executeUpdateItem(
    rawArgs: Record<string, unknown>,
  ): { readonly ok: boolean; readonly statusCode: number; readonly body: unknown } {
    const idParsed = MaintenanceIdSchema.safeParse(rawArgs.id);
    if (!idParsed.success) {
      return {
        ok: false,
        statusCode: 400,
        body: { ok: false, error: 'invalid_item_id', message: '任务 ID 无效' },
      };
    }
    const { id: _ignored, ...rest } = rawArgs;
    const patchParsed = OpenApiPatchBodySchema.safeParse(rest);
    if (!patchParsed.success) {
      return {
        ok: false,
        statusCode: 400,
        body: {
          ok: false,
          error: 'invalid_request',
          message: `更新参数无效：${patchParsed.error.issues[0]?.message ?? 'invalid'}`,
        },
      };
    }

    const { appendNotes, ...patchBody } = patchParsed.data;
    const existing = this.store.getItemById(idParsed.data);
    if (!existing) {
      return {
        ok: false,
        statusCode: 404,
        body: { ok: false, error: 'item_not_found', message: '任务不存在' },
      };
    }

    let resolvedNotes = patchBody.notes;
    if (appendNotes && resolvedNotes === undefined) {
      const combined = existing.notes?.trim()
        ? `${existing.notes.trim()}\n${appendNotes}`
        : appendNotes;
      resolvedNotes = combined.length > 4000 ? combined.slice(-4000) : combined;
    }

    const updated = this.store.patchItem({
      id: idParsed.data,
      ...patchBody,
      ...(resolvedNotes !== undefined ? { notes: resolvedNotes } : {}),
    });
    if (!updated) {
      return {
        ok: false,
        statusCode: 404,
        body: { ok: false, error: 'item_not_found', message: '任务不存在' },
      };
    }

    this.onMutation?.({
      kind: 'items_changed',
      projectId: updated.projectId,
      updatedAt: this.nowFn().getTime(),
    });
    return { ok: true, statusCode: 200, body: { ok: true, item: updated } };
  }

  private async executeGetStandup(params: {
    readonly projectId?: string;
    readonly projectSlug?: string;
    readonly repoPath?: string;
    readonly projectName?: string;
    readonly format?: string;
    readonly todayDate?: string;
  }): Promise<{ readonly ok: boolean; readonly statusCode: number; readonly body: unknown }> {
    const hasSelector = Boolean(
      params.projectId?.trim() ||
        params.projectSlug?.trim() ||
        params.repoPath?.trim() ||
        params.projectName?.trim(),
    );
    const project = hasSelector ? await this.resolveProject(params) : null;
    if (hasSelector && !project) {
      return {
        ok: false,
        statusCode: 404,
        body: { ok: false, error: 'project_not_found', message: '未找到目标维护仓库' },
      };
    }

    const formatCheck = MaintenanceStandupFormatSchema.safeParse(params.format ?? 'compact');
    if (!formatCheck.success) {
      return {
        ok: false,
        statusCode: 400,
        body: {
          ok: false,
          error: 'invalid_format',
          message: 'format 仅支持 compact / detailed / markdown',
        },
      };
    }
    if (params.todayDate && !MaintenanceIsoDateSchema.safeParse(params.todayDate).success) {
      return {
        ok: false,
        statusCode: 400,
        body: {
          ok: false,
          error: 'invalid_date',
          message: 'todayDate 须为 YYYY-MM-DD 格式',
        },
      };
    }

    const res = this.store.formatStandupText({
      projectId: project?.id ?? null,
      format: formatCheck.data,
      todayDate: params.todayDate,
    });
    return { ok: true, statusCode: 200, body: { ok: true, ...res } };
  }

  private async executeTriggerSync(
    rawBody: unknown,
  ): Promise<{ readonly ok: boolean; readonly statusCode: number; readonly body: unknown }> {
    if (!this.syncService) {
      return {
        ok: false,
        statusCode: 503,
        body: { ok: false, error: 'sync_unavailable', message: '同步服务尚未就绪' },
      };
    }
    const parsed = OpenApiSyncBodySchema.safeParse(rawBody ?? {});
    if (!parsed.success) {
      return {
        ok: false,
        statusCode: 400,
        body: {
          ok: false,
          error: 'invalid_request',
          message: `同步参数无效：${parsed.error.issues[0]?.message ?? 'invalid'}`,
        },
      };
    }
    const project = await this.resolveProject(parsed.data);
    if (!project) {
      return {
        ok: false,
        statusCode: 404,
        body: { ok: false, error: 'project_not_found', message: '未找到目标维护仓库' },
      };
    }

    const res = this.syncService.triggerSync(project.id, parsed.data.mode, {
      auditLens: parsed.data.auditLens,
      focusOverride: parsed.data.focusOverride,
    });
    if (!res.ok) {
      const statusCode = res.busy ? 409 : 400;
      return {
        ok: false,
        statusCode,
        body: {
          ok: false,
          error: res.busy ? 'sync_busy' : 'sync_failed',
          message: res.message,
        },
      };
    }
    return {
      ok: true,
      statusCode: 200,
      body: {
        ok: true,
        projectId: project.id,
        started: res.started,
        message: res.message,
      },
    };
  }
}
