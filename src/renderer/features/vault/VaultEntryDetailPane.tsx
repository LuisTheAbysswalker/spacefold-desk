import type { ReactElement } from 'react';
import {
  formatTotpCode,
  type PeerCustomConfig,
  type TailscalePeer,
  type VaultEntryPayload,
} from '../../../shared/types';
import { SpacefoldButton, StatusPill } from '../../components/ui';
import { VaultEyeIcon, VaultStarIcon } from './vault-primitives';
import {
  VAULT_CATEGORY_LABEL_MAP,
  VAULT_CATEGORY_TONE_MAP,
  doesEntryMatchPeer,
  formatVaultUpdatedTime,
  resolveVaultPeerLabel,
  safeGenerateTotpCode,
} from './vault-ui-utils';

export interface VaultEntryDetailPaneProps {
  readonly entry: VaultEntryPayload;
  readonly peers: readonly TailscalePeer[];
  readonly peerConfigs: Readonly<Record<string, PeerCustomConfig>>;
  readonly busy: boolean;
  readonly nowMs: number;
  readonly isRevealed: boolean;
  readonly isWeak: boolean;
  readonly isReused: boolean;
  readonly revealedCustomFieldKeys: ReadonlySet<string>;
  readonly onToggleFavorite: (entry: VaultEntryPayload) => Promise<void>;
  readonly onEdit: (entry: VaultEntryPayload) => void;
  readonly onDelete: (entry: VaultEntryPayload) => void;
  readonly onToggleRevealPassword: (entryId: string) => void;
  readonly onToggleRevealCustomField: (fieldKey: string) => void;
  readonly onCopyUsername: (username: string) => Promise<void>;
  readonly onCopyPassword: (entry: VaultEntryPayload) => Promise<void>;
  readonly onCopyTotp: (entry: VaultEntryPayload, code: string) => Promise<void>;
  readonly onCopyCustomField: (label: string, value: string, hidden: boolean) => Promise<void>;
}

/**
 * Renders a single credential entry's full detail card: header badges, favorite/edit/delete
 * actions, bound Tailnet devices/URLs/packages/tags, username, revealable password, live TOTP
 * countdown widget, custom fields, and notes.
 */
export function VaultEntryDetailPane({
  entry,
  peers,
  peerConfigs,
  busy,
  nowMs,
  isRevealed,
  isWeak,
  isReused,
  revealedCustomFieldKeys,
  onToggleFavorite,
  onEdit,
  onDelete,
  onToggleRevealPassword,
  onToggleRevealCustomField,
  onCopyUsername,
  onCopyPassword,
  onCopyTotp,
  onCopyCustomField,
}: VaultEntryDetailPaneProps): ReactElement {
  const totpSnap = safeGenerateTotpCode(entry.totp, nowMs);
  const matchedPeers = peers.filter((peer) => doesEntryMatchPeer(entry, peer, peerConfigs));
  const unmatchedHosts = entry.peerHosts.filter((host) => {
    const low = host.trim().toLowerCase();
    return !matchedPeers.some(
      (peer) =>
        peer.ip.toLowerCase() === low ||
        peer.hostName.toLowerCase() === low ||
        resolveVaultPeerLabel(peer, peerConfigs).toLowerCase() === low,
    );
  });

  return (
    <article
      data-testid={`vault-entry-card-${entry.id}`}
      className="flex flex-col justify-between gap-3 rounded-2xl border border-[var(--sf-border)] bg-sf-elevated p-4 transition-colors hover:border-[var(--sf-border-strong)]"
    >
      <div className="space-y-2.5">
        {/* Card Header */}
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 space-y-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <StatusPill
                tone={VAULT_CATEGORY_TONE_MAP[entry.category]}
                indicator="none"
                size="sm"
              >
                {VAULT_CATEGORY_LABEL_MAP[entry.category]}
              </StatusPill>
              {entry.password.length === 0 && entry.totp !== null ? (
                <StatusPill tone="emerald" indicator="none" size="sm">
                  仅 2FA
                </StatusPill>
              ) : null}
              {entry.autoSubmit && entry.password.length > 0 ? (
                <span className="rounded-md border border-[var(--sf-border-subtle)] bg-sf-recessed px-1.5 py-0.5 text-[10px] text-sf-muted">
                  自动回车
                </span>
              ) : null}
              {isWeak ? (
                <StatusPill tone="crimson" indicator="none" size="sm">
                  弱密码
                </StatusPill>
              ) : null}
              {isReused ? (
                <StatusPill tone="amber" indicator="none" size="sm">
                  重复密码
                </StatusPill>
              ) : null}
            </div>
            <h4 className="truncate text-[13px] font-semibold text-sf-text">{entry.title}</h4>
          </div>

          <div className="flex shrink-0 items-center gap-1">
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
              <VaultStarIcon filled={entry.favorite} />
            </button>
            <SpacefoldButton
              variant="ghost"
              size="xs"
              icon="stylusEdit"
              aria-label={`编辑 ${entry.title}`}
              disabled={busy}
              onClick={() => onEdit(entry)}
            />
            <SpacefoldButton
              variant="ghost"
              size="xs"
              icon="trash"
              aria-label={`删除 ${entry.title}`}
              disabled={busy}
              onClick={() => onDelete(entry)}
            />
          </div>
        </div>

        {/* Bound Devices, URLs, Android App Packages & Tags */}
        {matchedPeers.length > 0 ||
        unmatchedHosts.length > 0 ||
        entry.urls.length > 0 ||
        entry.appPackages.length > 0 ||
        entry.tags.length > 0 ? (
          <div className="flex flex-wrap gap-1.5">
            {matchedPeers.map((peer) => (
              <span
                key={peer.id}
                className="inline-flex items-center gap-1 rounded-md border border-[var(--sf-border)] bg-sf-recessed px-2 py-0.5 text-[10px] text-sf-text"
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    peer.online ? 'bg-sf-emerald' : 'bg-sf-muted/50'
                  }`}
                />
                <span>{resolveVaultPeerLabel(peer, peerConfigs)}</span>
              </span>
            ))}
            {unmatchedHosts.map((host) => (
              <span
                key={host}
                className="inline-flex items-center rounded-md border border-[var(--sf-border-subtle)] bg-sf-recessed px-2 py-0.5 font-mono text-[10px] text-sf-muted"
              >
                {host}
              </span>
            ))}
            {entry.urls.map((url) => (
              <span
                key={`url-${url}`}
                className="inline-flex max-w-[200px] items-center truncate rounded-md border border-[var(--sf-border-subtle)] bg-sf-recessed px-2 py-0.5 font-mono text-[10px] text-sf-text/85"
                title={url}
              >
                {url}
              </span>
            ))}
            {entry.appPackages.map((pkg) => (
              <span
                key={`pkg-${pkg}`}
                className="inline-flex max-w-[200px] items-center truncate rounded-md border border-[var(--sf-border-subtle)] bg-sf-recessed px-2 py-0.5 font-mono text-[10px] text-sf-muted"
                title={`Android 包名：${pkg}`}
              >
                {pkg}
              </span>
            ))}
            {entry.tags.map((tag) => (
              <span
                key={`tag-${tag}`}
                className="inline-flex items-center rounded-md border border-[var(--sf-border-subtle)] bg-sf-surface px-1.5 py-0.5 text-[10px] text-sf-muted"
              >
                #{tag}
              </span>
            ))}
          </div>
        ) : null}

        {/* Username, Password & Live TOTP Fields */}
        <div className="space-y-1.5 rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed p-2.5">
          {entry.username ? (
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0 flex items-center gap-2 text-xs">
                <span className="shrink-0 text-[11px] text-sf-muted">账号</span>
                <span className="truncate font-mono text-sf-text">{entry.username}</span>
              </div>
              <SpacefoldButton
                variant="ghost"
                size="xs"
                icon="holoCopy"
                aria-label={`复制 ${entry.title} 用户名`}
                onClick={() => void onCopyUsername(entry.username)}
              />
            </div>
          ) : null}

          {entry.password.length > 0 ? (
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0 flex items-center gap-2 text-xs">
                <span className="shrink-0 text-[11px] text-sf-muted">密码</span>
                <span
                  data-testid={`vault-password-value-${entry.id}`}
                  className="truncate font-mono text-sf-text"
                >
                  {isRevealed ? entry.password : '••••••••••••'}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <button
                  type="button"
                  aria-label={
                    isRevealed ? `隐藏 ${entry.title} 密码` : `显示 ${entry.title} 密码`
                  }
                  onClick={() => onToggleRevealPassword(entry.id)}
                  className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-sf-muted transition-colors hover:bg-sf-accent-soft hover:text-sf-text"
                >
                  <VaultEyeIcon visible={isRevealed} />
                </button>
                <SpacefoldButton
                  variant="secondary"
                  size="xs"
                  icon="holoCopy"
                  aria-label={`复制 ${entry.title} 密码`}
                  onClick={() => void onCopyPassword(entry)}
                >
                  复制
                </SpacefoldButton>
              </div>
            </div>
          ) : null}

          {totpSnap ? (
            <div
              className={`flex items-center justify-between gap-2 ${
                entry.password.length > 0 || entry.username
                  ? 'border-t border-[var(--sf-border-subtle)] pt-1.5'
                  : ''
              }`}
            >
              <div className="min-w-0 flex items-center gap-2 text-xs">
                <span className="shrink-0 text-[11px] text-sf-muted">2FA</span>
                <span
                  data-testid={`vault-totp-code-${entry.id}`}
                  className="font-mono text-[13px] font-semibold tracking-wider text-sf-text sf-tabular"
                >
                  {formatTotpCode(totpSnap.code)}
                </span>
                <StatusPill
                  tone={totpSnap.remainingSeconds <= 5 ? 'amber' : 'neutral'}
                  indicator="none"
                  size="sm"
                >
                  {totpSnap.remainingSeconds}s
                </StatusPill>
              </div>
              <SpacefoldButton
                variant="secondary"
                size="xs"
                icon="holoCopy"
                aria-label={`复制 ${entry.title} 2FA 验证码`}
                onClick={() => void onCopyTotp(entry, totpSnap.code)}
              >
                复制 2FA
              </SpacefoldButton>
            </div>
          ) : null}
        </div>

        {/* Custom Fields */}
        {entry.customFields.length > 0 ? (
          <div className="space-y-1 rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed px-2.5 py-2">
            {entry.customFields.map((field, idx) => {
              const fieldKey = `${entry.id}:${idx}`;
              const fieldRevealed = !field.hidden || revealedCustomFieldKeys.has(fieldKey);
              return (
                <div
                  key={fieldKey}
                  className="flex items-center justify-between gap-2 text-[11px]"
                >
                  <div className="min-w-0 flex items-center gap-2">
                    <span className="shrink-0 text-sf-muted">{field.label}</span>
                    <span
                      data-testid={`vault-custom-field-${entry.id}-${idx}`}
                      className="truncate font-mono text-sf-text"
                    >
                      {fieldRevealed ? field.value : '••••••••'}
                    </span>
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5">
                    {field.hidden ? (
                      <button
                        type="button"
                        aria-label={
                          fieldRevealed ? `隐藏 ${field.label}` : `显示 ${field.label}`
                        }
                        onClick={() => onToggleRevealCustomField(fieldKey)}
                        className="inline-flex h-6 w-6 items-center justify-center rounded-md text-sf-muted hover:bg-sf-accent-soft hover:text-sf-text"
                      >
                        <VaultEyeIcon visible={fieldRevealed} />
                      </button>
                    ) : null}
                    <SpacefoldButton
                      variant="ghost"
                      size="xs"
                      icon="holoCopy"
                      aria-label={`复制 ${field.label}`}
                      onClick={() =>
                        void onCopyCustomField(field.label, field.value, field.hidden)
                      }
                    />
                  </div>
                </div>
              );
            })}
          </div>
        ) : null}

        {entry.notes ? (
          <p className="line-clamp-2 text-[11px] leading-relaxed text-sf-muted">{entry.notes}</p>
        ) : null}
      </div>

      <div className="flex items-center justify-between border-t border-[var(--sf-border-subtle)] pt-2 text-[10px] text-sf-muted sf-tabular">
        <span>更新于 {formatVaultUpdatedTime(entry.updatedAt)}</span>
        <span className="font-mono">AES-256-GCM</span>
      </div>
    </article>
  );
}
