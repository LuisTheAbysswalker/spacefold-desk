import { useCallback, useDeferredValue, useMemo, useState, type ReactElement } from 'react';
import {
  getVaultHealthIssueIds,
  type PeerCustomConfig,
  type TailscalePeer,
  type VaultEntryPayload,
  type VaultGitSyncConfig,
  type VaultHealthReport,
  type VaultStatusSnapshot,
} from '../../../shared/types';
import {
  CosmicIcon,
  EmptyErrorState,
  SpacefoldButton,
  StatusPill,
  type StatusTone,
} from '../../components/ui';
import { VaultEntryDetailPane } from './VaultEntryDetailPane';
import { getGitSyncStateBadge } from './VaultSettingsModals';
import { VaultStarIcon } from './vault-primitives';
import {
  VAULT_CATEGORY_FILTER_OPTIONS,
  doesEntryMatchPeer,
  filterVaultEntries,
  resolveVaultPeerLabel,
  type VaultCategoryFilter,
} from './vault-ui-utils';

export interface VaultEntryListPaneProps {
  readonly status: VaultStatusSnapshot;
  readonly gitSync: VaultGitSyncConfig;
  readonly entries: readonly VaultEntryPayload[];
  readonly healthReport: VaultHealthReport;
  readonly peers: readonly TailscalePeer[];
  readonly peerConfigs: Readonly<Record<string, PeerCustomConfig>>;
  readonly busy: boolean;
  readonly nowMs: number;
  readonly actionError: string | null;
  readonly entriesError: string | null;
  readonly onRetryFetchEntries: () => void;
  readonly onOpenGitSyncModal: () => void;
  readonly onOpenBackupSettingsModal: () => void;
  readonly onOpenRecoveryModal: () => void;
  readonly onOpenChangePasswordModal: () => void;
  readonly onToggleTouchId: () => Promise<void>;
  readonly onExportEncrypted: () => Promise<void>;
  readonly onImportEncrypted: () => Promise<void>;
  readonly onAddEntry: () => void;
  readonly onEditEntry: (entry: VaultEntryPayload) => void;
  readonly onDeleteEntry: (entry: VaultEntryPayload) => void;
  readonly onToggleFavorite: (entry: VaultEntryPayload) => Promise<void>;
  readonly onCopyUsername: (username: string) => Promise<void>;
  readonly onCopyPassword: (entry: VaultEntryPayload) => Promise<void>;
  readonly onCopyTotp: (entry: VaultEntryPayload, code: string) => Promise<void>;
  readonly onCopyCustomField: (label: string, value: string, hidden: boolean) => Promise<void>;
}

/**
 * Unlocked dual-pane credentials workspace: left filter & security rail plus right search/health
 * toolbar, alert banners, and responsive credential card grid.
 */
export function VaultEntryListPane({
  status,
  gitSync,
  entries,
  healthReport,
  peers,
  peerConfigs,
  busy,
  nowMs,
  actionError,
  entriesError,
  onRetryFetchEntries,
  onOpenGitSyncModal,
  onOpenBackupSettingsModal,
  onOpenRecoveryModal,
  onOpenChangePasswordModal,
  onToggleTouchId,
  onExportEncrypted,
  onImportEncrypted,
  onAddEntry,
  onEditEntry,
  onDeleteEntry,
  onToggleFavorite,
  onCopyUsername,
  onCopyPassword,
  onCopyTotp,
  onCopyCustomField,
}: VaultEntryListPaneProps): ReactElement {
  const [categoryFilter, setCategoryFilter] = useState<VaultCategoryFilter>('all');
  const [favoritesOnly, setFavoritesOnly] = useState<boolean>(false);
  const [healthIssuesOnly, setHealthIssuesOnly] = useState<boolean>(false);
  const [peerFilterId, setPeerFilterId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const [revealedIds, setRevealedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [revealedCustomFieldKeys, setRevealedCustomFieldKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  const toggleRevealPassword = useCallback((entryId: string): void => {
    setRevealedIds((prev) => {
      const next = new Set(prev);
      if (next.has(entryId)) {
        next.delete(entryId);
      } else {
        next.add(entryId);
      }
      return next;
    });
  }, []);

  const toggleRevealCustomField = useCallback((fieldKey: string): void => {
    setRevealedCustomFieldKeys((prev) => {
      const next = new Set(prev);
      if (next.has(fieldKey)) {
        next.delete(fieldKey);
      } else {
        next.add(fieldKey);
      }
      return next;
    });
  }, []);

  const categoryCounts = useMemo(() => {
    const counts: Record<VaultCategoryFilter, number> = {
      all: entries.length,
      system_login: 0,
      sudo: 0,
      ssh: 0,
      web_app: 0,
      api_secret: 0,
      general: 0,
    };
    for (const item of entries) {
      counts[item.category] += 1;
    }
    return counts;
  }, [entries]);

  const favoriteCount = useMemo(
    () => entries.reduce((sum, entry) => sum + (entry.favorite ? 1 : 0), 0),
    [entries],
  );

  const healthIssueIds = useMemo(() => getVaultHealthIssueIds(healthReport), [healthReport]);
  const weakIdSet = useMemo(() => new Set(healthReport.weakIds), [healthReport.weakIds]);
  const reusedIdSet = useMemo(() => new Set(healthReport.reusedIds), [healthReport.reusedIds]);
  const healthTone: StatusTone =
    healthReport.score >= 90 ? 'emerald' : healthReport.score >= 60 ? 'amber' : 'crimson';

  const peerCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const peer of peers) {
      let count = 0;
      for (const entry of entries) {
        if (doesEntryMatchPeer(entry, peer, peerConfigs)) {
          count += 1;
        }
      }
      map.set(peer.id, count);
    }
    return map;
  }, [entries, peerConfigs, peers]);

  const filteredEntries = useMemo(
    () =>
      filterVaultEntries(entries, {
        category: categoryFilter,
        peerFilterId,
        favoritesOnly,
        issueIdsFilter: healthIssuesOnly ? healthIssueIds : null,
        query: deferredSearchQuery,
        peers,
        peerConfigs,
      }),
    [
      categoryFilter,
      deferredSearchQuery,
      entries,
      favoritesOnly,
      healthIssueIds,
      healthIssuesOnly,
      peerConfigs,
      peerFilterId,
      peers,
    ],
  );

  return (
    <div className="flex flex-1 min-h-0 overflow-hidden">
      {/* Left Filter & Vault Security Rail */}
      <aside className="flex w-[248px] shrink-0 flex-col justify-between overflow-y-auto border-r border-[var(--sf-border-subtle)] bg-[var(--sf-im-backdrop)] p-3.5">
        <div className="space-y-5">
          {/* Quick Filters: Favorites & Health Check */}
          <div className="space-y-1">
            <p className="px-2 text-[10px] font-semibold uppercase tracking-[0.12em] text-sf-muted">
              快捷筛选
            </p>
            <button
              type="button"
              aria-pressed={favoritesOnly}
              onClick={() => setFavoritesOnly((prev) => !prev)}
              className={`flex w-full items-center justify-between rounded-xl border px-2.5 py-2 text-xs font-medium transition-colors ${
                favoritesOnly
                  ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text'
                  : 'border-transparent text-sf-muted hover:bg-sf-recessed hover:text-sf-text'
              }`}
            >
              <span className="flex items-center gap-1.5">
                <VaultStarIcon filled={favoritesOnly} />
                <span>收藏</span>
              </span>
              <span className="font-mono text-[11px] sf-tabular opacity-75">{favoriteCount}</span>
            </button>
            <button
              type="button"
              data-testid="vault-health-rail-btn"
              aria-pressed={healthIssuesOnly}
              onClick={() => setHealthIssuesOnly((prev) => !prev)}
              className={`flex w-full items-center justify-between rounded-xl border px-2.5 py-2 text-xs font-medium transition-colors ${
                healthIssuesOnly
                  ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text'
                  : 'border-transparent text-sf-muted hover:bg-sf-recessed hover:text-sf-text'
              }`}
            >
              <span className="truncate">健康体检</span>
              <StatusPill tone={healthTone} indicator="none" size="sm">
                {healthReport.score} 分
              </StatusPill>
            </button>
          </div>

          {/* Categories */}
          <div className="space-y-1">
            <p className="px-2 text-[10px] font-semibold uppercase tracking-[0.12em] text-sf-muted">
              凭据分类
            </p>
            {VAULT_CATEGORY_FILTER_OPTIONS.map((opt) => {
              const active = categoryFilter === opt.id;
              const count = categoryCounts[opt.id];
              return (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setCategoryFilter(opt.id)}
                  aria-pressed={active}
                  className={`flex w-full items-center justify-between rounded-xl border px-2.5 py-2 text-xs font-medium transition-colors ${
                    active
                      ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text'
                      : 'border-transparent text-sf-muted hover:bg-sf-recessed hover:text-sf-text'
                  }`}
                >
                  <span className="truncate">{opt.label}</span>
                  <span className="font-mono text-[11px] sf-tabular opacity-75">{count}</span>
                </button>
              );
            })}
          </div>

          {/* Tailnet Peer Filter */}
          <div className="space-y-1">
            <div className="flex items-center justify-between px-2">
              <p className="text-[10px] font-semibold uppercase tracking-[0.12em] text-sf-muted">
                按 Tailnet 设备筛选
              </p>
              {peerFilterId !== null ? (
                <button
                  type="button"
                  onClick={() => setPeerFilterId(null)}
                  className="text-[10px] text-sf-muted hover:text-sf-text"
                >
                  重置
                </button>
              ) : null}
            </div>
            <button
              type="button"
              onClick={() => setPeerFilterId(null)}
              aria-pressed={peerFilterId === null}
              className={`flex w-full items-center justify-between rounded-xl border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                peerFilterId === null
                  ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text'
                  : 'border-transparent text-sf-muted hover:bg-sf-recessed hover:text-sf-text'
              }`}
            >
              <span>全部设备</span>
              <span className="font-mono text-[11px] sf-tabular opacity-75">{entries.length}</span>
            </button>
            {peers.map((peer) => {
              const active = peerFilterId === peer.id;
              const count = peerCounts.get(peer.id) ?? 0;
              const label = resolveVaultPeerLabel(peer, peerConfigs);
              return (
                <button
                  key={peer.id}
                  type="button"
                  onClick={() => setPeerFilterId(active ? null : peer.id)}
                  aria-pressed={active}
                  className={`flex w-full items-center justify-between gap-2 rounded-xl border px-2.5 py-1.5 text-xs transition-colors ${
                    active
                      ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text font-medium'
                      : 'border-transparent text-sf-muted hover:bg-sf-recessed hover:text-sf-text'
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span
                      className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                        peer.online ? 'bg-sf-emerald' : 'bg-sf-muted/50'
                      }`}
                    />
                    <span className="truncate">{label}</span>
                  </span>
                  <span className="font-mono text-[11px] sf-tabular opacity-75">{count}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Bottom Security & Backup Controls */}
        <div className="mt-5 space-y-2 border-t border-[var(--sf-border-subtle)] pt-3.5">
          <div className="flex items-center justify-between px-1 text-[11px]">
            <span className="text-sf-muted">纪元 / 修订</span>
            <span className="font-mono sf-tabular text-sf-text">
              v{status.keyEpoch} · rev {status.revision}
            </span>
          </div>

          <button
            type="button"
            data-testid="vault-open-git-sync-btn"
            disabled={busy}
            onClick={onOpenGitSyncModal}
            className="flex w-full items-center justify-between rounded-xl border border-[var(--sf-border)] bg-sf-recessed px-2.5 py-2 text-xs transition-colors hover:border-[var(--sf-border-strong)]"
          >
            <span className="text-sf-text">私有 Git 同步</span>
            <StatusPill
              tone={getGitSyncStateBadge(gitSync.lastSyncState).tone}
              indicator={getGitSyncStateBadge(gitSync.lastSyncState).indicator}
              size="sm"
            >
              {gitSync.lastSyncState === 'idle'
                ? gitSync.enabled
                  ? '已开'
                  : '未开'
                : getGitSyncStateBadge(gitSync.lastSyncState).label}
            </StatusPill>
          </button>

          <button
            type="button"
            data-testid="vault-open-backup-settings-btn"
            disabled={busy}
            onClick={onOpenBackupSettingsModal}
            className="flex w-full items-center justify-between rounded-xl border border-[var(--sf-border)] bg-sf-recessed px-2.5 py-2 text-xs transition-colors hover:border-[var(--sf-border-strong)]"
          >
            <span className="text-sf-text">自动密文备份</span>
            <StatusPill
              tone={
                status.autoBackup.lastBackupError
                  ? 'crimson'
                  : status.autoBackup.enabled
                    ? 'emerald'
                    : 'neutral'
              }
              indicator="dot"
              size="sm"
            >
              {status.autoBackup.lastBackupError
                ? '异常'
                : status.autoBackup.enabled
                  ? '已开'
                  : '未开'}
            </StatusPill>
          </button>

          <button
            type="button"
            data-testid="vault-open-recovery-rail-btn"
            disabled={busy}
            onClick={onOpenRecoveryModal}
            className="flex w-full items-center justify-between rounded-xl border border-[var(--sf-border)] bg-sf-recessed px-2.5 py-2 text-xs transition-colors hover:border-[var(--sf-border-strong)]"
          >
            <span className="text-sf-text">应急恢复与动态码</span>
            <StatusPill
              tone={status.hasRecoveryKey || status.recoveryTotpBound ? 'emerald' : 'neutral'}
              indicator="dot"
              size="sm"
            >
              {status.hasRecoveryKey && status.recoveryTotpBound
                ? '双保护'
                : status.hasRecoveryKey
                  ? '恢复码'
                  : status.recoveryTotpBound
                    ? '动态码'
                    : '未配'}
            </StatusPill>
          </button>

          {status.touchIdAvailable ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void onToggleTouchId()}
              className="flex w-full items-center justify-between rounded-xl border border-[var(--sf-border)] bg-sf-recessed px-2.5 py-2 text-xs transition-colors hover:border-[var(--sf-border-strong)]"
            >
              <span className="text-sf-text">Touch ID 解锁</span>
              <StatusPill
                tone={status.touchIdEnabled ? 'emerald' : 'neutral'}
                indicator="dot"
                size="sm"
              >
                {status.touchIdEnabled ? '已开' : '关闭'}
              </StatusPill>
            </button>
          ) : null}

          <div className="grid grid-cols-2 gap-1.5">
            <SpacefoldButton
              variant="secondary"
              size="xs"
              disabled={busy}
              onClick={() => void onExportEncrypted()}
            >
              导出备份
            </SpacefoldButton>
            <SpacefoldButton
              variant="secondary"
              size="xs"
              disabled={busy}
              onClick={() => void onImportEncrypted()}
            >
              导入备份
            </SpacefoldButton>
          </div>

          <SpacefoldButton
            variant="ghost"
            size="xs"
            icon="quantumKey"
            disabled={busy}
            className="w-full"
            onClick={onOpenChangePasswordModal}
          >
            修改主密码
          </SpacefoldButton>
        </div>
      </aside>

      {/* Right Main Credential List Pane */}
      <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-sf-surface">
        {/* Search & Health Summary Sub-toolbar */}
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
              placeholder="搜索标题、用户名、网站域名、标签、Tailnet 主机或备注…"
              aria-label="搜索密码库凭据"
              className="sf-input w-full rounded-xl py-2 pl-9 pr-3 text-xs"
            />
          </div>
          <button
            type="button"
            data-testid="vault-health-summary-pill"
            aria-pressed={healthIssuesOnly}
            title={
              healthIssueIds.size > 0
                ? `弱密码 ${healthReport.weakIds.length} 条 · 重复密码 ${healthReport.reusedIds.length} 条（${healthReport.reusedGroupCount} 组），点击一键筛选`
                : '全部密码强度良好且无重复复用'
            }
            onClick={() => setHealthIssuesOnly((prev) => !prev)}
            className={`inline-flex shrink-0 items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-[11px] font-medium transition-colors ${
              healthIssuesOnly
                ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text'
                : 'border-[var(--sf-border)] bg-sf-recessed text-sf-muted hover:border-[var(--sf-border-strong)] hover:text-sf-text'
            }`}
          >
            <StatusPill tone={healthTone} indicator="dot" size="sm">
              健康 {healthReport.score} 分
            </StatusPill>
            <span className="sf-tabular">
              {healthIssueIds.size > 0
                ? `弱 ${healthReport.weakIds.length} · 重复 ${healthReport.reusedIds.length}`
                : `2FA ${healthReport.totpCount}`}
            </span>
          </button>
          <span className="shrink-0 font-mono text-[11px] sf-tabular text-sf-muted">
            {filteredEntries.length} / {entries.length}
          </span>
        </div>

        {gitSync.lastSyncState === 'conflict' ? (
          <div
            role="alert"
            className="mx-5 mt-3 flex items-center justify-between gap-2 rounded-xl border border-sf-crimson/30 bg-[var(--sf-crimson-soft)] px-3.5 py-2 text-xs text-sf-crimson"
          >
            <div className="flex min-w-0 items-center gap-2">
              <CosmicIcon glyph="warning" size={14} className="shrink-0" />
              <span className="truncate">
                私有 Git 同步冲突：{gitSync.lastSyncError ?? '请手动选择云端或本机版本'}
              </span>
            </div>
            <SpacefoldButton variant="ghost" size="xs" onClick={onOpenGitSyncModal}>
              解决冲突
            </SpacefoldButton>
          </div>
        ) : null}

        {status.autoBackup.lastBackupError ? (
          <div
            role="alert"
            className="mx-5 mt-3 flex items-center justify-between gap-2 rounded-xl border border-sf-amber/30 bg-[var(--sf-amber-soft)] px-3.5 py-2 text-xs text-sf-amber"
          >
            <div className="flex min-w-0 items-center gap-2">
              <CosmicIcon glyph="warning" size={14} className="shrink-0" />
              <span className="truncate">
                自动密文备份失败：{status.autoBackup.lastBackupError}
              </span>
            </div>
            <SpacefoldButton variant="ghost" size="xs" onClick={onOpenBackupSettingsModal}>
              检查备份设置
            </SpacefoldButton>
          </div>
        ) : null}

        {actionError || entriesError ? (
          <div
            role="alert"
            className="mx-5 mt-3 flex items-center justify-between gap-2 rounded-xl border border-sf-crimson/25 bg-[var(--sf-crimson-soft)] px-3.5 py-2.5 text-xs text-sf-crimson"
          >
            <div className="flex min-w-0 items-center gap-2">
              <CosmicIcon glyph="warning" size={14} className="shrink-0" />
              <span className="truncate">{actionError ?? entriesError}</span>
            </div>
            <SpacefoldButton variant="ghost" size="xs" onClick={onRetryFetchEntries}>
              重试
            </SpacefoldButton>
          </div>
        ) : null}

        <div className="flex-1 overflow-y-auto px-5 py-4">
          {entries.length === 0 ? (
            <div className="flex h-full items-center justify-center">
              <EmptyErrorState
                kind="empty"
                variant="bare"
                glyph="keyVault"
                title="密码库尚无凭据条目"
                description="添加系统锁屏、sudo 或 SSH 密码并绑定 Tailnet 设备，手机端远控时即可一键安全输密。"
                actions={
                  <SpacefoldButton
                    variant="primary"
                    size="sm"
                    icon="plus"
                    onClick={onAddEntry}
                  >
                    新增第一条凭据
                  </SpacefoldButton>
                }
              />
            </div>
          ) : filteredEntries.length === 0 ? (
            <div className="flex h-full items-center justify-center">
              <EmptyErrorState
                kind="empty"
                variant="bare"
                glyph="search"
                title="没有匹配的凭据"
                description="请尝试清除搜索关键词或切换分类与设备筛选。"
                actions={
                  <SpacefoldButton
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      setSearchQuery('');
                      setCategoryFilter('all');
                      setFavoritesOnly(false);
                      setHealthIssuesOnly(false);
                      setPeerFilterId(null);
                    }}
                  >
                    清除全部筛选
                  </SpacefoldButton>
                }
              />
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
              {filteredEntries.map((entry) => (
                <VaultEntryDetailPane
                  key={entry.id}
                  entry={entry}
                  peers={peers}
                  peerConfigs={peerConfigs}
                  busy={busy}
                  nowMs={nowMs}
                  isRevealed={revealedIds.has(entry.id)}
                  isWeak={weakIdSet.has(entry.id)}
                  isReused={reusedIdSet.has(entry.id)}
                  revealedCustomFieldKeys={revealedCustomFieldKeys}
                  onToggleFavorite={onToggleFavorite}
                  onEdit={onEditEntry}
                  onDelete={onDeleteEntry}
                  onToggleRevealPassword={toggleRevealPassword}
                  onToggleRevealCustomField={toggleRevealCustomField}
                  onCopyUsername={onCopyUsername}
                  onCopyPassword={onCopyPassword}
                  onCopyTotp={onCopyTotp}
                  onCopyCustomField={onCopyCustomField}
                />
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
