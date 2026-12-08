export interface ImSlashCommandSpec {
  readonly command: string;
  readonly usage: string;
  readonly description: string;
  readonly insertText: string;
  readonly immediate?: boolean;
}

export const IM_SLASH_COMMANDS: readonly ImSlashCommandSpec[] = [
  {
    command: '/m',
    usage: '/m [model]',
    description: '切换当前会话模型或打开模型选择面板',
    insertText: '/m ',
  },
  {
    command: '/l',
    usage: '/l [low|medium|high|xhigh|max|ultra]',
    description: '调整推理思考深度（Reasoning Effort）',
    insertText: '/l ',
  },
  {
    command: '/b',
    usage: '/b [antigravity|codex]',
    description: '切换底层执行后端（Antigravity / Codex）',
    insertText: '/b ',
  },
  {
    command: '/cd',
    usage: '/cd <path>',
    description: '切换当前会话的工作区根目录',
    insertText: '/cd ',
  },
  {
    command: '/compact',
    usage: '/compact',
    description: '压缩历史上下文并释放上下文窗口',
    insertText: '/compact',
    immediate: true,
  },
  {
    command: '/new',
    usage: '/new',
    description: '重置上下文并开启全新 Agent 会话',
    insertText: '/new',
    immediate: true,
  },
  {
    command: '/stop',
    usage: '/stop',
    description: '立即中止当前正在执行的任务',
    insertText: '/stop',
    immediate: true,
  },
  {
    command: '/remember',
    usage: '/remember <内容>',
    description: '将关键事实写入 Agent 长期记忆',
    insertText: '/remember ',
  },
  {
    command: '/notes',
    usage: '/notes',
    description: '查看或管理长期记忆与工作笔记',
    insertText: '/notes',
    immediate: true,
  },
  {
    command: '/persona',
    usage: '/persona [name]',
    description: '查看或切换当前对话的角色人设',
    insertText: '/persona ',
  },
  {
    command: '/status',
    usage: '/status',
    description: '查看当前会话、模型、工作区与运行状态',
    insertText: '/status',
    immediate: true,
  },
];

export interface ActiveSlashQuery {
  readonly query: string;
  readonly start: number;
  readonly end: number;
}

/**
 * Detects an active leading `/command` token at the start of the composer input.
 * Only activates before the first whitespace so arguments aren't interrupted.
 */
export function detectActiveSlashCommand(
  text: string,
  cursorPos: number,
): ActiveSlashQuery | null {
  if (!text.startsWith('/')) {
    return null;
  }
  const safeCursor = Math.max(0, Math.min(cursorPos, text.length));
  const prefix = text.slice(0, safeCursor);
  if (/\s/.test(prefix)) {
    return null;
  }
  const firstSpaceIdx = text.search(/\s/);
  const tokenEnd = firstSpaceIdx === -1 ? text.length : firstSpaceIdx;
  if (safeCursor > tokenEnd) {
    return null;
  }
  return {
    query: text.slice(1, safeCursor).toLowerCase(),
    start: 0,
    end: tokenEnd,
  };
}

export function filterSlashCommands(query: string): readonly ImSlashCommandSpec[] {
  const clean = query.trim().toLowerCase();
  if (!clean) {
    return IM_SLASH_COMMANDS;
  }
  const exactPrefix: ImSlashCommandSpec[] = [];
  const fuzzyMatch: ImSlashCommandSpec[] = [];
  for (const item of IM_SLASH_COMMANDS) {
    const cmdName = item.command.slice(1).toLowerCase();
    if (cmdName.startsWith(clean)) {
      exactPrefix.push(item);
    } else if (
      cmdName.includes(clean) ||
      item.description.toLowerCase().includes(clean)
    ) {
      fuzzyMatch.push(item);
    }
  }
  return [...exactPrefix, ...fuzzyMatch];
}

export function applySlashCommandSelection(
  text: string,
  active: ActiveSlashQuery,
  spec: ImSlashCommandSpec,
): { readonly nextText: string; readonly nextCursorPos: number } {
  const rest = text.slice(active.end);
  const replacement =
    rest.startsWith(' ') && spec.insertText.endsWith(' ')
      ? spec.insertText.trimEnd()
      : spec.insertText;
  const nextText = `${text.slice(0, active.start)}${replacement}${rest}`;
  const nextCursorPos = active.start + replacement.length;
  return { nextText, nextCursorPos };
}
