import { afterEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { z } from 'zod';
import {
  MAX_AGY_PROMPT_IMAGE_BYTES,
  type AgyPushEvent,
} from '../../shared/types';
import {
  AgyAcpBridgeService,
  type AcpChildProcessLike,
} from './agy-acp-bridge';

const WireObjectSchema = z.record(z.string(), z.unknown());

class FakeAcpChild extends EventEmitter implements AcpChildProcessLike {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly receivedMessages: Array<Record<string, unknown>> = [];
  readonly killSignals: Array<NodeJS.Signals | number | undefined> = [];
  private stdinBuf = '';

  constructor(private readonly onClientMessage?: (msg: Record<string, unknown>, child: FakeAcpChild) => void) {
    super();
    this.stdin.on('data', (chunk: Buffer | string) => {
      this.stdinBuf += chunk.toString();
      const lines = this.stdinBuf.split(/\r?\n/);
      this.stdinBuf = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const parsedJson: unknown = JSON.parse(trimmed);
        const parsed = WireObjectSchema.parse(parsedJson);
        this.receivedMessages.push(parsed);
        this.onClientMessage?.(parsed, this);
      }
    });
  }

  emitServerLine(payload: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify(payload)}\n`);
  }

  simulateCrash(code: number = 1, stderrText?: string): void {
    if (stderrText) {
      this.stderr.write(stderrText);
    }
    this.emit('exit', code, null);
    this.emit('close', code, null);
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killSignals.push(signal);
    return true;
  }
}

const tempDirs: string[] = [];

async function createTempWorkspace(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'agy-acp-ws-'));
  tempDirs.push(dir);
  return dir;
}

async function flushMicrotasks(rounds: number = 6): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('AgyAcpBridgeService', () => {
  it('stays lazy on getStatus and spawns official `agy acp --stdio` without dangerous flags', async () => {
    const wsDir = await createTempWorkspace();
    const spawnedCalls: Array<{ binPath: string; args: readonly string[] }> = [];
    const events: AgyPushEvent[] = [];

    const bridge = new AgyAcpBridgeService({
      homeDir: wsDir,
      probeVersion: async () => '1.5.25',
      onEvent: (ev) => events.push(ev),
      spawnProcess: (binPath, args) => {
        spawnedCalls.push({ binPath, args });
        return new FakeAcpChild((msg, child) => {
          if (msg.method === 'initialize') {
            child.emitServerLine({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: 1,
                agentInfo: { name: 'Antigravity ACP Server', version: '1.5.25' },
              },
            });
          } else if (msg.method === 'session/new') {
            child.emitServerLine({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                sessionId: 'sess-1',
                models: {
                  currentModelId: 'gemini-4-neon-high',
                  availableModels: [{ modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' }],
                },
                modes: {
                  currentModeId: 'default',
                  availableModes: [
                    { id: 'default', name: 'Default', description: 'Ask' },
                    { id: 'auto', name: 'Auto', description: 'Auto' },
                  ],
                },
              },
            });
          } else if (msg.method === 'session/set_mode') {
            child.emitServerLine({ jsonrpc: '2.0', id: msg.id, result: {} });
          }
        });
      },
    });

    const status = await bridge.getStatus();
    expect(status.available).toBe(true);
    expect(status.version).toBe('1.5.25');
    expect(spawnedCalls).toHaveLength(0); // Lazy: no ACP process spawned yet

    // Rejects invalid cwd
    const badCwd = await bridge.createSession({ cwd: 'relative/path' });
    expect(badCwd.ok).toBe(false);
    if (!badCwd.ok) {
      expect(badCwd.status).toBe(400);
    }

    const created = await bridge.createSession({ cwd: wsDir, modeId: 'auto' });
    expect(created.ok).toBe(true);
    expect(spawnedCalls).toHaveLength(1);
    expect(spawnedCalls[0]?.args).toEqual([
      'acp',
      '--stdio',
      '--app-data-dir',
      'antigravity-mobile',
    ]);
    expect(spawnedCalls[0]?.args).not.toContain('--dangerously-skip-permissions');
    if (created.ok) {
      expect(created.session.sessionId).toBe('sess-1');
      expect(created.session.modeId).toBe('auto');
      expect(created.session.modelId).toBe('gemini-4-neon-high');
    }

    bridge.dispose();
  });

  it('streams thinking/text/tool_call/usage updates, validates images, and enforces 409 concurrent prompt guard', async () => {
    const wsDir = await createTempWorkspace();
    const events: AgyPushEvent[] = [];
    const childRef: { current: FakeAcpChild | null } = { current: null };
    let promptRpcId: unknown = null;

    const bridge = new AgyAcpBridgeService({
      homeDir: wsDir,
      onEvent: (ev) => events.push(ev),
      spawnProcess: () => {
        const child = new FakeAcpChild((msg, self) => {
          if (msg.method === 'initialize') {
            self.emitServerLine({
              jsonrpc: '2.0',
              id: msg.id,
              result: { protocolVersion: 1, agentInfo: { version: '1.5.25' } },
            });
          } else if (msg.method === 'session/new') {
            self.emitServerLine({
              jsonrpc: '2.0',
              id: msg.id,
              result: { sessionId: 'sess-stream' },
            });
          } else if (msg.method === 'session/prompt') {
            promptRpcId = msg.id;
          }
        });
        childRef.current = child;
        return child;
      },
    });

    const created = await bridge.createSession({ cwd: wsDir });
    expect(created.ok).toBe(true);

    // Oversized image (>10MB) rejected with 413
    const hugeBase64 = Buffer.alloc(MAX_AGY_PROMPT_IMAGE_BYTES + 4, 1).toString('base64');
    const oversized = await bridge.sendPrompt('sess-stream', {
      text: 'check image',
      images: [{ dataBase64: hugeBase64, mimeType: 'image/png' }],
    });
    expect(oversized.ok).toBe(false);
    if (!oversized.ok) {
      expect(oversized.status).toBe(413);
      expect(oversized.error).toBe('image_too_large');
    }

    // Valid prompt with small PNG image
    const tinyPngBase64 = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]).toString('base64');
    const [p1, p2] = await Promise.all([
      bridge.sendPrompt('sess-stream', {
        text: 'Inspect repo',
        images: [{ dataBase64: tinyPngBase64, mimeType: 'image/png' }],
      }),
      bridge.sendPrompt('sess-stream', {
        text: 'Second concurrent prompt',
        images: [],
      }),
    ]);

    expect(p1.ok).toBe(true);
    expect(p2.ok).toBe(false);
    if (!p2.ok) {
      expect(p2.status).toBe(409);
      expect(p2.error).toBe('session_busy');
    }

    await flushMicrotasks();
    expect(promptRpcId).not.toBeNull();

    const activeChild = childRef.current;
    expect(activeChild).not.toBeNull();
    if (!activeChild) return;

    const sentPromptMsg = activeChild.receivedMessages.find((m) => m.method === 'session/prompt');
    expect(sentPromptMsg?.params).toEqual({
      sessionId: 'sess-stream',
      prompt: [
        { type: 'text', text: 'Inspect repo' },
        { type: 'image', data: tinyPngBase64, mimeType: 'image/png' },
      ],
    });

    // Stream thinking + tool call + tool update + answer + usage + finish
    activeChild.emitServerLine({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-stream',
        update: {
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'Planning check...' },
        },
      },
    });
    activeChild.emitServerLine({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-stream',
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'tc-1',
          name: 'run_command',
          title: 'Run tests',
          kind: 'execute',
          status: 'in_progress',
          rawInput: { command: 'pnpm test' },
        },
      },
    });
    activeChild.emitServerLine({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-stream',
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'tc-1',
          status: 'completed',
          rawOutput: 'All tests passed',
        },
      },
    });
    activeChild.emitServerLine({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-stream',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'Everything is green!' },
        },
      },
    });
    activeChild.emitServerLine({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-stream',
        update: {
          sessionUpdate: 'usage_update',
          used: 1200,
          size: 100000,
        },
      },
    });
    activeChild.emitServerLine({
      jsonrpc: '2.0',
      id: promptRpcId,
      result: { stopReason: 'end_turn' },
    });

    await flushMicrotasks();

    const detail = await bridge.getSessionDetail('sess-stream');
    expect(detail.ok).toBe(true);
    if (detail.ok) {
      expect(detail.session.status).toBe('idle');
      expect(detail.session.usage?.usedTokens).toBe(1200);
      expect(detail.session.usage?.maxTokens).toBe(100000);
      const assistant = detail.session.messages[1];
      expect(assistant?.thinking).toBe('Planning check...');
      expect(assistant?.text).toBe('Everything is green!');
      expect(assistant?.streaming).toBe(false);
      expect(assistant?.toolCalls).toHaveLength(1);
      expect(assistant?.toolCalls[0]?.status).toBe('completed');
      expect(assistant?.toolCalls[0]?.outputPreview).toBe('All tests passed');
    }

    expect(events.some((e) => e.type === 'agy_message_delta' && e.channel === 'thinking')).toBe(true);
    expect(events.some((e) => e.type === 'agy_message_delta' && e.channel === 'text')).toBe(true);
    expect(events.some((e) => e.type === 'agy_tool_call')).toBe(true);
    expect(events.some((e) => e.type === 'agy_turn_finished' && e.stopReason === 'end_turn')).toBe(true);

    bridge.dispose();
  });

  it('preserves string and numeric JSON-RPC id types verbatim, enforces single-use pop, and handles all 4 permission decisions', async () => {
    const wsDir = await createTempWorkspace();
    const events: AgyPushEvent[] = [];
    const childRef: { current: FakeAcpChild | null } = { current: null };
    const setModeCalls: Array<Record<string, unknown>> = [];

    const bridge = new AgyAcpBridgeService({
      homeDir: wsDir,
      onEvent: (ev) => events.push(ev),
      spawnProcess: () => {
        const child = new FakeAcpChild((msg, self) => {
          if (msg.method === 'initialize') {
            self.emitServerLine({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
          } else if (msg.method === 'session/new') {
            self.emitServerLine({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                sessionId: 'sess-perm',
                modes: { currentModeId: 'default', availableModes: [] },
              },
            });
          } else if (msg.method === 'session/set_mode') {
            setModeCalls.push(msg);
            self.emitServerLine({ jsonrpc: '2.0', id: msg.id, result: {} });
          }
        });
        childRef.current = child;
        return child;
      },
    });

    await bridge.createSession({ cwd: wsDir });
    await bridge.sendPrompt('sess-perm', { text: 'run commands', images: [] });
    await flushMicrotasks();

    const activeChild = childRef.current;
    expect(activeChild).not.toBeNull();
    if (!activeChild) return;

    const permOptions = [
      { optionId: 'opt-allow', name: 'Allow once', kind: 'allow_once' },
      { optionId: 'opt-deny', name: 'Reject once', kind: 'reject_once' },
    ];

    // 1. STRING rpcId + allow_once + double-submit rejection
    activeChild.emitServerLine({
      jsonrpc: '2.0',
      id: 'perm-str-001',
      method: 'session/request_permission',
      params: {
        sessionId: 'sess-perm',
        toolCall: { toolCallId: 'tc-a', name: 'bash', kind: 'execute', title: 'Run git status', rawInput: { cmd: 'git status' } },
        options: permOptions,
      },
    });
    await flushMicrotasks();

    const req1 = events.find((e) => e.type === 'agy_permission_requested');
    expect(req1?.type).toBe('agy_permission_requested');
    if (!req1 || req1.type !== 'agy_permission_requested') return;

    const r1 = await bridge.respondPermission('sess-perm', req1.permission.permissionId, 'allow_once');
    expect(r1.ok).toBe(true);

    // Duplicate response must fail atomically with 404
    const r1Dup = await bridge.respondPermission('sess-perm', req1.permission.permissionId, 'allow_once');
    expect(r1Dup.ok).toBe(false);
    if (!r1Dup.ok) expect(r1Dup.status).toBe(404);

    const strReplies = activeChild.receivedMessages.filter((m) => m.id === 'perm-str-001');
    expect(strReplies).toHaveLength(1);
    expect(typeof strReplies[0]?.id).toBe('string');
    expect(strReplies[0]?.result).toEqual({
      outcome: { outcome: 'selected', optionId: 'opt-allow' },
    });

    // 2. NUMBER rpcId + deny
    activeChild.emitServerLine({
      jsonrpc: '2.0',
      id: 777,
      method: 'session/request_permission',
      params: {
        sessionId: 'sess-perm',
        toolCall: { toolCallId: 'tc-b', name: 'bash', kind: 'execute', title: 'rm -rf' },
        options: permOptions,
      },
    });
    await flushMicrotasks();
    const req2 = [...events].reverse().find((e) => e.type === 'agy_permission_requested');
    if (!req2 || req2.type !== 'agy_permission_requested') return;

    const r2 = await bridge.respondPermission('sess-perm', req2.permission.permissionId, 'deny');
    expect(r2.ok).toBe(true);
    const numReply = activeChild.receivedMessages.find((m) => m.id === 777);
    expect(typeof numReply?.id).toBe('number');
    expect(numReply?.result).toEqual({
      outcome: { outcome: 'selected', optionId: 'opt-deny' },
    });

    // 3. switch_auto approves current AND switches mode to `auto`
    activeChild.emitServerLine({
      jsonrpc: '2.0',
      id: 'perm-auto-3',
      method: 'session/request_permission',
      params: {
        sessionId: 'sess-perm',
        toolCall: { toolCallId: 'tc-c', name: 'edit_file', kind: 'edit', title: 'Edit app.ts' },
        options: permOptions,
      },
    });
    await flushMicrotasks();
    const req3 = [...events].reverse().find((e) => e.type === 'agy_permission_requested');
    if (!req3 || req3.type !== 'agy_permission_requested') return;

    const r3 = await bridge.respondPermission('sess-perm', req3.permission.permissionId, 'switch_auto');
    expect(r3.ok).toBe(true);
    if (r3.ok) {
      expect(r3.modeId).toBe('auto');
    }
    expect(
      setModeCalls.some((m) => {
        const parsedParams = WireObjectSchema.safeParse(m.params);
        return parsedParams.success && parsedParams.data.modeId === 'auto';
      }),
    ).toBe(true);

    // 4. allow_session approves current AND auto-approves subsequent requests silently
    activeChild.emitServerLine({
      jsonrpc: '2.0',
      id: 'perm-sess-4',
      method: 'session/request_permission',
      params: {
        sessionId: 'sess-perm',
        toolCall: { toolCallId: 'tc-d', name: 'bash', kind: 'execute', title: 'npm test' },
        options: permOptions,
      },
    });
    await flushMicrotasks();
    const req4 = [...events].reverse().find((e) => e.type === 'agy_permission_requested');
    if (!req4 || req4.type !== 'agy_permission_requested') return;

    const r4 = await bridge.respondPermission('sess-perm', req4.permission.permissionId, 'allow_session');
    expect(r4.ok).toBe(true);
    if (r4.ok) expect(r4.alwaysAllowInSession).toBe(true);

    const permEventsBefore = events.filter((e) => e.type === 'agy_permission_requested').length;
    activeChild.emitServerLine({
      jsonrpc: '2.0',
      id: 'perm-auto-silent-5',
      method: 'session/request_permission',
      params: {
        sessionId: 'sess-perm',
        toolCall: { toolCallId: 'tc-e', name: 'bash', kind: 'execute', title: 'echo ok' },
        options: permOptions,
      },
    });
    await flushMicrotasks();

    const permEventsAfter = events.filter((e) => e.type === 'agy_permission_requested').length;
    expect(permEventsAfter).toBe(permEventsBefore);
    const silentReply = activeChild.receivedMessages.find((m) => m.id === 'perm-auto-silent-5');
    expect(silentReply?.result).toEqual({
      outcome: { outcome: 'selected', optionId: 'opt-allow' },
    });

    // 5. Fail-closed deny when options ONLY contain allow_once (no reject/deny option):
    // MUST send `{ outcome: { outcome: 'cancelled' } }` and NEVER fall back to approving!
    await bridge.updateSessionConfig('sess-perm', { alwaysAllowInSession: false });
    activeChild.emitServerLine({
      jsonrpc: '2.0',
      id: 'perm-allow-only-6',
      method: 'session/request_permission',
      params: {
        sessionId: 'sess-perm',
        toolCall: { toolCallId: 'tc-f', name: 'bash', kind: 'execute', title: 'dangerous cmd' },
        options: [{ optionId: 'only-allow', name: 'Allow once', kind: 'allow_once' }],
      },
    });
    await flushMicrotasks();
    const req6 = [...events].reverse().find((e) => e.type === 'agy_permission_requested');
    expect(req6?.type).toBe('agy_permission_requested');
    if (!req6 || req6.type !== 'agy_permission_requested') return;

    const r6 = await bridge.respondPermission('sess-perm', req6.permission.permissionId, 'deny');
    expect(r6.ok).toBe(true);
    const denyFallbackReply = activeChild.receivedMessages.find((m) => m.id === 'perm-allow-only-6');
    expect(denyFallbackReply?.result).toEqual({
      outcome: { outcome: 'cancelled' },
    });
    // Atomic single-use pop still holds after cancelled-outcome deny
    const r6Dup = await bridge.respondPermission('sess-perm', req6.permission.permissionId, 'deny');
    expect(r6Dup.ok).toBe(false);
    if (!r6Dup.ok) expect(r6Dup.status).toBe(404);

    bridge.dispose();
  });

  it('fail-closes pending permissions on cancel and auto-restarts ACP process after unexpected crash', async () => {
    const wsDir = await createTempWorkspace();
    const events: AgyPushEvent[] = [];
    const children: FakeAcpChild[] = [];

    const bridge = new AgyAcpBridgeService({
      homeDir: wsDir,
      onEvent: (ev) => events.push(ev),
      spawnProcess: () => {
        const child = new FakeAcpChild((msg, self) => {
          if (msg.method === 'initialize') {
            self.emitServerLine({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
          } else if (msg.method === 'session/new') {
            self.emitServerLine({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-crash' } });
          } else if (msg.method === 'session/load') {
            self.emitServerLine({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: 'sess-crash',
                update: {
                  sessionUpdate: 'agent_message_chunk',
                  content: { type: 'text', text: 'Replayed after restart' },
                },
              },
            });
            self.emitServerLine({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'sess-crash' } });
          }
        });
        children.push(child);
        return child;
      },
    });

    await bridge.createSession({ cwd: wsDir });
    await bridge.sendPrompt('sess-crash', { text: 'Start task', images: [] });
    await flushMicrotasks();

    // Inject permission, then cancel -> must send cancelled outcome + session/cancel
    children[0]?.emitServerLine({
      jsonrpc: '2.0',
      id: 'perm-cancel-1',
      method: 'session/request_permission',
      params: {
        sessionId: 'sess-crash',
        toolCall: { toolCallId: 'tc-1', name: 'bash', kind: 'execute', title: 'sleep 10' },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      },
    });
    await flushMicrotasks();

    const cancelRes = await bridge.cancelSession('sess-crash');
    expect(cancelRes.ok).toBe(true);
    const cancelReply = children[0]?.receivedMessages.find((m) => m.id === 'perm-cancel-1');
    expect(cancelReply?.result).toEqual({ outcome: { outcome: 'cancelled' } });
    expect(children[0]?.receivedMessages.some((m) => m.method === 'session/cancel')).toBe(true);

    // Inject another permission, then crash the child process -> fail-closed cleanup
    children[0]?.emitServerLine({
      jsonrpc: '2.0',
      id: 'perm-crash-2',
      method: 'session/request_permission',
      params: {
        sessionId: 'sess-crash',
        toolCall: { toolCallId: 'tc-2', name: 'bash', kind: 'execute', title: 'crash' },
        options: [{ optionId: 'allow', name: 'Allow', kind: 'allow_once' }],
      },
    });
    await flushMicrotasks();

    children[0]?.simulateCrash(137, 'SIGKILL OOM');
    await flushMicrotasks();

    expect(
      events.some((e) => e.type === 'agy_turn_finished' && e.stopReason === 'process_exit'),
    ).toBe(true);

    // Next getSessionDetail must auto-restart ACP child #2 and call session/load
    const reloaded = await bridge.getSessionDetail('sess-crash');
    expect(reloaded.ok).toBe(true);
    expect(children).toHaveLength(2);
    if (reloaded.ok) {
      expect(reloaded.session.messages[0]?.text).toBe('Replayed after restart');
    }

    bridge.dispose();
    expect(children[1]?.killSignals).toContain('SIGTERM');
  });

  it('orders discovered workspaces by session -> desktop -> repo mtime DESC -> parent roots and filters noisy temp dirs', async () => {
    const fakeHome = await createTempWorkspace();
    const githubDir = join(fakeHome, 'Github');
    const workDir = join(fakeHome, 'Work');
    const desktopRepo = join(githubDir, 'desktop-recent');
    const newerRepo = join(githubDir, 'repo-newer');
    const olderRepo = join(workDir, 'repo-older');
    const hiddenRepo = join(githubDir, '.hidden-repo');
    const nodeMods = join(githubDir, 'node_modules');
    const noisyTmp = join(fakeHome, 'tmp.9VBEqd0G2X');

    await Promise.all([
      mkdir(desktopRepo, { recursive: true }),
      mkdir(newerRepo, { recursive: true }),
      mkdir(olderRepo, { recursive: true }),
      mkdir(hiddenRepo, { recursive: true }),
      mkdir(nodeMods, { recursive: true }),
      mkdir(noisyTmp, { recursive: true }),
    ]);

    const tOld = new Date('2026-01-01T00:00:00Z');
    const tNew = new Date('2026-06-01T00:00:00Z');
    await utimes(olderRepo, tOld, tOld);
    await utimes(newerRepo, tNew, tNew);

    const bridge = new AgyAcpBridgeService({
      homeDir: fakeHome,
      probeVersion: async () => '1.5.25',
      listDesktopWorkspaces: async () => [
        { path: noisyTmp, name: 'tmp.9VBEqd0G2X', source: 'desktop' },
        { path: desktopRepo, name: 'desktop-recent', source: 'desktop' },
      ],
    });

    const status = await bridge.getStatus();
    const names = status.workspaces.map((w) => w.name);

    // Desktop non-noisy workspace comes first, followed by scanned repos sorted by mtime DESC, then parent roots
    expect(names).not.toContain('tmp.9VBEqd0G2X');
    expect(names).not.toContain('.hidden-repo');
    expect(names).not.toContain('node_modules');
    expect(names.indexOf('desktop-recent')).toBe(0);
    expect(names.indexOf('repo-newer')).toBe(1);
    expect(names.indexOf('repo-older')).toBe(2);
    expect(names.indexOf('Github')).toBeGreaterThan(names.indexOf('repo-older'));

    // Default model catalog exposes multiple effort tiers before ACP spawn
    const neonIds = status.availableModels
      .filter((m) => m.modelId.startsWith('gemini-4-neon-'))
      .map((m) => m.modelId);
    expect(neonIds).toEqual(
      expect.arrayContaining([
        'gemini-4-neon-low',
        'gemini-4-neon-medium',
        'gemini-4-neon-high',
        'gemini-4-neon-xhigh',
      ]),
    );

    bridge.dispose();
  });

  it('lists directories strictly within homeDir, prioritizes git repos, and fail-closes on traversal or symlink escapes', async () => {
    const fakeHome = await createTempWorkspace();
    const outsideDir = await createTempWorkspace();
    const fakeHomeReal = await realpath(fakeHome);

    const githubDir = join(fakeHome, 'Github');
    const gitRepoDir = join(githubDir, 'alpha-git');
    const plainDir = join(githubDir, 'beta-plain');
    const hiddenDir = join(githubDir, '.secret');
    const escapeLink = join(githubDir, 'escape-link');
    const plainFile = join(githubDir, 'README.md');

    await Promise.all([
      mkdir(join(gitRepoDir, '.git'), { recursive: true }),
      mkdir(plainDir, { recursive: true }),
      mkdir(hiddenDir, { recursive: true }),
    ]);
    await writeFile(plainFile, '# hi', 'utf8');
    await symlink(outsideDir, escapeLink);

    const bridge = new AgyAcpBridgeService({ homeDir: fakeHome });

    // Default listing starts at homeDir with parentPath === null and Github in quickRoots
    const homeRes = await bridge.listDirectories();
    expect(homeRes.ok).toBe(true);
    if (homeRes.ok) {
      expect(homeRes.listing.currentPath).toBe(fakeHomeReal);
      expect(homeRes.listing.parentPath).toBeNull();
      expect(homeRes.listing.quickRoots.map((r) => r.name)).toContain('Github');
    }

    // Listing ~/Github prioritizes git repos first, hides dotfiles & escaped symlinks
    const ghRes = await bridge.listDirectories('~/Github');
    expect(ghRes.ok).toBe(true);
    if (ghRes.ok) {
      expect(ghRes.listing.parentPath).toBe(fakeHomeReal);
      expect(ghRes.listing.entries.map((e) => e.name)).toEqual(['alpha-git', 'beta-plain']);
      expect(ghRes.listing.entries[0]?.isGitRepo).toBe(true);
      expect(ghRes.listing.entries[1]?.isGitRepo).toBe(false);
    }

    // Traversal outside homeDir must fail closed with 403
    const traversalRes = await bridge.listDirectories(`${fakeHome}/..`);
    expect(traversalRes.ok).toBe(false);
    if (!traversalRes.ok) {
      expect(traversalRes.status).toBe(403);
      expect(traversalRes.error).toBe('path_outside_home');
    }

    // Absolute path outside homeDir fails closed with 403
    const outsideRes = await bridge.listDirectories(outsideDir);
    expect(outsideRes.ok).toBe(false);
    if (!outsideRes.ok) {
      expect(outsideRes.status).toBe(403);
      expect(outsideRes.error).toBe('path_outside_home');
    }

    // Symlink inside homeDir pointing outside fails closed with 403
    const symlinkRes = await bridge.listDirectories(escapeLink);
    expect(symlinkRes.ok).toBe(false);
    if (!symlinkRes.ok) {
      expect(symlinkRes.status).toBe(403);
      expect(symlinkRes.error).toBe('path_outside_home');
    }

    // Non-directory file fails closed with 400
    const fileRes = await bridge.listDirectories(plainFile);
    expect(fileRes.ok).toBe(false);
    if (!fileRes.ok) {
      expect(fileRes.status).toBe(400);
      expect(fileRes.error).toBe('not_a_directory');
    }

    bridge.dispose();
  });

  it('rejects createSession cwd outside homeDir (and symlinks escaping homeDir) with 403 fail-closed', async () => {
    const fakeHome = await createTempWorkspace();
    const outsideDir = await createTempWorkspace();
    const escapeLink = join(fakeHome, 'escape-cwd');
    await symlink(outsideDir, escapeLink);

    const bridge = new AgyAcpBridgeService({ homeDir: fakeHome });

    const outsideRes = await bridge.createSession({ cwd: outsideDir });
    expect(outsideRes.ok).toBe(false);
    if (!outsideRes.ok) {
      expect(outsideRes.status).toBe(403);
      expect(outsideRes.error).toBe('path_outside_home');
    }

    const symlinkRes = await bridge.createSession({ cwd: escapeLink });
    expect(symlinkRes.ok).toBe(false);
    if (!symlinkRes.ok) {
      expect(symlinkRes.status).toBe(403);
      expect(symlinkRes.error).toBe('path_outside_home');
    }

    bridge.dispose();
  });

  it('sends session/cancel on prompt timeout, ignores stray chunks, tombstones closed sessions, and caches discoverWorkspaces', async () => {
    const wsDir = await createTempWorkspace();
    const receivedMethods: string[] = [];
    const events: AgyPushEvent[] = [];
    let currentProc: FakeAcpChild | null = null;
    const listDesktopWorkspaces = vi.fn(async () => []);
    let nowMs = 1_700_000_000_000;

    const bridge = new AgyAcpBridgeService({
      homeDir: wsDir,
      promptTimeoutMs: 60,
      now: () => nowMs,
      probeVersion: async () => '1.0.0',
      listDesktopWorkspaces,
      onEvent: (ev) => events.push(ev),
      spawnProcess: () => {
        const proc = new FakeAcpChild((msg, p) => {
          const method = typeof msg.method === 'string' ? msg.method : '';
          receivedMethods.push(method);
          if (method === 'initialize') {
            p.emitServerLine({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } });
            return;
          }
          if (method === 'session/new') {
            p.emitServerLine({
              jsonrpc: '2.0',
              id: msg.id,
              result: { sessionId: 'sess-timeout-1' },
            });
            return;
          }
          if (method === 'session/prompt') {
            // Never respond -> triggers promptTimeoutMs
            return;
          }
          if (method === 'session/close') {
            p.emitServerLine({ jsonrpc: '2.0', id: msg.id, result: {} });
          }
        });
        currentProc = proc;
        return proc;
      },
    });

    // discoverWorkspaces 20s TTL cache avoids repeated listDesktopWorkspaces calls
    await bridge.getStatus();
    await bridge.getStatus();
    expect(listDesktopWorkspaces).toHaveBeenCalledTimes(1);
    nowMs += 21_000;
    await bridge.getStatus();
    expect(listDesktopWorkspaces).toHaveBeenCalledTimes(2);

    const created = await bridge.createSession({ cwd: wsDir });
    expect(created.ok).toBe(true);
    expect(bridge.listDesktopMonitorSessions()).toHaveLength(1);

    const promptRes = await bridge.sendPrompt('sess-timeout-1', { text: 'hang please', images: [] });
    expect(promptRes.ok).toBe(true);

    // Wait for prompt timeout to trigger session/cancel + turn_finished
    await new Promise((r) => setTimeout(r, 120));
    expect(receivedMethods).toContain('session/cancel');

    // Stray trailing agent_message_chunk after timeout must be ignored
    const deltasBeforeStray = events.filter((e) => e.type === 'agy_message_delta').length;
    currentProc!.emitServerLine({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-timeout-1',
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'stray text' },
        },
      },
    });
    expect(events.filter((e) => e.type === 'agy_message_delta').length).toBe(deltasBeforeStray);

    // closeSession tombstones the session so trailing session/update cannot resurrect it
    const closed = await bridge.closeSession('sess-timeout-1');
    expect(closed.ok).toBe(true);
    expect(bridge.listDesktopMonitorSessions()).toHaveLength(0);

    currentProc!.emitServerLine({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: 'sess-timeout-1',
        update: {
          sessionUpdate: 'session_info_update',
          title: 'Zombie',
        },
      },
    });
    expect(bridge.listDesktopMonitorSessions()).toHaveLength(0);

    bridge.dispose();
  });

  it('readFilePreview allows brain markdown artifacts & project source files while fail-closing on secrets, binaries, and escapes', async () => {
    const fakeHome = await createTempWorkspace();
    const outsideDir = await createTempWorkspace();
    const brainDir = join(fakeHome, '.gemini', 'antigravity', 'brain', 'conv-1');
    const srcDir = join(fakeHome, 'Github', 'demo');
    const sshDir = join(fakeHome, '.ssh');
    await Promise.all([
      mkdir(brainDir, { recursive: true }),
      mkdir(srcDir, { recursive: true }),
      mkdir(sshDir, { recursive: true }),
    ]);

    const artifactMd = join(brainDir, 'review.md');
    await writeFile(artifactMd, '# Review Report\n\nAll good.', 'utf8');
    await writeFile(
      `${artifactMd}.metadata.json`,
      JSON.stringify({ summary: 'Deep code review summary', userFacing: true }),
      'utf8',
    );
    const sourceTs = join(srcDir, 'index.ts');
    await writeFile(sourceTs, 'line1\nline2\nline3\n', 'utf8');
    const envFile = join(srcDir, '.env');
    await writeFile(envFile, 'SECRET=123', 'utf8');
    const sshKey = join(sshDir, 'id_ed25519');
    await writeFile(sshKey, 'PRIVATE KEY', 'utf8');
    const geminiOauth = join(fakeHome, '.gemini', 'oauth_creds.json');
    await writeFile(geminiOauth, '{"token":"secret"}', 'utf8');
    const binFile = join(srcDir, 'img.bin');
    await writeFile(binFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    const outsideFile = join(outsideDir, 'outside.txt');
    await writeFile(outsideFile, 'nope', 'utf8');

    const bridge = new AgyAcpBridgeService({ homeDir: fakeHome });

    // 1. Brain markdown artifact succeeds with artifactSummary
    const mdRes = await bridge.readFilePreview(artifactMd);
    expect(mdRes.ok).toBe(true);
    if (mdRes.ok) {
      expect(mdRes.file.language).toBe('markdown');
      expect(mdRes.file.artifactSummary).toBe('Deep code review summary');
      expect(mdRes.file.content).toContain('# Review Report');
    }

    // 2. Normal project file with line range succeeds
    const tsRes = await bridge.readFilePreview(sourceTs, { startLine: 2, endLine: 3 });
    expect(tsRes.ok).toBe(true);
    if (tsRes.ok) {
      expect(tsRes.file.language).toBe('typescript');
      expect(tsRes.file.startLine).toBe(2);
      expect(tsRes.file.endLine).toBe(3);
    }

    // 3. Sensitive files fail closed with 403 sensitive_file_blocked
    for (const secretPath of [envFile, sshKey, geminiOauth]) {
      const blocked = await bridge.readFilePreview(secretPath);
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) {
        expect(blocked.status).toBe(403);
        expect(blocked.error).toBe('sensitive_file_blocked');
      }
    }

    // 4. Binary file fails closed with 415
    const binRes = await bridge.readFilePreview(binFile);
    expect(binRes.ok).toBe(false);
    if (!binRes.ok) {
      expect(binRes.status).toBe(415);
      expect(binRes.error).toBe('binary_file_not_supported');
    }

    // 5. Outside home fails closed with 403
    const outRes = await bridge.readFilePreview(outsideFile);
    expect(outRes.ok).toBe(false);
    if (!outRes.ok) {
      expect(outRes.status).toBe(403);
      expect(outRes.error).toBe('path_outside_home');
    }

    bridge.dispose();
  });
});
