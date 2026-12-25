export const DEFAULT_SLACK_ENV_DISPLAY_PATH = '~/.config/slack-mcp/.env';

export const SLACK_SYNC_HOUR_OPTIONS = [6, 24, 72, 168] as const;
export type SlackSyncHours = (typeof SLACK_SYNC_HOUR_OPTIONS)[number];
export const DEFAULT_SLACK_SYNC_HOURS: SlackSyncHours = 24;

export function formatSlackSyncHoursLabel(hours: number): string {
  if (hours >= 24 && hours % 24 === 0) {
    const days = hours / 24;
    return days === 1 ? '24h' : `${days}天`;
  }
  return `${hours}h`;
}

// ---------------------------------------------------------------------------
// AGY Slack Reply Assistant Model & Thinking Effort Catalog
// ---------------------------------------------------------------------------

export const AGY_EFFORT_VALUES = ['low', 'medium', 'high', 'xhigh'] as const;
export type AgyEffortLevel = (typeof AGY_EFFORT_VALUES)[number];

export interface AgyEffortOptionSpec {
  readonly id: AgyEffortLevel;
  readonly label: string;
  readonly shortLabel: string;
  readonly desc: string;
}

export const AGY_EFFORT_OPTIONS: readonly AgyEffortOptionSpec[] = [
  { id: 'low', label: '低', shortLabel: 'Low', desc: '响应最快，适合日常简短回复与中英互译' },
  { id: 'medium', label: '中', shortLabel: 'Med', desc: '速度与质量均衡，适合常规技术讨论与润色' },
  { id: 'high', label: '高', shortLabel: 'High', desc: '更充分上下文推敲，适合复杂问题与细致措辞' },
  { id: 'xhigh', label: '极高', shortLabel: 'XHigh', desc: '深度推理（Gemini 4 Hydrogen / Neon 支持）' },
];

export interface AgyModelOptionSpec {
  readonly id: string;
  readonly label: string;
  readonly shortLabel: string;
  readonly desc: string;
  readonly supportedEfforts: readonly AgyEffortLevel[];
}

export const AGY_MODEL_OPTIONS: readonly AgyModelOptionSpec[] = [
  {
    id: 'gemini-4-hydrogen',
    label: 'Gemini 4 Hydrogen',
    shortLabel: 'Hydrogen',
    desc: '轻量极速，推荐用于日常 Slack 拟稿与翻译',
    supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
  },
  {
    id: 'gemini-4-neon',
    label: 'Gemini 4 Neon',
    shortLabel: 'Neon',
    desc: '均衡主力，兼顾自然表达与工程准确度',
    supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
  },
  {
    id: 'gemini-4-carbon',
    label: 'Gemini 4 Carbon',
    shortLabel: 'Carbon',
    desc: '旗舰推理，适合长线程理解与复杂技术回复',
    supportedEfforts: ['low', 'medium', 'high'],
  },
  {
    id: 'claude-sonnet-5-5',
    label: 'Claude Sonnet 5.5',
    shortLabel: 'Sonnet 5.5',
    desc: '表达地道克制，尤其擅长职场英文与润色',
    supportedEfforts: ['low', 'medium', 'high'],
  },
  {
    id: 'claude-opus-5-5',
    label: 'Claude Opus 5.5',
    shortLabel: 'Opus 5.5',
    desc: '最高表达细腻度，适合重要对外与高难回复',
    supportedEfforts: ['low', 'medium', 'high'],
  },
];

export const DEFAULT_SLACK_AGY_MODEL = 'gemini-4-hydrogen';
export const DEFAULT_SLACK_AGY_EFFORT: AgyEffortLevel = 'low';

export function stripAgyEffortSuffix(rawModel: string): string {
  const trimmed = rawModel.trim();
  return trimmed.replace(/-(?:low|medium|high|xhigh|max)$/i, '') || DEFAULT_SLACK_AGY_MODEL;
}

export function getAgyModelSpec(modelId: string): AgyModelOptionSpec | undefined {
  const base = stripAgyEffortSuffix(modelId);
  return AGY_MODEL_OPTIONS.find((item) => item.id === base);
}

export function clampAgyEffortForModel(modelId: string, effort: AgyEffortLevel): AgyEffortLevel {
  const spec = getAgyModelSpec(modelId);
  if (!spec) {
    return effort;
  }
  if (spec.supportedEfforts.includes(effort)) {
    return effort;
  }
  return spec.supportedEfforts[spec.supportedEfforts.length - 1] ?? 'high';
}

export function formatAgyModelEffortSummary(modelId: string, effort: AgyEffortLevel): string {
  const spec = getAgyModelSpec(modelId);
  const clamped = clampAgyEffortForModel(modelId, effort);
  const effortSpec = AGY_EFFORT_OPTIONS.find((item) => item.id === clamped);
  const modelLabel = spec?.shortLabel ?? stripAgyEffortSuffix(modelId);
  const effortLabel = effortSpec?.label ?? clamped;
  return `${modelLabel} · ${effortLabel}`;
}

// ---------------------------------------------------------------------------
// AI Slack Reply Context Bounds & Normalization
// ---------------------------------------------------------------------------

/** Normalized context budget passed downstream to unified AI prompt builder. */
export const SLACK_ASSIST_CONTEXT_MAX_ITEMS = 30;
/** Hard input DoS cap well above getTodoContext() fetch limit (30). */
export const SLACK_ASSIST_CONTEXT_MAX_INPUT_ITEMS = 100;
export const SLACK_ASSIST_CONTEXT_MAX_SENDER_CHARS = 128;
export const SLACK_ASSIST_CONTEXT_MAX_INPUT_SENDER_CHARS = 512;
export const SLACK_ASSIST_CONTEXT_MAX_TEXT_CHARS = 4000;
/** Hard input DoS cap above Slack's 40,000-character single-message limit. */
export const SLACK_ASSIST_CONTEXT_MAX_INPUT_TEXT_CHARS = 50_000;
/** Normalized draft budget passed downstream to unified AI prompt builder. */
export const SLACK_ASSIST_DRAFT_MAX_CHARS = 8000;
/** Hard input DoS cap for raw draftText input. */
export const SLACK_ASSIST_DRAFT_MAX_INPUT_CHARS = 50_000;

export interface SlackAssistContextMessageLike {
  readonly senderName: string;
  readonly text: string;
  readonly isTarget?: boolean;
}

export interface NormalizedSlackAssistContextMessage {
  readonly senderName: string;
  readonly text: string;
  readonly isTarget: boolean;
}

export function sliceSafeUtf16(input: string, maxChars: number): string {
  if (input.length <= maxChars) {
    return input;
  }
  if (maxChars <= 0) {
    return '';
  }
  const lastCode = input.charCodeAt(maxChars - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    return input.slice(0, maxChars - 1);
  }
  return input.slice(0, maxChars);
}

export function normalizeSlackAssistDraftText(input: string): string {
  return sliceSafeUtf16(input, SLACK_ASSIST_DRAFT_MAX_CHARS);
}

export function normalizeSlackAssistContextItem(
  item: SlackAssistContextMessageLike,
): NormalizedSlackAssistContextMessage {
  return {
    senderName: sliceSafeUtf16(item.senderName, SLACK_ASSIST_CONTEXT_MAX_SENDER_CHARS),
    text: sliceSafeUtf16(item.text, SLACK_ASSIST_CONTEXT_MAX_TEXT_CHARS),
    isTarget: Boolean(item.isTarget),
  };
}

export function normalizeSlackAssistContextMessages(
  messages: readonly SlackAssistContextMessageLike[],
): NormalizedSlackAssistContextMessage[] {
  if (messages.length === 0) {
    return [];
  }
  let selected: readonly SlackAssistContextMessageLike[] = messages;
  if (messages.length > SLACK_ASSIST_CONTEXT_MAX_ITEMS) {
    const tailStart = messages.length - SLACK_ASSIST_CONTEXT_MAX_ITEMS;
    const targetIdx = messages.findIndex((msg) => Boolean(msg.isTarget));
    if (targetIdx >= 0 && targetIdx < tailStart) {
      selected = [
        messages[targetIdx]!,
        ...messages.slice(messages.length - (SLACK_ASSIST_CONTEXT_MAX_ITEMS - 1)),
      ];
    } else {
      selected = messages.slice(tailStart);
    }
  }
  return selected.map((item) => normalizeSlackAssistContextItem(item));
}
