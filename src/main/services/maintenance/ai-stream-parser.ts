import { basename } from 'node:path';
import type {
  MaintenanceAiRunner,
  MaintenanceItem,
  MaintenanceSyncActivityKind,
  MaintenanceSyncRun,
} from '../../../shared/maintenance-types';

export interface ParsedAiStreamUpdate {
  readonly sessionId?: string;
  readonly kind?: MaintenanceSyncActivityKind;
  readonly state?: 'active' | 'done' | 'error';
  readonly summary?: string;
  readonly detail?: string;
  readonly toolName?: string;
  readonly durationSec?: number;
  readonly finalResponseText?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function firstNonEmptyString(
  obj: Record<string, unknown> | undefined,
  keys: readonly string[],
): string | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function compactInline(raw: string, maxLen: number): string {
  const oneLine = raw.replace(/\s+/g, ' ').replace(/`/g, "'").trim();
  if (oneLine.length <= maxLen) return oneLine;
  return `${oneLine.slice(0, maxLen - 1)}…`;
}

function shortPathLabel(rawPath: string): string {
  const normalized = rawPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = normalized.split('/').filter((p) => p.length > 0);
  if (parts.length <= 2) return normalized;
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

function describeToolAction(toolName: string, params?: Record<string, unknown>): string {
  const lower = toolName.toLowerCase();

  if (
    lower === 'read_file' ||
    lower === 'view_file' ||
    lower === 'view_file_outline' ||
    lower === 'read'
  ) {
    const filePath = firstNonEmptyString(params, [
      'AbsolutePath',
      'Path',
      'path',
      'file_path',
      'filePath',
    ]);
    return filePath ? `读取 ${shortPathLabel(filePath)}` : '读取源码文件';
  }

  if (
    lower === 'grep_search' ||
    lower === 'grep' ||
    lower === 'find_by_name' ||
    lower === 'glob' ||
    lower === 'list_dir' ||
    lower === 'ls'
  ) {
    const query = firstNonEmptyString(params, [
      'Query',
      'Pattern',
      'pattern',
      'query',
      'SearchPath',
      'DirectoryPath',
      'path',
    ]);
    return query ? `检索 ${compactInline(query, 44)}` : '检索仓库结构';
  }

  if (
    lower === 'run_command' ||
    lower === 'bash' ||
    lower === 'command_execution' ||
    lower === 'shell'
  ) {
    const cmd = firstNonEmptyString(params, ['CommandLine', 'command', 'cmd']);
    return cmd ? `执行只读命令 ${compactInline(cmd, 52)}` : '执行只读检查命令';
  }

  if (lower === 'search_web' || lower === 'websearch' || lower === 'webfetch') {
    const q = firstNonEmptyString(params, ['query', 'Query', 'url', 'Url']);
    return q ? `查询参考 ${compactInline(q, 42)}` : '查询外部文档';
  }

  return `调用工具 ${compactInline(toolName, 36)}`;
}

function parseJsonObjectLine(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function extractAgySessionId(record: Record<string, unknown>): string | undefined {
  if (typeof record['conversation_id'] === 'string' && record['conversation_id'].trim()) {
    return record['conversation_id'].trim();
  }
  for (const key of ['init', 'step_update', 'result']) {
    const nested = record[key];
    if (isRecord(nested)) {
      const cid = firstNonEmptyString(nested, ['conversation_id', 'conversationId', 'session_id']);
      if (cid) return cid;
    }
  }
  return undefined;
}

/**
 * Parses a single NDJSON stdout line from `agy --output-format stream-json`,
 * `codex exec --json`, or `claude -p --output-format stream-json --verbose`
 * into a clean, human-readable Agent progress update (never leaking raw JSON noise).
 */
export function parseAiStreamLine(
  runner: Exclude<MaintenanceAiRunner, 'none'>,
  rawLine: string,
): ParsedAiStreamUpdate | null {
  const record = parseJsonObjectLine(rawLine);
  if (!record) return null;

  if (runner === 'agy') {
    const sessionId = extractAgySessionId(record);
    const ev = typeof record['event'] === 'string' ? record['event'] : '';
    if (ev === 'init') {
      const init = isRecord(record['init']) ? record['init'] : undefined;
      const model = firstNonEmptyString(init, ['model']);
      return {
        sessionId,
        kind: 'info',
        state: 'done',
        summary: model ? `已连接 Antigravity 会话（${model}）` : '已连接 Antigravity 只读审阅会话',
      };
    }

    if (ev === 'step_update' && isRecord(record['step_update'])) {
      const step = record['step_update'];
      const stepType = typeof step['step_type'] === 'string' ? step['step_type'] : '';
      const stateRaw = typeof step['state'] === 'string' ? step['state'].toUpperCase() : 'ACTIVE';
      const durationSec =
        typeof step['duration_seconds'] === 'number' && Number.isFinite(step['duration_seconds'])
          ? step['duration_seconds']
          : undefined;

      if (stepType === 'thought' || stepType === 'thinking' || stepType === 'user_input') {
        return {
          sessionId,
          kind: 'thought',
          state: stateRaw === 'DONE' ? 'done' : 'active',
          summary: stepType === 'user_input' ? '正在理解审阅目标与仓库上下文…' : '深度分析与推理中…',
          durationSec,
        };
      }

      if (stepType === 'tool') {
        const toolInfo = isRecord(step['tool_info']) ? step['tool_info'] : undefined;
        const toolName =
          firstNonEmptyString(toolInfo, ['name', 'tool_name']) ??
          firstNonEmptyString(step, ['tool_name', 'name']) ??
          'tool';
        const params =
          (toolInfo && isRecord(toolInfo['parameters']) ? toolInfo['parameters'] : undefined) ??
          (toolInfo && isRecord(toolInfo['params']) ? toolInfo['params'] : undefined) ??
          (toolInfo && isRecord(toolInfo['input']) ? toolInfo['input'] : undefined);
        const isErr = stateRaw === 'ERROR' || stateRaw === 'FAILED' || step['is_error'] === true;
        const state: 'active' | 'done' | 'error' = isErr
          ? 'error'
          : stateRaw === 'DONE'
            ? 'done'
            : 'active';
        const action = describeToolAction(toolName, params);
        return {
          sessionId,
          kind: 'tool',
          state,
          toolName,
          durationSec,
          summary: state === 'active' ? `${action}…` : action,
        };
      }

      if (stepType === 'agent_response') {
        if (typeof step['text_delta'] === 'string' && step['text_delta'].length > 0) {
          return {
            sessionId,
            kind: 'writing',
            state: 'active',
            summary: '正在整理并输出结构化审阅发现…',
          };
        }
        return null;
      }
      return sessionId ? { sessionId } : null;
    }

    if (ev === 'result' && isRecord(record['result'])) {
      const res = record['result'];
      const responseText = firstNonEmptyString(res, ['response', 'result']);
      return {
        sessionId,
        kind: 'info',
        state: 'done',
        summary: 'Agent 探索完成，正在校验与去重…',
        ...(responseText ? { finalResponseText: responseText } : {}),
      };
    }

    // Legacy single-JSON output (`--output-format json`)
    const legacyResp = firstNonEmptyString(record, ['response', 'result']);
    if (legacyResp) {
      return {
        sessionId,
        finalResponseText: legacyResp,
      };
    }
    return sessionId ? { sessionId } : null;
  }

  if (runner === 'codex') {
    const sessionId = firstNonEmptyString(record, ['thread_id', 'session_id', 'sessionId']);
    const type = typeof record['type'] === 'string' ? record['type'] : '';

    if (type === 'thread.started') {
      return {
        sessionId,
        kind: 'info',
        state: 'done',
        summary: sessionId
          ? `已连接 Codex 只读会话（${sessionId.slice(0, 8)}）`
          : '已连接 Codex 只读审阅会话',
      };
    }
    if (type === 'turn.started') {
      return {
        sessionId,
        kind: 'thought',
        state: 'active',
        summary: '深度分析与推理中…',
      };
    }
    if (type === 'turn.completed') {
      return {
        sessionId,
        kind: 'info',
        state: 'done',
        summary: 'Agent 探索完成，正在校验与去重…',
      };
    }
    if (type === 'error' || type === 'turn.failed') {
      const errObj = isRecord(record['error']) ? record['error'] : undefined;
      const msg =
        firstNonEmptyString(errObj, ['message']) ??
        firstNonEmptyString(record, ['message']) ??
        'Codex 执行返回错误';
      return {
        sessionId,
        kind: 'error',
        state: 'error',
        summary: compactInline(msg, 140),
      };
    }

    const item = isRecord(record['item']) ? record['item'] : undefined;
    if (item) {
      const itemType = typeof item['type'] === 'string' ? item['type'] : '';
      if (itemType === 'error') return null;
      const isCompleted = type === 'item.completed';
      const state: 'active' | 'done' = isCompleted ? 'done' : 'active';

      const cmd = firstNonEmptyString(item, ['command', 'cmd']);
      if (cmd) {
        const label = `执行只读命令 ${compactInline(cmd, 52)}`;
        return {
          sessionId,
          kind: 'tool',
          state,
          toolName: itemType || 'shell',
          summary: isCompleted ? label : `${label}…`,
        };
      }
      if (itemType.includes('reason')) {
        const reasoningText = firstNonEmptyString(item, ['text']);
        return {
          sessionId,
          kind: 'thought',
          state,
          summary: reasoningText ? compactInline(reasoningText, 76) : '深度分析与推理中…',
        };
      }
      if (itemType === 'agent_message' || itemType === 'message') {
        const text = firstNonEmptyString(item, ['text', 'content']);
        return {
          sessionId,
          kind: 'writing',
          state,
          summary: isCompleted ? '已生成结构化审阅结论' : '正在整理并输出结构化审阅发现…',
          ...(isCompleted && text ? { finalResponseText: text } : {}),
        };
      }
      if (itemType === 'mcp_tool_call') {
        const toolName = firstNonEmptyString(item, ['tool']) ?? 'MCP';
        return {
          sessionId,
          kind: 'tool',
          state,
          toolName,
          summary: isCompleted ? `调用 ${toolName}` : `调用 ${toolName}…`,
        };
      }
      if (itemType) {
        return {
          sessionId,
          kind: 'tool',
          state,
          toolName: itemType,
          summary: isCompleted ? `执行 ${itemType}` : `执行 ${itemType}…`,
        };
      }
    }
    return sessionId ? { sessionId } : null;
  }

  // Claude Code (`-p --permission-mode plan --output-format stream-json --verbose`)
  const sessionId = firstNonEmptyString(record, ['session_id', 'sessionId']);
  const type = typeof record['type'] === 'string' ? record['type'] : '';

  if (type === 'system' && record['subtype'] === 'init') {
    const model = firstNonEmptyString(record, ['model']);
    return {
      sessionId,
      kind: 'info',
      state: 'done',
      summary: model ? `已连接 Claude 只读会话（${model}）` : '已连接 Claude 只读审阅会话',
    };
  }

  if (type === 'assistant' && isRecord(record['message'])) {
    const content = record['message']['content'];
    if (Array.isArray(content)) {
      // Inspect content blocks in reverse so the latest tool_use/thinking/text block surfaces cleanly
      for (let i = content.length - 1; i >= 0; i -= 1) {
        const block = content[i];
        if (!isRecord(block)) continue;
        const bType = typeof block['type'] === 'string' ? block['type'] : '';
        if (bType === 'tool_use') {
          const toolName = firstNonEmptyString(block, ['name']) ?? 'tool';
          const input = isRecord(block['input']) ? block['input'] : undefined;
          const action = describeToolAction(toolName, input);
          return {
            sessionId,
            kind: 'tool',
            state: 'active',
            toolName,
            summary: `${action}…`,
          };
        }
        if (bType === 'thinking') {
          return {
            sessionId,
            kind: 'thought',
            state: 'active',
            summary: '深度分析与推理中…',
          };
        }
        if (bType === 'text' && typeof block['text'] === 'string' && block['text'].trim()) {
          return {
            sessionId,
            kind: 'writing',
            state: 'active',
            summary: '正在整理并输出结构化审阅发现…',
          };
        }
      }
    }
  }

  if (type === 'result') {
    const resText = firstNonEmptyString(record, ['result', 'response']);
    return {
      sessionId,
      kind: 'info',
      state: record['is_error'] === true ? 'error' : 'done',
      summary:
        record['is_error'] === true
          ? compactInline(resText ?? 'Claude 审阅返回错误', 120)
          : 'Agent 探索完成，正在校验与去重…',
      ...(resText && record['is_error'] !== true ? { finalResponseText: resText } : {}),
    };
  }

  return sessionId ? { sessionId } : null;
}

/**
 * Extracts the final AI response string and optional session ID from complete stdout.
 * Supports both NDJSON stream output (`stream-json` / `--json`) and legacy single-JSON
 * or plain JSON-array stdout (preserving full compatibility with fallback flags & tests).
 */
export function extractFinalAiResponseFromStdout(
  runner: Exclude<MaintenanceAiRunner, 'none'>,
  stdout: string,
): { readonly responseText: string; readonly sessionId: string | null } {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    return { responseText: '', sessionId: null };
  }

  // Fast path: raw JSON array directly (e.g. unit-test mocks or raw CLI output)
  if (trimmed.startsWith('[')) {
    return { responseText: trimmed, sessionId: null };
  }

  let sessionId: string | null = null;
  let finalResponse = '';
  let agyStreamedDeltas = '';
  let codexLastAgentMessage = '';
  let claudeLastAssistantText = '';
  let parsedNdjsonObjects = 0;

  for (const rawLine of trimmed.split(/\r?\n/)) {
    const rec = parseJsonObjectLine(rawLine);
    if (!rec) continue;
    parsedNdjsonObjects += 1;

    if (runner === 'agy') {
      const sid = extractAgySessionId(rec);
      if (sid) sessionId = sid;
      if (rec['event'] === 'step_update' && isRecord(rec['step_update'])) {
        const step = rec['step_update'];
        if (step['step_type'] === 'agent_response' && typeof step['text_delta'] === 'string') {
          agyStreamedDeltas += step['text_delta'];
        }
      } else if (rec['event'] === 'result' && isRecord(rec['result'])) {
        const resp = firstNonEmptyString(rec['result'], ['response', 'result']);
        if (resp) finalResponse = resp;
      } else if (!rec['event']) {
        const legacyResp = firstNonEmptyString(rec, ['response', 'result']);
        if (legacyResp) finalResponse = legacyResp;
      }
    } else if (runner === 'codex') {
      const sid = firstNonEmptyString(rec, ['thread_id', 'session_id', 'sessionId']);
      if (sid) sessionId = sid;
      if (rec['type'] === 'item.completed' && isRecord(rec['item'])) {
        const item = rec['item'];
        if (item['type'] === 'agent_message' || item['type'] === 'message') {
          const text = firstNonEmptyString(item, ['text', 'content']);
          if (text) codexLastAgentMessage = text;
        }
      }
    } else if (runner === 'claude') {
      const sid = firstNonEmptyString(rec, ['session_id', 'sessionId']);
      if (sid) sessionId = sid;
      if (rec['type'] === 'result' && rec['is_error'] !== true) {
        const resp = firstNonEmptyString(rec, ['result', 'response']);
        if (resp) finalResponse = resp;
      } else if (rec['type'] === 'assistant' && isRecord(rec['message'])) {
        const content = rec['message']['content'];
        if (Array.isArray(content)) {
          const texts: string[] = [];
          for (const block of content) {
            if (isRecord(block) && block['type'] === 'text' && typeof block['text'] === 'string') {
              texts.push(block['text']);
            }
          }
          if (texts.length > 0) {
            claudeLastAssistantText = texts.join('\n').trim();
          }
        }
      }
    }
  }

  if (finalResponse) {
    return { responseText: finalResponse, sessionId };
  }
  if (runner === 'agy' && agyStreamedDeltas.trim()) {
    return { responseText: agyStreamedDeltas.trim(), sessionId };
  }
  if (runner === 'codex' && codexLastAgentMessage.trim()) {
    return { responseText: codexLastAgentMessage.trim(), sessionId };
  }
  if (runner === 'claude' && claudeLastAssistantText.trim()) {
    return { responseText: claudeLastAssistantText.trim(), sessionId };
  }

  // Fallback for single JSON object envelopes or raw markdown-fenced stdout
  if (parsedNdjsonObjects === 0 || trimmed.startsWith('{')) {
    return { responseText: trimmed, sessionId };
  }
  return { responseText: trimmed, sessionId };
}

/**
 * Formats a compact, high-signal `<previous_round_context>` block so Round N+1
 * builds ON TOP OF Round N's discoveries (taking into account which items the user
 * already promoted to Today, completed, or ignored!).
 */
export function buildPreviousRoundContextBlock(params: {
  readonly parentRun: MaintenanceSyncRun;
  readonly parentItems: readonly MaintenanceItem[];
  readonly resumedNativeSession: boolean;
}): string {
  const { parentRun, parentItems, resumedNativeSession } = params;
  const roundLabel = parentRun.roundNumber ?? 1;
  const lines: string[] = [
    `[Previous Audit Round #${roundLabel} Summary]`,
    `- Mode: ${parentRun.mode}${parentRun.auditLens ? ` (lens: ${parentRun.auditLens})` : ''}`,
    `- Status: ${parentRun.status} | Added: ${parentRun.itemsAdded} items`,
    `- Session Continuity: ${
      resumedNativeSession
        ? 'Native agent session resumed (you retain prior read context from Round #' + roundLabel + ').'
        : 'Fresh read-only session with structured Round #' + roundLabel + ' handoff.'
    }`,
  ];
  if (parentRun.focusOverride && parentRun.focusOverride.trim().length > 0) {
    lines.push(`- Previous focus: ${compactInline(parentRun.focusOverride, 260)}`);
  }

  if (parentItems.length > 0) {
    lines.push(`\n[Round #${roundLabel} Findings (${parentItems.length} items — build ON TOP OF these, do NOT repeat them)]`);
    for (let i = 0; i < parentItems.length; i += 1) {
      const item = parentItems[i]!;
      const disposition =
        item.status === 'done'
          ? 'USER_DONE'
          : item.status === 'ignored'
            ? 'USER_IGNORED'
            : item.status === 'today' || item.status === 'in_progress'
              ? 'USER_PRIORITIZED_TODAY'
              : 'BACKLOG';
      const filesStr =
        item.files.length > 0
          ? ` [${item.files.slice(0, 4).map((f) => basename(f) ? f : f).join(', ')}]`
          : '';
      const summaryPreview = item.summary ? ` — ${compactInline(item.summary, 160)}` : '';
      lines.push(
        `${i + 1}. [${disposition}|${item.priority}|${item.category}] ${item.title}${filesStr}${summaryPreview}`,
      );
    }
  } else {
    lines.push(
      `\n[Round #${roundLabel} yielded 0 new items — explore DIFFERENT subsystems, deeper code paths, or sibling module capability gaps not yet examined.]`,
    );
  }

  lines.push(
    '\n[Continuation Instructions]',
    '- Respect user feedback signals from Round #' +
      roundLabel +
      ': `USER_PRIORITIZED_TODAY` and `USER_DONE` indicate high-value directions worth going deeper on (adjacent capabilities, secondary failure modes, sibling module rollout); `USER_IGNORED` indicates unwanted directions to avoid.',
    '- Do NOT re-emit Round #' +
      roundLabel +
      ' items. Uncover genuinely NEW deeper findings, next-layer follow-ups, or uninspected subsystem gaps.',
  );

  return lines.join('\n').slice(0, 6_000);
}
