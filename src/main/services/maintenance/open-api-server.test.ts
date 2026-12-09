import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MaintenancePushEvent } from '../../../shared/maintenance-types';
import type { SafeStorageLike } from '../preferences';
import {
  MaintenanceOpenApiServer,
  MaintenanceStore,
  defaultMaintenanceDbPath,
} from './index';

function createFakeSafeStorage(available: boolean): SafeStorageLike {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plainText: string) => Buffer.from(`enc:${plainText}`, 'utf8'),
    decryptString: (encrypted: Buffer) => {
      const str = encrypted.toString('utf8');
      if (!str.startsWith('enc:')) throw new Error('corrupt');
      return str.slice(4);
    },
  };
}

function sendRawHttpRequest(options: {
  readonly port: number;
  readonly method: string;
  readonly path: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}): Promise<{ readonly statusCode: number; readonly body: string; readonly json: unknown }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: options.port,
        method: options.method,
        path: options.path,
        headers: options.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let parsed: unknown = null;
          try {
            parsed = text.trim() ? JSON.parse(text) : null;
          } catch {
            parsed = null;
          }
          resolvePromise({
            statusCode: res.statusCode ?? 0,
            body: text,
            json: parsed,
          });
        });
      },
    );
    req.on('error', rejectPromise);
    if (options.body !== undefined) {
      req.write(options.body);
    }
    req.end();
  });
}

describe('MaintenanceOpenApiServer (Loopback Open API + Streamable HTTP MCP + Stdio Bridge)', () => {
  let tempRoot = '';
  let repoDir = '';
  let siblingRepoDir = '';
  let discoveryFilePath = '';
  let antigravityMcpConfigPath = '';
  let store: MaintenanceStore;
  let server: MaintenanceOpenApiServer;
  let mutationEvents: MaintenancePushEvent[];
  let p0Events: Array<{ readonly projectName: string; readonly titles: string[] }>;

  beforeEach(async () => {
    tempRoot = await mkdtemp(join(tmpdir(), 'sf-maint-openapi-'));
    repoDir = join(tempRoot, 'demo-repo');
    siblingRepoDir = join(tempRoot, 'demo-repo-extra');
    await mkdir(join(repoDir, 'packages', 'api'), { recursive: true });
    await mkdir(siblingRepoDir, { recursive: true });
    await writeFile(join(repoDir, 'packages', 'api', 'webhook.ts'), 'export const ok = true;\n', 'utf8');

    discoveryFilePath = join(tempRoot, 'config', 'maintenance-api.json');
    antigravityMcpConfigPath = join(tempRoot, 'agy-config', 'mcp_config.json');
    mutationEvents = [];
    p0Events = [];

    store = new MaintenanceStore(defaultMaintenanceDbPath(tempRoot), {
      now: () => new Date('2026-12-09T09:00:00.000Z'),
    });
    server = new MaintenanceOpenApiServer({
      store,
      userDataPath: tempRoot,
      safeStorage: createFakeSafeStorage(true),
      preferredPort: 0,
      discoveryFilePath,
      mcpBridgeScriptPath: resolve(process.cwd(), 'scripts', 'maintenance-mcp-bridge.mjs'),
      nodeExecutablePath: process.execPath,
      antigravityMcpConfigPath,
      onMutation: (ev) => mutationEvents.push(ev),
      onP0Discovered: (proj, items) =>
        p0Events.push({ projectName: proj.name, titles: items.map((i) => i.title) }),
      now: () => new Date('2026-12-09T09:30:00.000Z'),
    });
  });

  afterEach(async () => {
    await server.dispose();
    store.close();
    if (tempRoot) {
      await rm(tempRoot, { recursive: true, force: true });
    }
  });

  it('enforces strict loopback security (Bearer auth, anti-proxy/browser/Host guards, 0600 files, clean teardown)', async () => {
    const status = await server.startIfEnabled();
    expect(status.running).toBe(true);
    expect(status.host).toBe('127.0.0.1');
    expect(status.port).toBeGreaterThan(0);
    expect(status.token).toMatch(/^sfm_[0-9a-f]{48}$/);
    expect(status.tokenMasked).toContain('••••••');

    // Verify 0o600 permissions on discovery file and encrypted token file
    const discStat = await stat(discoveryFilePath);
    expect(discStat.mode & 0o777).toBe(0o600);
    const tokenFileStat = await stat(join(tempRoot, 'maintenance-open-api-token.enc'));
    expect(tokenFileStat.mode & 0o777).toBe(0o600);

    const token = status.token!;
    const port = status.port;

    // 1. Missing token -> 401
    const noAuth = await sendRawHttpRequest({
      port,
      method: 'GET',
      path: '/api/v1/open/maintenance/projects',
    });
    expect(noAuth.statusCode).toBe(401);

    // 2. Wrong token -> 401
    const badAuth = await sendRawHttpRequest({
      port,
      method: 'GET',
      path: '/api/v1/open/maintenance/projects',
      headers: { Authorization: 'Bearer sfm_wrong_token' },
    });
    expect(badAuth.statusCode).toBe(401);

    // 3. Reverse-proxy forwarding header -> 403
    const proxyHeaderCases: ReadonlyArray<Record<string, string>> = [
      { 'X-Forwarded-For': '203.0.113.5' },
      { Forwarded: 'for=203.0.113.5' },
      { 'CF-Connecting-IP': '203.0.113.5' },
      { 'Tailscale-User-Login': 'attacker@example.com' },
    ];
    for (const badHeader of proxyHeaderCases) {
      const res = await sendRawHttpRequest({
        port,
        method: 'GET',
        path: '/api/v1/open/maintenance/projects',
        headers: { Authorization: `Bearer ${token}`, ...badHeader },
      });
      expect(res.statusCode).toBe(403);
    }

    // 4. Browser CORS/fetch headers -> 403
    const browserHeaderCases: ReadonlyArray<Record<string, string>> = [
      { Origin: 'https://evil.example' },
      { 'Sec-Fetch-Site': 'cross-site' },
    ];
    for (const browserHdr of browserHeaderCases) {
      const res = await sendRawHttpRequest({
        port,
        method: 'GET',
        path: '/api/v1/open/maintenance/projects',
        headers: { Authorization: `Bearer ${token}`, ...browserHdr },
      });
      expect(res.statusCode).toBe(403);
    }

    // 5. DNS rebinding / spoofed Host header -> 403
    const badHost = await sendRawHttpRequest({
      port,
      method: 'GET',
      path: '/api/v1/open/maintenance/projects',
      headers: {
        Host: `rebind.attacker.example:${port}`,
        Authorization: `Bearer ${token}`,
      },
    });
    expect(badHost.statusCode).toBe(403);

    // 6. Valid Bearer + loopback Host -> 200
    const okRes = await sendRawHttpRequest({
      port,
      method: 'GET',
      path: '/api/v1/open/maintenance/health',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(okRes.statusCode).toBe(200);
    expect(okRes.json).toEqual(expect.objectContaining({ ok: true, version: 1 }));

    // 7. Rotate token -> old token rejected, new token accepted, discovery file updated
    const rotated = await server.rotateToken();
    expect(rotated.token).not.toBe(token);
    const oldTokenRes = await sendRawHttpRequest({
      port,
      method: 'GET',
      path: '/api/v1/open/maintenance/health',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(oldTokenRes.statusCode).toBe(401);
    const newTokenRes = await sendRawHttpRequest({
      port,
      method: 'GET',
      path: '/api/v1/open/maintenance/health',
      headers: { Authorization: `Bearer ${rotated.token!}` },
    });
    expect(newTokenRes.statusCode).toBe(200);

    const discContent = JSON.parse(await readFile(discoveryFilePath, 'utf8')) as { token: string };
    expect(discContent.token).toBe(rotated.token);

    // 8. Disabling stops server and removes discovery file cleanly
    const disabled = await server.setEnabled(false);
    expect(disabled.running).toBe(false);
    expect(disabled.enabled).toBe(false);
    await expect(stat(discoveryFilePath)).rejects.toThrow();
  });

  it('fails closed when safeStorage is unavailable instead of writing plaintext token', async () => {
    const failServer = new MaintenanceOpenApiServer({
      store,
      userDataPath: join(tempRoot, 'fail-closed'),
      safeStorage: createFakeSafeStorage(false),
      preferredPort: 0,
      discoveryFilePath: join(tempRoot, 'fail-closed', 'api.json'),
      antigravityMcpConfigPath: join(tempRoot, 'fail-closed', 'mcp.json'),
    });
    try {
      await expect(failServer.startIfEnabled()).rejects.toThrow(/safeStorage/);
      expect(failServer.getStatus().running).toBe(false);
    } finally {
      await failServer.dispose();
    }

    // When disabled in SQLite settings, startIfEnabled must NOT write/fail on safeStorage
    store.setSetting('open_api_enabled', '0');
    const disabledServer = new MaintenanceOpenApiServer({
      store,
      userDataPath: join(tempRoot, 'disabled-no-keychain'),
      safeStorage: createFakeSafeStorage(false),
      preferredPort: 0,
      discoveryFilePath: join(tempRoot, 'disabled-no-keychain', 'api.json'),
      antigravityMcpConfigPath: join(tempRoot, 'disabled-no-keychain', 'mcp.json'),
    });
    try {
      const disabledStatus = await disabledServer.startIfEnabled();
      expect(disabledStatus.enabled).toBe(false);
      expect(disabledStatus.running).toBe(false);
      expect(disabledStatus.error).toBeNull();
    } finally {
      store.setSetting('open_api_enabled', '1');
      await disabledServer.dispose();
    }
  });

  it('supports subdirectory repoPath matching, semantic dedup, dryRun, verifyFiles, standupLine protection, and closed-loop PATCH', async () => {
    const proj = store.createProject({
      name: 'demo-repo',
      repoPath: repoDir,
      defaultBranch: 'main',
    });
    store.createProject({
      name: 'demo-repo-extra',
      repoPath: siblingRepoDir,
      defaultBranch: 'main',
    });

    const status = await server.startIfEnabled();
    const headers = {
      Authorization: `Bearer ${status.token!}`,
      'Content-Type': 'application/json',
    };

    // 1. Dry-run from a subdirectory inside repoDir
    const dryRes = await sendRawHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/open/maintenance/ingest',
      headers,
      body: JSON.stringify({
        repoPath: join(repoDir, 'packages', 'api'),
        dryRun: true,
        verifyFiles: true,
        items: [
          {
            title: '为 Webhook 回调增加幂等键校验',
            standupLine: '保障外部回调幂等处理，避免重复记账',
            summary: '- **现状与证据**：入口无幂等校验',
            category: 'stability',
            priority: 'critical',
            effort: 'small',
            files: ['packages/api/webhook.ts', 'packages/api/nonexistent.ts', '../../etc/passwd'],
          },
        ],
      }),
    });
    expect(dryRes.statusCode).toBe(200);
    const dryBody = dryRes.json as {
      ok: boolean;
      dryRun: boolean;
      projectId: string;
      added: number;
      warnings: string[];
    };
    expect(dryBody.ok).toBe(true);
    expect(dryBody.dryRun).toBe(true);
    expect(dryBody.projectId).toBe(proj.id);
    expect(dryBody.added).toBe(1);
    expect(dryBody.warnings.length).toBeGreaterThanOrEqual(2);
    // Nothing persisted during dry-run
    expect(store.listItems({ projectId: proj.id })).toHaveLength(0);

    // 2. Real ingest with addToToday + verifyFiles
    const ingestRes = await sendRawHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/open/maintenance/ingest',
      headers,
      body: JSON.stringify({
        repoPath: join(repoDir, 'packages', 'api'),
        verifyFiles: true,
        addToToday: true,
        items: [
          {
            title: '为 Webhook 回调增加幂等键校验',
            standupLine: '保障外部回调幂等处理，避免重复记账',
            summary: '- **现状与证据**：入口无幂等校验',
            category: 'stability',
            priority: 'critical',
            effort: 'small',
            files: ['packages/api/webhook.ts', '../../etc/passwd'],
          },
          {
            title: '补齐审计日志归档分页索引',
            standupLine: '优化审计日志查询速度，减少大数据量卡顿',
            category: 'perf',
            priority: 'high',
            files: ['packages/api/webhook.ts'],
          },
        ],
      }),
    });
    expect(ingestRes.statusCode).toBe(200);
    const ingestBody = ingestRes.json as {
      ok: boolean;
      added: number;
      addedItems: Array<{ id: string; priority: string; category: string; effort: string; files: string[]; status: string; sourceKind: string }>;
    };
    expect(ingestBody.added).toBe(2);
    const p0Item = ingestBody.addedItems.find((i) => i.priority === 'P0');
    expect(p0Item).toBeDefined();
    expect(p0Item?.category).toBe('reliability');
    expect(p0Item?.effort).toBe('S');
    expect(p0Item?.status).toBe('today');
    expect(p0Item?.sourceKind).toBe('external_api');
    expect(p0Item?.files).toEqual(['packages/api/webhook.ts']);
    expect(mutationEvents.some((e) => e.kind === 'items_changed' && e.projectId === proj.id)).toBe(true);
    expect(p0Events).toHaveLength(1);
    expect(p0Events[0]?.titles).toContain('为 Webhook 回调增加幂等键校验');

    // 3. Semantic deduplication catches reworded duplicate & protects today/done items
    const dupRes = await sendRawHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/open/maintenance/ingest',
      headers,
      body: JSON.stringify({
        projectSlug: proj.slug,
        items: [
          {
            title: 'Webhook 回调入口缺少幂等键校验',
            files: ['packages/api/webhook.ts'],
          },
        ],
      }),
    });
    expect(dupRes.statusCode).toBe(200);
    const dupBody = dupRes.json as { added: number; skipped: number; skippedItems: Array<{ reason: string }> };
    expect(dupBody.added).toBe(0);
    expect(dupBody.skipped).toBe(1);
    expect(dupBody.skippedItems[0]?.reason).toBe('protected_status');

    // 4. PATCH item closed-loop: mark done with resolutionCommit + prUrl + appendNotes
    const patchRes = await sendRawHttpRequest({
      port: status.port,
      method: 'PATCH',
      path: `/api/v1/open/maintenance/items/${p0Item!.id}`,
      headers,
      body: JSON.stringify({
        status: 'done',
        resolutionCommit: 'a1b2c3d4',
        resolutionNote: 'Added idempotency_key unique index and unit tests',
        prUrl: 'https://github.com/example/demo-repo/pull/42',
        appendNotes: 'Verified with 12 concurrent retry tests',
      }),
    });
    expect(patchRes.statusCode).toBe(200);
    const updatedItem = store.getItemById(p0Item!.id);
    expect(updatedItem?.status).toBe('done');
    expect(updatedItem?.resolutionCommit).toBe('a1b2c3d4');
    expect(updatedItem?.prUrl).toBe('https://github.com/example/demo-repo/pull/42');
    expect(updatedItem?.notes).toContain('Verified with 12 concurrent retry tests');

    // 5. GET standup reflects today's items with product standupLine
    const standupRes = await sendRawHttpRequest({
      port: status.port,
      method: 'GET',
      path: `/api/v1/open/maintenance/standup?projectSlug=${proj.slug}&format=compact`,
      headers: { Authorization: `Bearer ${status.token!}` },
    });
    expect(standupRes.statusCode).toBe(200);
    const standupBody = standupRes.json as { ok: boolean; text: string; itemCount: number };
    expect(standupBody.itemCount).toBe(2);
    expect(standupBody.text).toContain('保障外部回调幂等处理，避免重复记账');
  });

  it('handles Streamable HTTP MCP (/mcp) and real stdio maintenance-mcp-bridge.mjs child process across token rotation', async () => {
    const syncSpy = vi.fn().mockReturnValue({
      ok: true as const,
      started: true,
      message: '已启动增量同步',
    });
    await server.dispose();
    server = new MaintenanceOpenApiServer({
      store,
      syncService: { triggerSync: syncSpy },
      userDataPath: tempRoot,
      safeStorage: createFakeSafeStorage(true),
      preferredPort: 0,
      discoveryFilePath,
      mcpBridgeScriptPath: resolve(process.cwd(), 'scripts', 'maintenance-mcp-bridge.mjs'),
      nodeExecutablePath: process.execPath,
      antigravityMcpConfigPath,
    });
    const proj = store.createProject({
      name: 'demo-repo',
      repoPath: repoDir,
      defaultBranch: 'main',
    });

    const status = await server.startIfEnabled();

    // Direct HTTP MCP GET returns 405
    const getMcp = await sendRawHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/mcp',
      headers: { Authorization: `Bearer ${status.token!}` },
    });
    expect(getMcp.statusCode).toBe(405);

    // Spawn the real stdio MCP bridge script pointing at our temp discovery file
    const bridgePath = resolve(process.cwd(), 'scripts', 'maintenance-mcp-bridge.mjs');
    const child = spawn(process.execPath, [bridgePath], {
      env: {
        ...process.env,
        SPACEFOLD_MAINTENANCE_API_CONFIG: discoveryFilePath,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const rl = createInterface({ input: child.stdout });
    const pendingWaiters: Array<(line: string) => void> = [];
    const bufferedLines: string[] = [];
    rl.on('line', (line) => {
      const waiter = pendingWaiters.shift();
      if (waiter) {
        waiter(line);
      } else {
        bufferedLines.push(line);
      }
    });

    const nextRpcLine = (): Promise<Record<string, unknown>> =>
      new Promise((resolvePromise, rejectPromise) => {
        const buffered = bufferedLines.shift();
        if (buffered !== undefined) {
          resolvePromise(JSON.parse(buffered) as Record<string, unknown>);
          return;
        }
        const timer = setTimeout(() => rejectPromise(new Error('MCP bridge timeout')), 5_000);
        pendingWaiters.push((line) => {
          clearTimeout(timer);
          resolvePromise(JSON.parse(line) as Record<string, unknown>);
        });
      });

    const sendRpc = (msg: Record<string, unknown>): void => {
      child.stdin.write(`${JSON.stringify(msg)}\n`);
    };

    try {
      // 1. initialize
      sendRpc({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
      });
      const initRes = await nextRpcLine();
      expect(initRes.id).toBe(1);
      expect((initRes.result as { serverInfo: { name: string } }).serverInfo.name).toBe(
        'spacefold-maintenance',
      );

      // 2. notifications/initialized (no stdout response expected)
      sendRpc({ jsonrpc: '2.0', method: 'notifications/initialized' });

      // 3. tools/list
      sendRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
      const toolsRes = await nextRpcLine();
      const tools = (toolsRes.result as { tools: Array<{ name: string }> }).tools;
      expect(tools.map((t) => t.name)).toEqual([
        'maintenance_list_projects',
        'maintenance_list_items',
        'maintenance_get_item',
        'maintenance_ingest_issues',
        'maintenance_update_item',
        'maintenance_get_standup',
        'maintenance_trigger_sync',
      ]);

      // 4. tools/call -> maintenance_ingest_issues
      sendRpc({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'maintenance_ingest_issues',
          arguments: {
            repoPath: repoDir,
            items: [
              {
                title: '清理过期 SSE 死连接避免内存缓慢增长',
                standupLine: '优化实时推送连接回收，保障长运行稳定性',
                category: 'reliability',
                priority: 'P1',
                effort: 'S',
                files: ['packages/api/webhook.ts'],
              },
            ],
          },
        },
      });
      const ingestRpc = await nextRpcLine();
      const ingestPayload = JSON.parse(
        (ingestRpc.result as { content: Array<{ text: string }>; isError: boolean }).content[0]!
          .text,
      ) as { ok: boolean; added: number; projectId: string };
      expect(ingestPayload.ok).toBe(true);
      expect(ingestPayload.added).toBe(1);
      expect(ingestPayload.projectId).toBe(proj.id);

      // 5. Rotate server token WITHOUT restarting the bridge process -> next call auto-reloads new token!
      await server.rotateToken();

      sendRpc({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'maintenance_list_items',
          arguments: { repoPath: repoDir, status: 'open' },
        },
      });
      const listRpc = await nextRpcLine();
      const listPayload = JSON.parse(
        (listRpc.result as { content: Array<{ text: string }> }).content[0]!.text,
      ) as { ok: boolean; total: number };
      expect(listPayload.ok).toBe(true);
      expect(listPayload.total).toBe(1);

      // 6. Trigger sync via MCP tool
      sendRpc({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'maintenance_trigger_sync',
          arguments: { projectSlug: proj.slug, mode: 'verify_only' },
        },
      });
      const syncRpc = await nextRpcLine();
      expect((syncRpc.result as { isError: boolean }).isError).toBe(false);
      expect(syncSpy).toHaveBeenCalledWith(proj.id, 'verify_only', {
        auditLens: undefined,
        focusOverride: undefined,
      });

      // 7. Batch JSON-RPC request over stdio bridge works cleanly
      child.stdin.write(
        `${JSON.stringify([
          { jsonrpc: '2.0', id: 50, method: 'ping' },
          { jsonrpc: '2.0', method: 'notifications/initialized' },
        ])}\n`,
      );
      const batchRes = (await nextRpcLine()) as unknown as Array<{ id: number; result: unknown }>;
      expect(Array.isArray(batchRes)).toBe(true);
      expect(batchRes).toHaveLength(1);
      expect(batchRes[0]?.id).toBe(50);

      // 8. Stop server -> bridge returns helpful JSON-RPC -32001 error cleanly
      await server.setEnabled(false);
      sendRpc({ jsonrpc: '2.0', id: 6, method: 'ping' });
      const offlineRpc = await nextRpcLine();
      expect((offlineRpc.error as { code: number }).code).toBe(-32001);
    } finally {
      rl.close();
      child.kill('SIGTERM');
    }
  });

  it('rejects invalid list status, handles MCP parse/batch/id preservation, matches Git worktrees, normalizes verified absolute paths, and safely syncs Antigravity MCP config', async () => {
    // Create a linked Git worktree pointing back to repoDir/.git/worktrees/feat-wt
    await mkdir(join(repoDir, '.git', 'worktrees', 'feat-wt'), { recursive: true });
    await writeFile(join(repoDir, '.git', 'worktrees', 'feat-wt', 'commondir'), '../..\n', 'utf8');
    const wtDir = join(tempRoot, '.worktrees', 'demo-feat');
    await mkdir(join(wtDir, 'packages', 'api'), { recursive: true });
    await writeFile(
      join(wtDir, '.git'),
      `gitdir: ${join(repoDir, '.git', 'worktrees', 'feat-wt')}\n`,
      'utf8',
    );
    // Create an out-of-repo symlink inside repoDir to verify symlink escape guard
    const outsideSecret = join(tempRoot, 'outside-secret.txt');
    await writeFile(outsideSecret, 'secret', 'utf8');
    await symlink(outsideSecret, join(repoDir, 'packages', 'api', 'escape.txt'));

    const proj = store.createProject({
      name: 'demo-repo',
      repoPath: repoDir,
      defaultBranch: 'main',
    });
    const status = await server.startIfEnabled();
    const headers = {
      Authorization: `Bearer ${status.token!}`,
      'Content-Type': 'application/json',
    };

    // 1. Invalid status query param fails closed with 400 invalid_status
    const badStatus = await sendRawHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/open/maintenance/items?status=not_a_real_status',
      headers: { Authorization: `Bearer ${status.token!}` },
    });
    expect(badStatus.statusCode).toBe(400);
    expect((badStatus.json as { error: string }).error).toBe('invalid_status');

    // 2. MCP malformed JSON returns JSON-RPC -32700; invalid request preserves id; batch array works
    const badMcpJson = await sendRawHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/mcp',
      headers,
      body: '{invalid json',
    });
    expect(badMcpJson.statusCode).toBe(400);
    expect((badMcpJson.json as { jsonrpc: string; error: { code: number } }).jsonrpc).toBe('2.0');
    expect((badMcpJson.json as { error: { code: number } }).error.code).toBe(-32700);

    const invalidMethodWithId = await sendRawHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/mcp',
      headers,
      body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: '' }),
    });
    expect(invalidMethodWithId.statusCode).toBe(400);
    expect((invalidMethodWithId.json as { id: number; error: { code: number } }).id).toBe(99);
    expect((invalidMethodWithId.json as { error: { code: number } }).error.code).toBe(-32600);

    const mcpBatch = await sendRawHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/mcp',
      headers,
      body: JSON.stringify([
        { jsonrpc: '2.0', id: 10, method: 'ping' },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
      ]),
    });
    expect(mcpBatch.statusCode).toBe(200);
    expect(mcpBatch.json).toEqual([{ jsonrpc: '2.0', id: 10, result: {} }]);

    // 3. Ingest from Git worktree subdirectory + absolute in-repo path normalized to relative + symlink escape stripped
    const wtIngest = await sendRawHttpRequest({
      port: status.port,
      method: 'POST',
      path: '/api/v1/open/maintenance/ingest',
      headers,
      body: JSON.stringify({
        repoPath: join(wtDir, 'packages', 'api'),
        verifyFiles: true,
        items: [
          {
            title: '为工单回调增加幂等防重检查',
            standupLine: '防止工单回调并发重复触发',
            file: join(repoDir, 'packages', 'api', 'webhook.ts'),
          },
          {
            title: '拦截符号链接越界读取风险',
            files: ['packages/api/escape.txt', 'packages/api/webhook.ts'],
          },
        ],
      }),
    });
    expect(wtIngest.statusCode).toBe(200);
    const wtBody = wtIngest.json as {
      ok: boolean;
      projectId: string;
      added: number;
      addedItems: Array<{ id: string; files: string[] }>;
      warnings: string[];
    };
    expect(wtBody.projectId).toBe(proj.id);
    expect(wtBody.added).toBe(2);
    // Absolute path normalized to POSIX relative path (never leaking local root)
    expect(wtBody.addedItems[0]?.files).toEqual(['packages/api/webhook.ts']);
    // Symlink escaping repo root stripped cleanly with warning
    expect(wtBody.addedItems[1]?.files).toEqual(['packages/api/webhook.ts']);
    expect(wtBody.warnings.some((w) => w.includes('符号链接'))).toBe(true);

    // 4. GET /items/:id & GET /standup?projectName=...
    const itemId = wtBody.addedItems[0]!.id;
    const getItemRes = await sendRawHttpRequest({
      port: status.port,
      method: 'GET',
      path: `/api/v1/open/maintenance/items/${itemId}`,
      headers: { Authorization: `Bearer ${status.token!}` },
    });
    expect(getItemRes.statusCode).toBe(200);
    expect((getItemRes.json as { item: { id: string } }).item.id).toBe(itemId);

    const standupByName = await sendRawHttpRequest({
      port: status.port,
      method: 'GET',
      path: '/api/v1/open/maintenance/standup?projectName=demo-repo&format=compact',
      headers: { Authorization: `Bearer ${status.token!}` },
    });
    expect(standupByName.statusCode).toBe(200);

    // 5. One-click Antigravity MCP config install/uninstall preserves existing servers & fails closed on invalid JSON
    await mkdir(join(tempRoot, 'agy-config'), { recursive: true });
    await writeFile(
      antigravityMcpConfigPath,
      JSON.stringify({ mcpServers: { existingTool: { command: '/usr/bin/env', args: ['tool'] } } }),
      'utf8',
    );
    expect(server.getStatus().antigravityMcpState).toBe('not_installed');

    const installed = await server.syncAntigravityMcp('install');
    expect(installed.antigravityMcpState).toBe('installed');
    const writtenConfig = JSON.parse(await readFile(antigravityMcpConfigPath, 'utf8')) as {
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    expect(writtenConfig.mcpServers.existingTool).toEqual({
      command: '/usr/bin/env',
      args: ['tool'],
    });
    expect(writtenConfig.mcpServers['spacefold-maintenance']).toEqual({
      command: process.execPath,
      args: [resolve(process.cwd(), 'scripts', 'maintenance-mcp-bridge.mjs')],
    });

    const uninstalled = await server.syncAntigravityMcp('uninstall');
    expect(uninstalled.antigravityMcpState).toBe('not_installed');
    const afterUninstall = JSON.parse(await readFile(antigravityMcpConfigPath, 'utf8')) as {
      mcpServers: Record<string, unknown>;
    };
    expect(afterUninstall.mcpServers.existingTool).toBeDefined();
    expect(afterUninstall.mcpServers['spacefold-maintenance']).toBeUndefined();

    // Fail closed when existing mcp_config.json is malformed JSON
    await writeFile(antigravityMcpConfigPath, '{ broken json', 'utf8');
    expect(server.getStatus().antigravityMcpState).toBe('config_error');
    await expect(server.syncAntigravityMcp('install')).rejects.toThrow(/不是合法 JSON/);
  });
});
