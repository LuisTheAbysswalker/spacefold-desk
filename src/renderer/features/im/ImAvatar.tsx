import { memo, type ReactElement } from 'react';
import type { LocalImChat, LocalImTopic } from '../../../shared/local-im-types';
import agentMascotUrl from '../../assets/agent-mascot.jpg';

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
  { readonly box: string; readonly icon: number; readonly text: string; readonly dot: string }
> = {
  xs: { box: 'h-7 w-7 rounded-lg', icon: 14, text: 'text-[11px]', dot: 'h-2 w-2' },
  sm: { box: 'h-8 w-8 rounded-xl', icon: 16, text: 'text-xs', dot: 'h-2.5 w-2.5' },
  md: { box: 'h-10 w-10 rounded-xl', icon: 18, text: 'text-[13px]', dot: 'h-2.5 w-2.5' },
  lg: { box: 'h-16 w-16 rounded-2xl', icon: 28, text: 'text-xl', dot: 'h-3 w-3' },
};

type SemanticIconKind =
  | 'bell'
  | 'sun'
  | 'clock'
  | 'radar'
  | 'forum'
  | 'sparkles'
  | 'git-branch'
  | 'bot';

const MASCOT_GLYPHS = new Set(['', 'sparkles', 'mascot', 'agent', 'cat', 'assistant']);

function resolveSemanticIcon(
  rawGlyph: string,
  chat?: LocalImChat | null,
  topic?: LocalImTopic | null,
): SemanticIconKind | null {
  const lower = rawGlyph.trim().toLowerCase();
  if (
    lower === 'git-branch' ||
    lower === 'git_branch' ||
    lower === 'gitbranch' ||
    lower === 'branch' ||
    lower === 'pr'
  ) {
    return 'git-branch';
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
    if (chat.id === 'forum:engineering') return 'git-branch';
    if (chat.id === 'forum:automation') return 'bot';
  }
  if (topic) {
    if (topic.sourceKind === 'engineering_pr' || topic.sourceKind === 'post_deploy') {
      return 'git-branch';
    }
    if (
      topic.sourceKind === 'flow' ||
      topic.sourceKind === 'goal' ||
      topic.sourceKind === 'digest'
    ) {
      return 'bot';
    }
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
  switch (kind) {
    case 'bell':
      return 'border-sf-crimson/25 bg-[var(--sf-crimson-soft)] text-sf-crimson';
    case 'sun':
      return 'border-sf-amber/25 bg-[var(--sf-amber-soft)] text-sf-amber';
    case 'clock':
      return 'border-[var(--sf-border-strong)] bg-sf-elevated text-sf-text';
    case 'radar':
      return 'border-sf-emerald/25 bg-[var(--sf-emerald-soft)] text-sf-emerald';
    case 'forum':
      return 'border-[var(--sf-border-strong)] bg-sf-elevated text-sf-text';
    case 'sparkles':
      return 'border-[var(--sf-border-strong)] bg-sf-elevated text-sf-text';
    case 'git-branch':
      return 'border-[var(--sf-border-strong)] bg-sf-elevated text-sf-text';
    case 'bot':
      return 'border-[var(--sf-border-strong)] bg-sf-elevated text-sf-text';
  }
}

function renderSemanticSvg(kind: SemanticIconKind, size: number): ReactElement {
  const shared = {
    width: size,
    height: size,
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 1.7,
    strokeLinecap: 'round' as const,
    strokeLinejoin: 'round' as const,
    'aria-hidden': true as const,
  };

  switch (kind) {
    case 'bell':
      return (
        <svg {...shared}>
          <path d="M6.5 9.5a5.5 5.5 0 0 1 11 0c0 4.2 1.6 5.8 2.2 6.5H4.3c.6-.7 2.2-2.3 2.2-6.5Z" />
          <path d="M9.8 19a2.3 2.3 0 0 0 4.4 0" />
          <circle cx="17.8" cy="5.8" r="1.4" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'sun':
      return (
        <svg {...shared}>
          <circle cx="12" cy="12" r="4.2" />
          <path d="M12 3.2v2.1M12 18.7v2.1M4.8 4.8l1.5 1.5M17.7 17.7l1.5 1.5M3.2 12h2.1M18.7 12h2.1M4.8 19.2l1.5-1.5M17.7 6.3l1.5-1.5" />
        </svg>
      );
    case 'clock':
      return (
        <svg {...shared}>
          <circle cx="12" cy="12" r="8.2" />
          <path d="M12 7.5V12l3.2 2" />
        </svg>
      );
    case 'radar':
      return (
        <svg {...shared}>
          <circle cx="12" cy="12" r="8.2" strokeOpacity="0.4" />
          <circle cx="12" cy="12" r="4.6" strokeOpacity="0.7" />
          <path d="M12 12 17.5 6.5" />
          <circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none" />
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
            d="M12 3.5c.8 4.2 2.3 5.7 6.5 6.5-4.2.8-5.7 2.3-6.5 6.5-.8-4.2-2.3-5.7-6.5-6.5 4.2-.8 5.7-2.3 6.5-6.5Z"
            fill="currentColor"
            fillOpacity="0.16"
          />
          <circle cx="18.2" cy="17.8" r="1.3" fill="currentColor" stroke="none" />
        </svg>
      );
    case 'git-branch':
      return (
        <svg {...shared}>
          <line x1="6" y1="3.5" x2="6" y2="15" />
          <circle cx="18" cy="6.5" r="2.8" />
          <circle cx="6" cy="17.8" r="2.8" />
          <path d="M18 9.3a8.5 8.5 0 0 1-9.2 8.5" />
        </svg>
      );
    case 'bot':
      return (
        <svg {...shared}>
          <path d="M12 7.5V4.2h-3" />
          <rect x="4" y="7.5" width="16" height="11.5" rx="2.8" />
          <path d="M2.2 13.3H4M20 13.3h1.8" />
          <circle cx="9.4" cy="13.2" r="1.15" fill="currentColor" stroke="none" />
          <circle cx="14.6" cy="13.2" r="1.15" fill="currentColor" stroke="none" />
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
  const dims = SIZE_CLASSES[size];
  const rawGlyph = glyphOverride ?? (topic ? (topic.iconGlyph ?? '') : (chat?.avatarGlyph ?? ''));
  const useMascot = shouldUseMascot(forceMascot, rawGlyph, chat, topic);
  const semanticIcon = useMascot ? null : resolveSemanticIcon(rawGlyph, chat, topic);

  return (
    <div className={`relative shrink-0 select-none ${dims.box} ${className}`}>
      {useMascot ? (
        <div
          className={`h-full w-full overflow-hidden border border-[var(--sf-border-strong)] bg-sf-elevated shadow-[0_2px_10px_rgba(0,0,0,0.22)] ${dims.box}`}
        >
          <img
            src={agentMascotUrl}
            alt={chat?.title ? `${chat.title} 头像` : 'Agent 助手形象'}
            draggable={false}
            className="h-full w-full object-cover object-center"
          />
        </div>
      ) : semanticIcon ? (
        <div
          className={`flex h-full w-full items-center justify-center border ${toneClassesForIcon(semanticIcon)} ${dims.box}`}
        >
          {renderSemanticSvg(semanticIcon, dims.icon)}
        </div>
      ) : (
        <div
          className={`flex h-full w-full items-center justify-center border border-[var(--sf-border-strong)] bg-sf-elevated font-semibold text-sf-text ${dims.text} ${dims.box}`}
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
