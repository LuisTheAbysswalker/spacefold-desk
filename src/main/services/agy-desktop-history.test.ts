import { afterEach, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { MAX_AGY_FORK_CONTEXT_CHARS } from '../../shared/types';
import {
  AgyDesktopHistoryService,
  isValidDesktopConversationId,
  stripDesktopUserBoilerplate,
} from './agy-desktop-history';

const tempDirs: string[] = [];

async function createTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function createFixtureDb(baseDir: string): DatabaseSync {
  const dbPath = join(baseDir, 'conversation_summaries.db');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      preview TEXT NOT NULL DEFAULT '',
      step_count INTEGER NOT NULL DEFAULT 0,
      last_modified_time DATETIME NOT NULL,
      workspace_uris TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT '',
      parent_conversation_id TEXT NOT NULL DEFAULT ''
    );
  `);
  return db;
}

async function writeTranscript(
  baseDir: string,
  conversationId: string,
  lines: readonly Record<string, unknown>[],
): Promise<string> {
  const logDir = join(baseDir, 'brain', conversationId, '.system_generated', 'logs');
  await mkdir(logDir, { recursive: true });
  const filePath = join(logDir, 'transcript.jsonl');
  const content = `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`;
  await writeFile(filePath, content, 'utf8');
  return filePath;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

describe('stripDesktopUserBoilerplate', () => {
  it('extracts <USER_REQUEST> inner text and strips metadata/settings/context tags', () => {
    const raw = [
      '<USER_REQUEST>',
      '请帮我排查 Companion SSE 断线重连问题',
      '</USER_REQUEST>',
      '<ADDITIONAL_METADATA>',
      'The current local time is: 2026-12-07T10:00:00+08:00.',
      '</ADDITIONAL_METADATA>',
      '<USER_SETTINGS_CHANGE>',
      'The user changed Model Selection',
      '</USER_SETTINGS_CHANGE>',
      '<CONTEXT_SUMMARY>internal summary</CONTEXT_SUMMARY>',
    ].join('\n');

    expect(stripDesktopUserBoilerplate(raw)).toBe('请帮我排查 Companion SSE 断线重连问题');
  });

  it('strips boilerplate tags cleanly even when <USER_REQUEST> is absent', () => {
    const raw =
      '<USER_SETTINGS>foo</USER_SETTINGS>\nReal question here\n<ADDITIONAL_METADATA>time</ADDITIONAL_METADATA>';
    expect(stripDesktopUserBoilerplate(raw)).toBe('Real question here');
  });
});

describe('AgyDesktopHistoryService', () => {
  it('returns empty results cleanly when database does not exist without creating files', async () => {
    const baseDir = await createTempDir('agy-hist-missing-');
    const svc = new AgyDesktopHistoryService({ baseDir });

    const listed = await svc.listSessions();
    expect(listed).toEqual({ sessions: [], total: 0 });
    expect(await svc.listRecentWorkspaces()).toEqual([]);
    expect(existsSync(join(baseDir, 'conversation_summaries.db'))).toBe(false);
  });

  it('lists top-level sessions read-only, filters subagents, escapes LIKE wildcards, and discovers workspaces', async () => {
    const baseDir = await createTempDir('agy-hist-db-');
    const wsAlpha = await createTempDir('agy-ws-alpha-');
    const wsBeta = await createTempDir('agy-ws-beta-');
    const missingWs = join(baseDir, 'nonexistent-workspace');

    const id1 = '11111111-1111-4111-8111-111111111111';
    const id2 = '22222222-2222-4222-8222-222222222222';
    const childId = '33333333-3333-4333-8333-333333333333';

    const db = createFixtureDb(baseDir);
    const insert = db.prepare(`
      INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time,
        workspace_uris, status, parent_conversation_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    insert.run(
      id1,
      'Optimize 100% CPU spike',
      'Investigating profiler trace',
      42,
      '2026-12-07 08:30:00+00:00',
      JSON.stringify([pathToFileURL(wsAlpha).href]),
      'CASCADE_RUN_STATUS_IDLE',
      '',
    );
    insert.run(
      id2,
      'Build mobile AGY tab',
      'Spec and REST endpoints',
      18,
      '2026-12-07 09:45:00+00:00',
      JSON.stringify([pathToFileURL(wsBeta).href, pathToFileURL(missingWs).href]),
      'CASCADE_RUN_STATUS_RUNNING',
      '',
    );
    insert.run(
      childId,
      'Subagent child conversation',
      'Internal helper',
      5,
      '2026-12-07 10:00:00+00:00',
      JSON.stringify([pathToFileURL(wsBeta).href]),
      'CASCADE_RUN_STATUS_IDLE',
      id2,
    );
    db.close();

    const dbPath = join(baseDir, 'conversation_summaries.db');
    const beforeStat = await stat(dbPath);

    const svc = new AgyDesktopHistoryService({ baseDir });

    const all = await svc.listSessions({ limit: 10, offset: 0 });
    expect(all.total).toBe(2);
    expect(all.sessions.map((s) => s.conversationId)).toEqual([id2, id1]);
    expect(all.sessions[0]?.workspacePaths).toEqual([wsBeta, missingWs]);
    expect(all.sessions[0]?.readOnly).toBe(true);

    // Search with literal `%` must match only the row containing `%`, not all rows
    const percentSearch = await svc.listSessions({ q: '100%' });
    expect(percentSearch.total).toBe(1);
    expect(percentSearch.sessions[0]?.conversationId).toBe(id1);

    // Pagination
    const page2 = await svc.listSessions({ limit: 1, offset: 1 });
    expect(page2.total).toBe(2);
    expect(page2.sessions).toHaveLength(1);
    expect(page2.sessions[0]?.conversationId).toBe(id1);

    // Recent workspaces skips non-existent directory
    const workspaces = await svc.listRecentWorkspaces(10);
    expect(workspaces.map((w) => w.path)).toEqual([wsBeta, wsAlpha]);
    expect(workspaces[0]?.source).toBe('desktop');

    // Confirm read-only access did not modify DB or leave lock files
    const afterStat = await stat(dbPath);
    expect(afterStat.mtimeMs).toBe(beforeStat.mtimeMs);
    expect(existsSync(`${dbPath}-wal`)).toBe(false);
    expect(existsSync(`${dbPath}-shm`)).toBe(false);
  });

  it('rejects invalid UUIDs and symlink path traversal outside brain directory', async () => {
    const baseDir = await createTempDir('agy-hist-sec-');
    const outsideDir = await createTempDir('agy-hist-outside-');
    const secretFile = join(outsideDir, 'secret.jsonl');
    await writeFile(
      secretFile,
      `${JSON.stringify({ step_index: 0, type: 'USER_INPUT', content: 'SECRET' })}\n`,
      'utf8',
    );

    const validUuid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    // Seed a DB summary row for validUuid so we also prove buildForkContext fails closed on 403
    const db = createFixtureDb(baseDir);
    db.prepare(`
      INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time,
        workspace_uris, status, parent_conversation_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, '')
    `).run(validUuid, 'Symlinked Session', 'preview', 1, '2026-12-07 09:00:00+00:00', '[]', 'IDLE');
    db.close();

    const logsDir = join(baseDir, 'brain', validUuid, '.system_generated', 'logs');
    await mkdir(logsDir, { recursive: true });
    await symlink(secretFile, join(logsDir, 'transcript.jsonl'));

    const svc = new AgyDesktopHistoryService({ baseDir });

    expect(isValidDesktopConversationId('../etc/passwd')).toBe(false);
    const badIdRes = await svc.getSessionMessages('../../etc/passwd');
    expect(badIdRes.ok).toBe(false);
    if (!badIdRes.ok) {
      expect(badIdRes.status).toBe(400);
      expect(badIdRes.error).toBe('invalid_conversation_id');
    }

    const symlinkRes = await svc.getSessionMessages(validUuid);
    expect(symlinkRes.ok).toBe(false);
    if (!symlinkRes.ok) {
      expect(symlinkRes.status).toBe(403);
      expect(symlinkRes.error).toBe('path_traversal_rejected');
    }

    const forkSymlinkRes = await svc.buildForkContext(validUuid);
    expect(forkSymlinkRes.ok).toBe(false);
    if (!forkSymlinkRes.ok) {
      expect(forkSymlinkRes.status).toBe(403);
      expect(forkSymlinkRes.error).toBe('path_traversal_rejected');
    }
  });

  it('streams and paginates transcript.jsonl cleanly with boilerplate stripping and error retention', async () => {
    const baseDir = await createTempDir('agy-hist-stream-');
    const id = '44444444-4444-4444-8444-444444444444';

    const db = createFixtureDb(baseDir);
    db.prepare(`
      INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time,
        workspace_uris, status, parent_conversation_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, '')
    `).run(id, 'Streaming test', 'preview', 8, '2026-12-07 09:00:00+00:00', '[]', 'IDLE');
    db.close();

    await writeTranscript(baseDir, id, [
      {
        step_index: 0,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        content: '<SYSTEM_MESSAGE>ignored</SYSTEM_MESSAGE>',
      },
      {
        step_index: 1,
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-07T09:00:00Z',
        content: '<USER_REQUEST>\nFirst question\n</USER_REQUEST><ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>',
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-07T09:00:02Z',
        model: 'gemini-4-neon-high',
        thinking: 'Checking files first.',
        content: 'First answer',
        tool_calls: [{ name: 'read_file', args: { Path: '/tmp/demo.ts' } }],
      },
      {
        step_index: 3,
        type: 'GENERIC',
        status: 'DONE',
        content: 'huge raw tool output skipped',
      },
      {
        step_index: 4,
        type: 'GENERIC',
        status: 'ERROR',
        error: 'Permission denied for unsandboxed command',
        created_at: '2026-12-07T09:00:05Z',
      },
      {
        step_index: 5,
        type: 'USER_INPUT',
        status: 'DONE',
        content: '<USER_REQUEST>Second question</USER_REQUEST>',
      },
      {
        step_index: 6,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        content: 'Final answer',
      },
    ]);

    const svc = new AgyDesktopHistoryService({ baseDir });

    // Page 1: latest 2 messages -> step 5 & step 6
    const p1 = await svc.getSessionMessages(id, { limit: 2 });
    expect(p1.ok).toBe(true);
    if (!p1.ok) return;
    expect(p1.page.messages.map((m) => m.stepIndex)).toEqual([5, 6]);
    expect(p1.page.hasMore).toBe(true);
    expect(p1.page.nextBeforeStep).toBe(5);

    // Page 2: beforeStep=5, limit=2 -> step 2 & step 4 (step 3 skipped)
    const p2 = await svc.getSessionMessages(id, { limit: 2, beforeStep: 5 });
    expect(p2.ok).toBe(true);
    if (!p2.ok) return;
    expect(p2.page.messages.map((m) => m.stepIndex)).toEqual([2, 4]);
    expect(p2.page.messages[0]?.thinking).toBe('Checking files first.');
    expect(p2.page.messages[0]?.toolCalls).toEqual([{ name: 'read_file', summary: '/tmp/demo.ts' }]);
    expect(p2.page.messages[1]?.error).toBe('Permission denied for unsandboxed command');
    expect(p2.page.hasMore).toBe(true);
    expect(p2.page.nextBeforeStep).toBe(2);

    // Page 3: beforeStep=2, limit=2 -> step 1 only, hasMore=false
    const p3 = await svc.getSessionMessages(id, { limit: 2, beforeStep: 2 });
    expect(p3.ok).toBe(true);
    if (!p3.ok) return;
    expect(p3.page.messages.map((m) => m.stepIndex)).toEqual([1]);
    expect(p3.page.messages[0]?.text).toBe('First question');
    expect(p3.page.hasMore).toBe(false);
    expect(p3.page.nextBeforeStep).toBeNull();
  });

  it('caps fork context summary strictly at <= 6000 characters while preserving newest turns', async () => {
    const baseDir = await createTempDir('agy-hist-fork-');
    const wsDir = await createTempDir('agy-fork-ws-');
    const id = '55555555-5555-4555-8555-555555555555';

    const db = createFixtureDb(baseDir);
    db.prepare(`
      INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time,
        workspace_uris, status, parent_conversation_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, '')
    `).run(
      id,
      'Long Desktop Session',
      'preview',
      30,
      '2026-12-07 09:00:00+00:00',
      JSON.stringify([pathToFileURL(wsDir).href]),
      'IDLE',
    );
    db.close();

    const longLines: Record<string, unknown>[] = [];
    for (let i = 0; i < 24; i += 1) {
      longLines.push({
        step_index: i * 2,
        type: 'USER_INPUT',
        content: `<USER_REQUEST>Turn ${i}: ${'A'.repeat(600)}</USER_REQUEST>`,
      });
      longLines.push({
        step_index: i * 2 + 1,
        type: 'PLANNER_RESPONSE',
        content: `Answer ${i}: ${'B'.repeat(600)}`,
      });
    }
    await writeTranscript(baseDir, id, longLines);

    const svc = new AgyDesktopHistoryService({ baseDir });
    const res = await svc.buildForkContext(id);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.workspacePath).toBe(wsDir);
    expect(res.contextSummary.length).toBeLessThanOrEqual(MAX_AGY_FORK_CONTEXT_CHARS);
    expect(res.contextSummary).toContain('Long Desktop Session');
    expect(res.contextSummary).toContain('Answer 23:');
  });

  it('reads desktop annotations (*.pbtxt) for pinned/archived/title and sorts running -> pinned -> recent', async () => {
    const baseDir = await createTempDir('agy-hist-ann-');
    const annDir = join(baseDir, 'annotations');
    await mkdir(annDir, { recursive: true });

    const idRecent = '66666666-6666-4666-8666-666666666661';
    const idPinned = '66666666-6666-4666-8666-666666666662';
    const idRunning = '66666666-6666-4666-8666-666666666663';
    const idArchived = '66666666-6666-4666-8666-666666666664';

    const db = createFixtureDb(baseDir);
    const insert = db.prepare(`
      INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time,
        workspace_uris, status, parent_conversation_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, '')
    `);
    insert.run(idRecent, 'Newest Idle', 'p1', 10, '2026-12-07 10:00:00+00:00', '[]', 'CASCADE_RUN_STATUS_IDLE');
    insert.run(idPinned, 'Old DB Title', 'p2', 20, '2026-12-06 10:00:00+00:00', '[]', 'CASCADE_RUN_STATUS_IDLE');
    insert.run(idRunning, 'Active Run', 'p3', 30, '2026-12-05 10:00:00+00:00', '[]', 'CASCADE_RUN_STATUS_RUNNING');
    insert.run(idArchived, 'Archived Old', 'p4', 40, '2026-12-07 11:00:00+00:00', '[]', 'CASCADE_RUN_STATUS_IDLE');
    db.close();

    await writeFile(
      join(annDir, `${idPinned}.pbtxt`),
      'title:"Custom Pinned Title"  archived:false  pinned:true',
      'utf8',
    );
    await writeFile(
      join(annDir, `${idArchived}.pbtxt`),
      'title:"Archived Custom"  archived:true',
      'utf8',
    );

    const svc = new AgyDesktopHistoryService({ baseDir });

    const defaultList = await svc.listSessions({ limit: 20, offset: 0 });
    expect(defaultList.total).toBe(3);
    expect(defaultList.sessions.map((s) => s.conversationId)).toEqual([
      idRunning,
      idPinned,
      idRecent,
    ]);
    expect(defaultList.sessions[0]?.isRunning).toBe(true);
    expect(defaultList.sessions[1]?.pinned).toBe(true);
    expect(defaultList.sessions[1]?.title).toBe('Custom Pinned Title');

    const withArchived = await svc.listSessions({
      limit: 20,
      offset: 0,
      includeArchived: true,
    });
    expect(withArchived.total).toBe(4);
    expect(withArchived.sessions.find((s) => s.conversationId === idArchived)?.archived).toBe(true);
  });

  it('excludes CORTEX_TRAJECTORY_SOURCE_CLI rows from desktop list and recent workspaces', async () => {
    const baseDir = await createTempDir('agy-hist-cli-filter-');
    const realWs = await createTempDir('agy-real-ws-');
    const cliWs = await createTempDir('agy-cli-ws-');
    const desktopId = '77777777-7777-4777-8777-777777777771';
    const cliId = '77777777-7777-4777-8777-777777777772';

    const db = createFixtureDb(baseDir);
    db.prepare(`
      INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time,
        workspace_uris, status, source, parent_conversation_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '')
    `).run(
      desktopId,
      'Real Desktop Thread',
      'desktop preview',
      12,
      '2026-12-07 10:00:00+00:00',
      JSON.stringify([pathToFileURL(realWs).href]),
      'CASCADE_RUN_STATUS_IDLE',
      '',
    );
    db.prepare(`
      INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time,
        workspace_uris, status, source, parent_conversation_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '')
    `).run(
      cliId,
      '',
      'Reply only: ok',
      2,
      '2026-12-07 11:00:00+00:00',
      JSON.stringify([pathToFileURL(cliWs).href]),
      'CASCADE_RUN_STATUS_IDLE',
      'CORTEX_TRAJECTORY_SOURCE_CLI',
    );
    db.close();

    const svc = new AgyDesktopHistoryService({ baseDir });
    const list = await svc.listSessions({ limit: 50, offset: 0, includeArchived: true });
    expect(list.total).toBe(1);
    expect(list.sessions.map((s) => s.conversationId)).toEqual([desktopId]);

    const workspaces = await svc.listRecentWorkspaces();
    expect(workspaces.map((w) => w.path)).toEqual([realWs]);
  });

  it('reads uncheckpointed WAL rows via mode=ro and filters sessions by workspace with accurate total', async () => {
    const baseDir = await createTempDir('agy-hist-wal-ws-');
    const wsOne = await createTempDir('agy-ws-one-');
    const wsTwo = await createTempDir('agy-ws-two-');
    const idOne = '88888888-8888-4888-8888-888888888881';
    const idTwo = '88888888-8888-4888-8888-888888888882';

    const db = createFixtureDb(baseDir);
    db.exec('PRAGMA journal_mode = WAL;');
    db.prepare(`
      INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time,
        workspace_uris, status, source, parent_conversation_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, '', '')
    `).run(idOne, 'Alpha WAL session', 'preview1', 3, '2026-12-07 09:00:00+00:00', JSON.stringify([pathToFileURL(wsOne).href]), 'IDLE');
    db.prepare(`
      INSERT INTO conversation_summaries (
        conversation_id, title, preview, step_count, last_modified_time,
        workspace_uris, status, source, parent_conversation_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, '', '')
    `).run(idTwo, 'Beta WAL session', 'preview2', 5, '2026-12-07 10:00:00+00:00', JSON.stringify([pathToFileURL(wsTwo).href]), 'IDLE');

    // Deliberately keep writer DB open without checkpoint so rows remain in -wal
    try {
      const svc = new AgyDesktopHistoryService({ baseDir });
      const all = await svc.listSessions({ limit: 10, offset: 0 });
      expect(all.total).toBe(2);

      const onlyWsOne = await svc.listSessions({ workspace: wsOne, limit: 10, offset: 0 });
      expect(onlyWsOne.total).toBe(1);
      expect(onlyWsOne.sessions.map((s) => s.conversationId)).toEqual([idOne]);
    } finally {
      db.close();
    }
  });
});
