import { useEffect, useMemo, useState, type ReactElement } from 'react';
import {
  formatTotpCode,
  type VaultEntryPayload,
} from '../../../shared/types';
import { CosmicIcon, EmptyErrorState, SpacefoldButton, StatusPill } from '../../components/ui';
import { safeGenerateTotpCode, sortVaultEntriesFavoritesFirst } from './vault-ui-utils';

export interface TotpCountdownRingProps {
  readonly remainingSeconds: number;
  readonly period: number;
  readonly size?: number;
  readonly urgent?: boolean;
}

/**
 * Authy-inspired smooth circular countdown progress ring with centered tabular seconds.
 */
export function TotpCountdownRing({
  remainingSeconds,
  period,
  size = 40,
  urgent = false,
}: TotpCountdownRingProps): ReactElement {
  const strokeWidth = 3;
  const radius = (size - strokeWidth) / 2;
  const circumference = 2 * Math.PI * radius;
  const clampedPeriod = Math.max(1, period);
  const clampedRemaining = Math.max(0, Math.min(clampedPeriod, remainingSeconds));
  const ratio = clampedRemaining / clampedPeriod;
  const dashOffset = circumference * (1 - ratio);

  return (
    <div
      className="relative inline-flex shrink-0 items-center justify-center select-none"
      style={{ width: size, height: size }}
      aria-label={`剩余 ${clampedRemaining} 秒刷新`}
    >
      <svg
        width={size}
        height={size}
        viewBox={`0 0 ${size} ${size}`}
        className="-rotate-90"
        aria-hidden="true"
      >
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke="var(--sf-border)"
          strokeWidth={strokeWidth}
        />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={radius}
          fill="none"
          stroke={urgent ? 'var(--sf-amber)' : 'var(--sf-emerald)'}
          strokeWidth={strokeWidth}
          strokeLinecap="round"
          strokeDasharray={circumference}
          strokeDashoffset={dashOffset}
          style={{ transition: 'stroke-dashoffset 220ms linear, stroke 180ms ease' }}
        />
      </svg>
      <span
        className={`absolute font-mono text-[11px] font-bold sf-tabular ${
          urgent ? 'text-sf-amber' : 'text-sf-text'
        }`}
      >
        {clampedRemaining}
      </span>
    </div>
  );
}

/**
 * Computes a clean 1-2 character service monogram (e.g., "GitHub" -> "GH",
 * "Cloudflare" -> "CF", "阿里云" -> "阿") for Authy-style token badges.
 */
export function resolveTotpMonogram(title: string, issuer?: string): string {
  const source = (issuer?.trim() || title.trim()).replace(/^https?:\/\//i, '');
  if (!source) return '2F';
  const asciiWords = source
    .replace(/[^A-Za-z0-9\s._-]+/g, ' ')
    .trim()
    .split(/[\s._-]+/)
    .filter((w) => w.length > 0);
  if (asciiWords.length >= 2) {
    return `${asciiWords[0]![0]}${asciiWords[1]![0]}`.toUpperCase();
  }
  if (asciiWords.length === 1 && asciiWords[0]!.length >= 2) {
    const word = asciiWords[0]!;
    const capitals = word.slice(1).match(/[A-Z]/);
    if (capitals && capitals[0]) {
      return `${word[0]}${capitals[0]}`.toUpperCase();
    }
    return word.slice(0, 2).toUpperCase();
  }
  return Array.from(source)[0]?.toUpperCase() ?? '2F';
}

const BADGE_TINTS: readonly string[] = [
  'border-sf-emerald/35 bg-[var(--sf-emerald-soft)] text-sf-emerald',
  'border-sf-amber/35 bg-[var(--sf-amber-soft)] text-sf-amber',
  'border-[var(--sf-border-strong)] bg-sf-recessed text-sf-text',
];

function badgeTintClassFor(key: string): string {
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
  }
  return BADGE_TINTS[hash % BADGE_TINTS.length] ?? BADGE_TINTS[0]!;
}

function StarGlyph({ filled }: { readonly filled: boolean }): ReactElement {
  return (
    <svg
      width={13}
      height={13}
      viewBox="0 0 24 24"
      fill={filled ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
    </svg>
  );
}

export interface VaultTotpAuthenticatorViewProps {
  readonly entries: readonly VaultEntryPayload[];
  readonly nowMs: number;
  readonly busy: boolean;
  readonly onCopyTotp: (entry: VaultEntryPayload, code: string) => Promise<void>;
  readonly onToggleFavorite: (entry: VaultEntryPayload) => Promise<void>;
  readonly onEditEntry: (entry: VaultEntryPayload) => void;
  readonly onDeleteEntry: (entry: VaultEntryPayload) => void;
  readonly onOpenQuickAdd: () => void;
}

export function VaultTotpAuthenticatorView({
  entries,
  nowMs,
  busy,
  onCopyTotp,
  onToggleFavorite,
  onEditEntry,
  onDeleteEntry,
  onOpenQuickAdd,
}: VaultTotpAuthenticatorViewProps): ReactElement {
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [favoritesOnly, setFavoritesOnly] = useState<boolean>(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  useEffect(() => {
    if (!copiedId) return undefined;
    const timer = window.setTimeout(() => {
      setCopiedId((prev) => (prev === copiedId ? null : prev));
    }, 1800);
    return () => window.clearTimeout(timer);
  }, [copiedId]);

  const totpEntries = useMemo(
    () => sortVaultEntriesFavoritesFirst(entries.filter((entry) => entry.totp !== null)),
    [entries],
  );

  const favCount = useMemo(
    () => totpEntries.filter((entry) => entry.favorite).length,
    [totpEntries],
  );

  const filteredTotpEntries = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return totpEntries.filter((entry) => {
      if (favoritesOnly && !entry.favorite) return false;
      if (q.length === 0) return true;
      const haystack = [
        entry.title,
        entry.username,
        entry.totp?.issuer ?? '',
        entry.totp?.account ?? '',
        ...entry.urls,
        ...entry.tags,
      ]
        .join(' ')
        .toLowerCase();
      return haystack.includes(q);
    });
  }, [favoritesOnly, searchQuery, totpEntries]);

  const handleCardCopy = async (entry: VaultEntryPayload): Promise<void> => {
    const fresh = safeGenerateTotpCode(entry.totp, Date.now());
    if (!fresh) return;
    await onCopyTotp(entry, fresh.code);
    setCopiedId(entry.id);
  };

  return (
    <div
      data-testid="vault-totp-authenticator-view"
      className="flex min-w-0 flex-1 flex-col overflow-hidden bg-sf-surface"
    >
      {/* Focused Authy-style Toolbar */}
      <div className="flex shrink-0 flex-wrap items-center gap-2.5 border-b border-[var(--sf-border-subtle)] px-5 py-3">
        <div className="relative min-w-[200px] flex-1">
          <CosmicIcon
            glyph="search"
            size={14}
            className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sf-muted"
          />
          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="搜索动态码服务名、账号、域名或标签…"
            aria-label="搜索动态码 2FA"
            className="sf-input w-full rounded-xl py-2 pl-9 pr-3 text-xs"
          />
        </div>

        <button
          type="button"
          data-testid="vault-totp-filter-favorites"
          aria-pressed={favoritesOnly}
          onClick={() => setFavoritesOnly((prev) => !prev)}
          className={`inline-flex shrink-0 items-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-medium transition-colors ${
            favoritesOnly
              ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text'
              : 'border-[var(--sf-border)] bg-sf-recessed text-sf-muted hover:border-[var(--sf-border-strong)] hover:text-sf-text'
          }`}
        >
          <span className={favoritesOnly ? 'text-sf-amber' : ''}>
            <StarGlyph filled={favoritesOnly} />
          </span>
          <span>收藏</span>
          <span className="font-mono text-[11px] sf-tabular opacity-75">{favCount}</span>
        </button>

        <SpacefoldButton
          variant="primary"
          size="sm"
          icon="plus"
          data-testid="vault-totp-quick-add-btn"
          disabled={busy}
          onClick={onOpenQuickAdd}
        >
          绑定 2FA 动态码
        </SpacefoldButton>
      </div>

      {/* Token Grid */}
      <div className="flex-1 overflow-y-auto px-5 py-4">
        {totpEntries.length === 0 ? (
          <div className="flex h-full items-center justify-center">
            <EmptyErrorState
              kind="empty"
              variant="bare"
              glyph="quantumKey"
              title="还没有绑定 2FA 动态码"
              description="支持直接粘贴二维码截图（⌘V）、选择图片或输入 otpauth:// 链接 / Base32 密钥。无需填写密码即可保存，并经 AES-256-GCM 同步至手机与私有 Git。"
              actions={
                <SpacefoldButton
                  variant="primary"
                  size="sm"
                  icon="plus"
                  data-testid="vault-totp-empty-add-btn"
                  disabled={busy}
                  onClick={onOpenQuickAdd}
                >
                  绑定首个 2FA 动态码
                </SpacefoldButton>
              }
            />
          </div>
        ) : filteredTotpEntries.length === 0 ? (
          <div className="flex h-full items-center justify-center">
            <EmptyErrorState
              kind="empty"
              variant="bare"
              glyph="search"
              title="没有匹配的动态码账号"
              description="请尝试清除搜索词或取消「收藏」筛选。"
              actions={
                <SpacefoldButton
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setSearchQuery('');
                    setFavoritesOnly(false);
                  }}
                >
                  重置筛选
                </SpacefoldButton>
              }
            />
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
            {filteredTotpEntries.map((entry) => {
              const snap = safeGenerateTotpCode(entry.totp, nowMs);
              if (!snap) return null;
              const isUrgent = snap.remainingSeconds <= 5;
              const showNextProminent = snap.remainingSeconds <= 8;
              const isCopied = copiedId === entry.id;
              const issuer = entry.totp?.issuer?.trim() || '';
              const account = entry.username.trim() || entry.totp?.account?.trim() || '';
              const monogram = resolveTotpMonogram(entry.title, issuer);
              const badgeTint = badgeTintClassFor(issuer || entry.title);
              const isTotpOnly = entry.password.length === 0;

              return (
                <article
                  key={entry.id}
                  role="button"
                  tabIndex={0}
                  data-testid={`vault-auth-card-${entry.id}`}
                  aria-label={`复制 ${entry.title} 2FA 动态码 ${formatTotpCode(snap.code)}`}
                  onClick={() => void handleCardCopy(entry)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      void handleCardCopy(entry);
                    }
                  }}
                  className={`group flex cursor-pointer flex-col justify-between gap-3 rounded-2xl border p-4 transition-all outline-none focus-visible:ring-2 focus-visible:ring-[var(--sf-border-strong)] ${
                    isCopied
                      ? 'border-sf-emerald/55 bg-sf-emerald/[0.06]'
                      : isUrgent
                        ? 'border-sf-amber/45 bg-sf-elevated hover:border-sf-amber/70'
                        : 'border-[var(--sf-border)] bg-sf-elevated hover:border-[var(--sf-border-strong)]'
                  }`}
                >
                  {/* Top Row: Monogram + Issuer/Account + Actions */}
                  <div className="flex items-start justify-between gap-2.5">
                    <div className="flex min-w-0 items-center gap-2.5">
                      <div
                        className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border font-mono text-xs font-bold tracking-tight ${badgeTint}`}
                      >
                        {monogram}
                      </div>
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5">
                          <h4 className="truncate text-[13.5px] font-semibold text-sf-text">
                            {entry.title}
                          </h4>
                          {isTotpOnly ? (
                            <span className="shrink-0 rounded border border-[var(--sf-border-subtle)] bg-sf-recessed px-1.5 py-0.5 text-[9.5px] font-medium text-sf-muted">
                              仅 2FA
                            </span>
                          ) : null}
                        </div>
                        <p className="mt-0.5 truncate font-mono text-[11px] text-sf-muted">
                          {account || issuer || `${entry.totp?.digits ?? 6}位 · ${entry.totp?.algorithm ?? 'SHA1'}`}
                        </p>
                      </div>
                    </div>

                    <div
                      className="flex shrink-0 items-center gap-0.5"
                      onClick={(event) => event.stopPropagation()}
                    >
                      <button
                        type="button"
                        disabled={busy}
                        aria-pressed={entry.favorite}
                        aria-label={entry.favorite ? `取消收藏 ${entry.title}` : `收藏 ${entry.title}`}
                        onClick={() => void onToggleFavorite(entry)}
                        className={`inline-flex h-7 w-7 items-center justify-center rounded-lg transition-colors hover:bg-sf-accent-soft ${
                          entry.favorite ? 'text-sf-amber' : 'text-sf-muted hover:text-sf-text'
                        }`}
                      >
                        <StarGlyph filled={entry.favorite} />
                      </button>
                      <SpacefoldButton
                        variant="ghost"
                        size="xs"
                        icon="stylusEdit"
                        aria-label={`编辑 ${entry.title}`}
                        disabled={busy}
                        onClick={() => onEditEntry(entry)}
                      />
                      <SpacefoldButton
                        variant="ghost"
                        size="xs"
                        icon="trash"
                        aria-label={`删除 ${entry.title}`}
                        disabled={busy}
                        onClick={() => onDeleteEntry(entry)}
                      />
                    </div>
                  </div>

                  {/* Centerpiece Row: Large Spaced Code + Authy Circular Ring */}
                  <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed px-3.5 py-2.5">
                    <div className="min-w-0">
                      <div
                        data-testid={`vault-auth-code-${entry.id}`}
                        className={`font-mono text-[26px] font-bold leading-none tracking-[0.14em] sf-tabular ${
                          isUrgent ? 'text-sf-amber' : 'text-sf-text'
                        }`}
                      >
                        {formatTotpCode(snap.code)}
                      </div>
                    </div>

                    <TotpCountdownRing
                      remainingSeconds={snap.remainingSeconds}
                      period={snap.period}
                      size={40}
                      urgent={isUrgent}
                    />
                  </div>

                  {/* Footer Row: Next Code Preview + Copy State */}
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <span
                      data-testid={`vault-auth-next-${entry.id}`}
                      className={`font-mono sf-tabular transition-colors ${
                        showNextProminent ? 'font-semibold text-sf-amber' : 'text-sf-muted'
                      }`}
                    >
                      下期 {formatTotpCode(snap.nextCode)}
                    </span>

                    {isCopied ? (
                      <span data-testid={`vault-auth-copied-${entry.id}`}>
                        <StatusPill tone="emerald" indicator="dot" size="sm">
                          已复制
                        </StatusPill>
                      </span>
                    ) : (
                      <span className="text-[10.5px] text-sf-muted transition-colors group-hover:text-sf-text">
                        点击复制
                      </span>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
