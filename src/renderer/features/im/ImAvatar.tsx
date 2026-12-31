import { memo, useState, type ReactElement } from 'react';
import type { LocalImChat, LocalImTopic } from '../../../shared/local-im-types';
import agentMascotUrl from '../../assets/agent-mascot.gif';
import imAlertsUrl from '../../assets/im-icons/alerts.png';
import imAutomationUrl from '../../assets/im-icons/automation.png';
import imBriefingUrl from '../../assets/im-icons/briefing.png';
import imCronUrl from '../../assets/im-icons/cron.png';
import imEngineeringUrl from '../../assets/im-icons/engineering.png';
import imIntelUrl from '../../assets/im-icons/intel.png';
import imSlackUrl from '../../assets/im-icons/slack.png';

export type ImAvatarSize = 'xs' | 'sm' | 'md' | 'lg';

export interface ImAvatarProps {
  readonly chat?: LocalImChat | null;
  readonly topic?: LocalImTopic | null;
  /** Force rendering the Agent mascot photo (e.g. assistant message bubbles). */
  readonly forceMascot?: boolean;
  readonly glyphOverride?: string | null;
  readonly size?: ImAvatarSize;
  readonly isRunning?: boolean;
  readonly hasPendingApproval?: boolean;
  readonly className?: string;
}

const SIZE_CLASSES: Record<
  ImAvatarSize,
  {
    readonly box: string;
    readonly radius: string;
    readonly icon: number;
    readonly text: string;
    readonly dot: string;
  }
> = {
  xs: { box: 'h-7 w-7', radius: 'rounded-lg', icon: 14, text: 'text-[11px]', dot: 'h-2 w-2' },
  sm: { box: 'h-8 w-8', radius: 'rounded-xl', icon: 16, text: 'text-xs', dot: 'h-2.5 w-2.5' },
  md: { box: 'h-10 w-10', radius: 'rounded-xl', icon: 18, text: 'text-[13px]', dot: 'h-2.5 w-2.5' },
  lg: { box: 'h-16 w-16', radius: 'rounded-2xl', icon: 28, text: 'text-xl', dot: 'h-3 w-3' },
};

type SemanticIconKind =
  | 'bell'
  | 'sun'
  | 'clock'
  | 'radar'
  | 'forum'
  | 'sparkles'
  | 'git-branch'
  | 'git-pull-request'
  | 'bot'
  | 'workflow'
  | 'target'
  | 'activity'
  | 'file-text'
  | 'slack';

const MASCOT_GLYPHS = new Set(['', 'sparkles', 'mascot', 'agent', 'cat', 'assistant']);

function resolveSemanticIcon(
  rawGlyph: string,
  chat?: LocalImChat | null,
  topic?: LocalImTopic | null,
): SemanticIconKind | null {
  const lower = rawGlyph.trim().toLowerCase();
  if (lower === 'slack' || lower === 'slack-inbox' || lower === 'slack_inbox') {
    return 'slack';
  }
  if (
    lower === 'git-pull-request' ||
    lower === 'git_pull_request' ||
    lower === 'pull-request' ||
    lower === 'pr'
  ) {
    return 'git-pull-request';
  }
  if (
    lower === 'git-branch' ||
    lower === 'git_branch' ||
    lower === 'gitbranch' ||
    lower === 'branch'
  ) {
    return 'git-branch';
  }
  if (lower === 'workflow' || lower === 'flow') return 'workflow';
  if (lower === 'target' || lower === 'goal') return 'target';
  if (lower === 'activity' || lower === 'pulse' || lower === 'post-deploy') return 'activity';
  if (lower === 'file-text' || lower === 'file_text' || lower === 'digest' || lower === 'doc') {
    return 'file-text';
  }
  if (lower === 'bot' || lower === 'automation' || lower === 'robot') {
    return 'bot';
  }
  if (lower === 'bell' || lower === 'alert' || lower === 'alerts') return 'bell';
  if (lower === 'sun' || lower === 'briefing' || lower === 'sunrise') return 'sun';
  if (lower === 'clock' || lower === 'cron' || lower === 'schedule' || lower === 'timer') return 'clock';
  if (lower === 'radar' || lower === 'intel' || lower === 'rss' || lower === 'signal') return 'radar';
  if (lower === 'hash' || lower === 'folder' || lower === 'topic' || lower === 'forum') return 'forum';
  if (lower === 'sparkles' || lower === 'sparkle') return 'sparkles';

  if (chat?.kind === 'channel') {
    if (chat.id.includes('alert')) return 'bell';
    if (chat.id.includes('brief')) return 'sun';
    if (chat.id.includes('cron')) return 'clock';
    if (chat.id.includes('intel')) return 'radar';
    return 'bell';
  }
  if (chat?.kind === 'forum' && !topic) {
    if (chat.id === 'forum:engineering') return 'git-pull-request';
    if (chat.id === 'forum:automation') return 'workflow';
  }
  if (topic) {
    if (topic.sourceKind === 'engineering_pr') return 'git-pull-request';
    if (topic.sourceKind === 'post_deploy') return 'activity';
    if (topic.sourceKind === 'flow') return 'workflow';
    if (topic.sourceKind === 'goal') return 'target';
    if (topic.sourceKind === 'digest') return 'file-text';
    if (topic.sourceKind === 'system') return 'sparkles';
  }
  if (chat?.kind === 'forum' || topic) {
    return rawGlyph.trim().length === 0 || /^[a-z0-9_-]{3,}$/i.test(lower) ? 'forum' : null;
  }
  return null;
}

function shouldUseMascot(
  forceMascot: boolean,
  rawGlyph: string,
  chat?: LocalImChat | null,
  topic?: LocalImTopic | null,
): boolean {
  if (forceMascot) return true;
  const lower = rawGlyph.trim().toLowerCase();
  if (lower === 'mascot' || lower === 'cat') return true;
  if (topic) return false;
  if (!chat) return MASCOT_GLYPHS.has(lower);
  if (chat.id === 'assistant:main') return true;
  if (chat.kind === 'dm' && MASCOT_GLYPHS.has(lower)) return true;
  return false;
}

function toneClassesForIcon(kind: SemanticIconKind): string {
  const specular = 'shadow-[inset_0_1px_0_rgba(255,255,255,0.08)]';
  switch (kind) {
    case 'bell':
      return `border-sf-crimson/30 bg-[var(--sf-crimson-soft)] text-sf-crimson ${specular}`;
    case 'sun':
      return `border-sf-amber/30 bg-[var(--sf-amber-soft)] text-sf-amber ${specular}`;
    case 'clock':
      return `border-cyan-500/25 bg-cyan-500/10 text-cyan-700 dark:text-cyan-300 ${specular}`;
    case 'radar':
      return `border-sf-emerald/30 bg-[var(--sf-emerald-soft)] text-sf-emerald ${specular}`;
    case 'git-branch':
    case 'git-pull-request':
      return `border-sky-500/30 bg-sky-500/12 text-sky-600 dark:text-sky-400 ${specular}`;
    case 'bot':
    case 'workflow':
      return `border-teal-500/30 bg-teal-500/12 text-teal-600 dark:text-teal-400 ${specular}`;
    case 'target':
      return `border-sf-amber/30 bg-[var(--sf-amber-soft)] text-sf-amber ${specular}`;
    case 'activity':
      return `border-sf-emerald/30 bg-[var(--sf-emerald-soft)] text-sf-emerald ${specular}`;
    case 'file-text':
      return `border-slate-400/30 bg-slate-400/12 text-slate-600 dark:text-slate-300 ${specular}`;
    case 'slack':
      return `border-[var(--sf-border-strong)] bg-sf-elevated text-sf-text ${specular}`;
    case 'forum':
      return `border-[var(--sf-border-strong)] bg-sf-elevated text-sf-text ${specular}`;
    case 'sparkles':
      return `border-sf-amber/25 bg-[var(--sf-amber-soft)] text-sf-amber ${specular}`;
  }
}

function renderSemanticSvg(kind: SemanticIconKind, size: number): ReactElement {
  const shared = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.75,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true as const,
  };

  switch (kind) {
    case 'bell':
      return (
        <svg {...shared}>
          <path
            d="M6.5 9.6a5.5 5.5 0 0 1 11 0c0 4.1 1.5 5.7 2.2 6.4H4.3c.7-.7 2.2-2.3 2.2-6.4Z"
            fill="currentColor"
            fillOpacity="0.14"
          />
          <path d="M9.8 19a2.3 2.3 0 0 0 4.4 0" />
          <circle cx="18" cy="5.6" r="1.7" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'sun':
      return (
        <svg {...shared}>
          <circle cx="12" cy="12" r="4.3" fill="currentColor" fillOpacity="0.18" />
          <path d="M12 3v2.2M12 18.8V21M4.9 4.9l1.55 1.55M17.55 17.55 19.1 19.1M3 12h2.2M18.8 12H21M4.9 19.1l1.55-1.55M17.55 6.45 19.1 4.9" />
        </svg>
      );
    case 'clock':
      return (
        <svg {...shared}>
          <circle cx="12" cy="12" r="8.2" fill="currentColor" fillOpacity="0.10" />
          <path d="M12 7.4V12l3.3 2.1" />
          <circle cx="12" cy="12" r="1.2" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'radar':
      return (
        <svg {...shared}>
          <circle cx="12" cy="12" r="8.4" strokeOpacity="0.38" />
          <circle cx="12" cy="12" r="4.8" strokeOpacity="0.72" />
          <path d="M12 12 17.8 6.2A8.4 8.4 0 0 1 20.4 12Z" fill="currentColor" fillOpacity="0.22" stroke="none" />
          <path d="M12 12 17.8 6.2" />
          <circle cx="12" cy="12" r="1.8" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'forum':
      return (
        <svg {...shared}>
          <path d="M9.5 4.5 7.5 19.5M16.5 4.5l-2 15M4.5 9.2h15M3.8 14.8h15" />
        </svg>
      );
    case 'sparkles':
      return (
        <svg {...shared}>
          <path
            d="M12 3.4c.85 4.2 2.4 5.75 6.6 6.6-4.2.85-5.75 2.4-6.6 6.6-.85-4.2-2.4-5.75-6.6-6.6 4.2-.85 5.75-2.4 6.6-6.6Z"
            fill="currentColor"
            fillOpacity="0.20"
          />
          <circle cx="18.3" cy="18" r="1.4" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'git-branch':
      return (
        <svg {...shared}>
          <line x1="6.5" y1="8.2" x2="6.5" y2="15.4" />
          <circle cx="6.5" cy="5.8" r="2.4" fill="currentColor" fillOpacity="0.22" />
          <circle cx="17.5" cy="7.2" r="2.4" fill="currentColor" fillOpacity="0.22" />
          <circle cx="6.5" cy="18" r="2.4" fill="currentColor" fillOpacity="0.22" />
          <path d="M17.5 9.6c0 4.6-3.4 7.8-8.6 8.2" />
        </svg>
      );
    case 'git-pull-request':
      return (
        <svg {...shared}>
          <circle cx="6.5" cy="6" r="2.4" fill="currentColor" fillOpacity="0.22" />
          <circle cx="6.5" cy="18" r="2.4" fill="currentColor" fillOpacity="0.22" />
          <circle cx="17.5" cy="18" r="2.4" fill="currentColor" fillOpacity="0.22" />
          <line x1="6.5" y1="8.4" x2="6.5" y2="15.6" />
          <path d="M13 6h2.2a2.3 2.3 0 0 1 2.3 2.3v7.3" />
          <path d="M14.8 4.2 12.6 6l2.2 1.8" />
        </svg>
      );
    case 'bot':
    case 'workflow':
      return (
        <svg {...shared}>
          <rect x="4" y="4.2" width="6" height="6" rx="1.8" fill="currentColor" fillOpacity="0.20" />
          <rect x="14" y="13.8" width="6" height="6" rx="1.8" fill="currentColor" fillOpacity="0.20" />
          <circle cx="17" cy="7.2" r="2.4" fill="currentColor" fillOpacity="0.16" />
          <path d="M10 7.2h4.6M7 10.2v3.6a3 3 0 0 0 3 3h4" />
        </svg>
      );
    case 'target':
      return (
        <svg {...shared}>
          <circle cx="12" cy="12" r="8.2" strokeOpacity="0.45" />
          <circle cx="12" cy="12" r="4.8" />
          <circle cx="12" cy="12" r="1.9" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'activity':
      return (
        <svg {...shared}>
          <path d="M3 12h4.2l2.3-6 4.4 12 2.4-6H21" />
        </svg>
      );
    case 'file-text':
      return (
        <svg {...shared}>
          <path
            d="M14.5 3.5H7.2a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h9.6a2 2 0 0 0 2-2V7.8L14.5 3.5Z"
            fill="currentColor"
            fillOpacity="0.12"
          />
          <path d="M14.2 3.5V8h4.6M8.8 12.5h6.4M8.8 16h4.2" />
        </svg>
      );
    case 'slack':
      return (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          {/* Geometric Slack hash mark in zero-purple semantic palette (cyan / emerald / amber / crimson) */}
          <rect x="3.5" y="7.9" width="7.2" height="2.8" rx="1.4" fill="#36C5F0" />
          <circle cx="9.3" cy="4.9" r="1.4" fill="#36C5F0" />
          <rect x="13.3" y="3.5" width="2.8" height="7.2" rx="1.4" fill="#2EB67D" />
          <circle cx="19.1" cy="9.3" r="1.4" fill="#2EB67D" />
          <rect x="13.3" y="13.3" width="7.2" height="2.8" rx="1.4" fill="#ECB22E" />
          <circle cx="14.7" cy="19.1" r="1.4" fill="#ECB22E" />
          <rect x="7.9" y="13.3" width="2.8" height="7.2" rx="1.4" fill="#E01E5A" />
          <circle cx="4.9" cy="14.7" r="1.4" fill="#E01E5A" />
        </svg>
      );
  }
}

function safeShortSymbol(rawGlyph: string, fallbackTitle?: string): string {
  const trimmed = rawGlyph.trim();
  // Only display raw glyph text when it is a compact 1–2 char symbol/emoji (never multi-letter icon slugs!)
  if (trimmed.length > 0 && !/^[a-z0-9_-]{3,}$/i.test(trimmed)) {
    const chars = Array.from(trimmed);
    if (chars.length <= 2) {
      return trimmed;
    }
  }
  const titleChar = Array.from((fallbackTitle ?? '').trim())[0];
  return titleChar ? titleChar.toUpperCase() : 'A';
}

export const AGENT_MASCOT_SRC = agentMascotUrl;

const SEMANTIC_ILLUSTRATION_SRC: Partial<Record<SemanticIconKind, string>> = {
  'git-branch': imEngineeringUrl,
  'git-pull-request': imEngineeringUrl,
  bot: imAutomationUrl,
  workflow: imAutomationUrl,
  bell: imAlertsUrl,
  sun: imBriefingUrl,
  clock: imCronUrl,
  radar: imIntelUrl,
  slack: imSlackUrl,
};

export interface ImGlyphPreset {
  readonly value: string;
  readonly label: string;
}

export const IM_ILLUSTRATED_GLYPH_PRESETS: readonly ImGlyphPreset[] = [
  { value: 'mascot', label: "Lu's Agent 主助手" },
  { value: 'git-pull-request', label: '工程交付' },
  { value: 'workflow', label: '自动化中心' },
  { value: 'bell', label: '系统告警' },
  { value: 'sun', label: '早报频道' },
  { value: 'clock', label: '定时任务' },
  { value: 'radar', label: '情报雷达' },
  { value: 'slack', label: 'Slack 待办' },
];

export const ImAvatar = memo(function ImAvatar({
  chat,
  topic,
  forceMascot = false,
  glyphOverride,
  size = 'md',
  isRunning = false,
  hasPendingApproval = false,
  className = '',
}: ImAvatarProps): ReactElement {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const dims = SIZE_CLASSES[size];
  const rawGlyph = glyphOverride ?? (topic ? (topic.iconGlyph ?? '') : (chat?.avatarGlyph ?? ''));
  const useMascot = shouldUseMascot(forceMascot, rawGlyph, chat, topic);
  const semanticIcon = useMascot ? null : resolveSemanticIcon(rawGlyph, chat, topic);
  const illustrationSrc = semanticIcon ? SEMANTIC_ILLUSTRATION_SRC[semanticIcon] : undefined;
  const showMascotImage = useMascot && failedSrc !== agentMascotUrl;
  const showSemanticIllustration =
    illustrationSrc !== undefined && failedSrc !== illustrationSrc;

  return (
    <div className={`relative shrink-0 select-none ${dims.box} ${dims.radius} ${className}`}>
      {showMascotImage ? (
        <div
          className={`h-full w-full overflow-hidden border border-[var(--sf-border-strong)] bg-sf-elevated shadow-[0_2px_10px_rgba(0,0,0,0.22)] ${dims.radius}`}
        >
          <img
            src={agentMascotUrl}
            alt={chat?.title ? `${chat.title} 头像` : 'Agent 助手形象'}
            data-im-illustration="mascot"
            draggable={false}
            onError={() => setFailedSrc(agentMascotUrl)}
            className="h-full w-full p-[1.5px] object-contain object-bottom"
          />
        </div>
      ) : useMascot ? (
        <div
          className={`flex h-full w-full items-center justify-center border ${toneClassesForIcon('sparkles')} ${dims.radius}`}
        >
          {renderSemanticSvg('sparkles', dims.icon)}
        </div>
      ) : showSemanticIllustration && semanticIcon ? (
        <div
          className={`h-full w-full overflow-hidden border border-[var(--sf-border-strong)] bg-sf-elevated shadow-[0_2px_8px_rgba(0,0,0,0.18)] ${dims.radius}`}
        >
          <img
            src={illustrationSrc}
            alt=""
            aria-hidden="true"
            data-im-illustration={semanticIcon}
            draggable={false}
            onError={() => setFailedSrc(illustrationSrc)}
            className="h-full w-full p-[2.5px] object-contain object-center"
          />
        </div>
      ) : semanticIcon ? (
        <div
          className={`flex h-full w-full items-center justify-center border ${toneClassesForIcon(semanticIcon)} ${dims.radius}`}
        >
          {renderSemanticSvg(semanticIcon, dims.icon)}
        </div>
      ) : (
        <div
          className={`flex h-full w-full items-center justify-center border border-[var(--sf-border-strong)] bg-sf-elevated font-semibold text-sf-text ${dims.text} ${dims.radius}`}
        >
          <span>{safeShortSymbol(rawGlyph, topic?.title ?? chat?.title)}</span>
        </div>
      )}

      {isRunning ? (
        <span
          title="Agent 运行中"
          className={`absolute -bottom-0.5 -right-0.5 flex ${dims.dot} items-center justify-center rounded-full bg-sf-bg ring-2 ring-[var(--sf-bg)]`}
        >
          <span className="absolute inline-flex h-2 w-2 animate-ping motion-reduce:animate-none rounded-full bg-sf-emerald opacity-65" />
          <span className="relative inline-flex h-1.5 w-1.5 rounded-full bg-sf-emerald" />
        </span>
      ) : hasPendingApproval ? (
        <span
          title="等待写入审批"
          className={`absolute -bottom-0.5 -right-0.5 flex ${dims.dot} items-center justify-center rounded-full bg-sf-bg ring-2 ring-[var(--sf-bg)]`}
        >
          <span className="relative inline-flex h-2 w-2 rounded-full bg-sf-amber" />
        </span>
      ) : null}
    </div>
  );
});
