import { memo, useMemo, type ReactElement } from 'react';
import type {
  PeerCustomConfig,
  SpacefoldDeskApi,
  TailscalePeer,
} from '../../../shared/types';
import {
  CosmicIcon,
  EmptyErrorState,
  SpacefoldButton,
  StatusPill,
  type StatusTone,
} from '../../components/ui';
import { VaultEntryListPane } from './VaultEntryListPane';
import { VaultEntryModal } from './VaultEntryModal';
import { VaultLockedView, VaultUninitializedView } from './VaultGateViews';
import { VaultQuickTotpModal } from './VaultQuickTotpModal';
import {
  VaultBackupSettingsModal,
  VaultChangePasswordModal,
  VaultDeleteEntryModal,
  VaultForgotPasswordModal,
  VaultGitSyncModal,
  VaultImportConflictModal,
  VaultMobileHandoffModal,
  VaultRecoveryModal,
  getGitSyncStateBadge,
} from './VaultSettingsModals';
import { VaultTotpAuthenticatorView } from './VaultTotpAuthenticatorView';
import { useVaultController } from './useVaultController';

export interface VaultViewProps {
  readonly api: SpacefoldDeskApi;
  readonly isActive?: boolean;
  readonly peers: readonly TailscalePeer[];
  readonly peerConfigs: Readonly<Record<string, PeerCustomConfig>>;
  readonly onNotify: (message: string, tone: StatusTone) => void;
}

export const VaultView = memo(function VaultView({
  api,
  isActive = true,
  peers,
  peerConfigs,
  onNotify,
}: VaultViewProps): ReactElement {
  const ctrl = useVaultController({ api, isActive, onNotify });
  const {
    status,
    loading,
    loadError,
    entries,
    gitSync,
    countdownLabel,
    healthReport,
    busy,
    setGitSyncModalOpen,
  } = ctrl;

  const statusPillNode = useMemo(() => {
    if (!status) {
      return (
        <StatusPill tone="neutral" indicator="orb">
          读取中
        </StatusPill>
      );
    }
    if (!status.initialized) {
      return (
        <StatusPill tone="amber" indicator="dot">
          未初始化
        </StatusPill>
      );
    }
    if (!status.unlocked) {
      return (
        <StatusPill tone="neutral" indicator="dot">
          已锁定 · {status.entryCount} 条凭据
        </StatusPill>
      );
    }
    return (
      <StatusPill tone="emerald" indicator="pulse">
        已解锁 · {status.entryCount} 条{countdownLabel ? ` · ${countdownLabel} 后自动锁` : ''}
      </StatusPill>
    );
  }, [countdownLabel, status]);

  const gitSyncPillNode = useMemo(() => {
    const badge = getGitSyncStateBadge(gitSync.lastSyncState);
    const label = (() => {
      if (gitSync.lastSyncState === 'syncing') return 'Git 同步中';
      if (gitSync.lastSyncState === 'conflict') return 'Git 冲突';
      if (gitSync.lastSyncState === 'error') return 'Git 异常';
      if (gitSync.lastSyncState === 'offline') return 'Git 离线';
      if (gitSync.lastSyncState === 'synced') {
        return gitSync.lastPushCommit
          ? `Git 已同步 · ${gitSync.lastPushCommit.slice(0, 7)}`
          : 'Git 已同步';
      }
      if (gitSync.enabled && gitSync.remoteUrl) return 'Git 已启用';
      return 'Git 同步';
    })();

    return (
      <button
        type="button"
        data-testid="vault-git-sync-pill"
        title={
          gitSync.remoteUrl
            ? `私有 Git 仓库：${gitSync.remoteUrl}（点击打开同步设置）`
            : '配置私有 Git 仓库双向加密同步'
        }
        onClick={() => setGitSyncModalOpen(true)}
        className="inline-flex items-center rounded-full transition-opacity hover:opacity-90"
      >
        <StatusPill
          tone={gitSync.lastSyncState === 'idle' && !gitSync.enabled ? 'neutral' : badge.tone}
          indicator={gitSync.lastSyncState === 'idle' && !gitSync.enabled ? 'none' : badge.indicator}
          size="sm"
        >
          {label}
        </StatusPill>
      </button>
    );
  }, [gitSync, setGitSyncModalOpen]);

  // ── Loading / Fatal load error ──────────────────────────────────────────
  if (loading && !status) {
    return (
      <div className="flex h-full w-full flex-col bg-sf-surface">
        <div className="flex flex-1 items-center justify-center px-6">
          <EmptyErrorState
            kind="loading"
            variant="bare"
            title="正在读取密码库状态…"
            description="正在校验本地加密信封与 Touch ID 钥匙串可用性。"
          />
        </div>
      </div>
    );
  }

  if (loadError && !status) {
    return (
      <div className="flex h-full w-full flex-col bg-sf-surface">
        <div className="flex flex-1 items-center justify-center px-6">
          <EmptyErrorState
            kind="error"
            variant="bare"
            glyph="keyVault"
            title="无法读取密码库状态"
            description={loadError}
            actions={
              <SpacefoldButton variant="primary" size="sm" onClick={() => void ctrl.hydrateStatus()}>
                重试读取
              </SpacefoldButton>
            }
          />
        </div>
      </div>
    );
  }

  const currentStatus = status!;

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-sf-surface text-sf-text">
      {/* Unified Edge-to-Edge Top Workspace Header */}
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--sf-border-subtle)] bg-[var(--sf-im-backdrop)] px-5 py-3">
        <div className="flex min-w-0 items-center gap-3">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-[var(--sf-border)] bg-sf-elevated text-sf-text">
            <CosmicIcon glyph="keyVault" size={16} />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="truncate text-sm font-semibold tracking-tight text-sf-text">
                端到端加密密码库
              </h2>
              {statusPillNode}
            </div>
            <p className="mt-0.5 truncate text-[11px] text-sf-muted">
              PBKDF2-SHA256 (600,000) · AES-256-GCM · 桌面与移动端零明文同步
            </p>
          </div>
          {currentStatus.initialized && currentStatus.unlocked ? (
            <div
              role="tablist"
              aria-label="密码库视图切换"
              data-testid="vault-view-switcher"
              className="ml-2 inline-flex shrink-0 items-center rounded-xl border border-[var(--sf-border)] bg-sf-recessed p-0.5"
            >
              <button
                type="button"
                role="tab"
                aria-selected={ctrl.activeViewMode === 'credentials'}
                data-testid="vault-segment-credentials"
                onClick={() => ctrl.setActiveViewMode('credentials')}
                className={`inline-flex items-center gap-1.5 rounded-[10px] px-3 py-1 text-xs font-medium transition-colors ${
                  ctrl.activeViewMode === 'credentials'
                    ? 'bg-sf-elevated text-sf-text shadow-sm'
                    : 'text-sf-muted hover:text-sf-text'
                }`}
              >
                <span>凭证</span>
                <span className="font-mono text-[10.5px] sf-tabular opacity-75">
                  {entries.length}
                </span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={ctrl.activeViewMode === 'totp'}
                data-testid="vault-segment-totp"
                onClick={() => ctrl.setActiveViewMode('totp')}
                className={`inline-flex items-center gap-1.5 rounded-[10px] px-3 py-1 text-xs font-medium transition-colors ${
                  ctrl.activeViewMode === 'totp'
                    ? 'bg-sf-elevated text-sf-text shadow-sm'
                    : 'text-sf-muted hover:text-sf-text'
                }`}
              >
                {healthReport.totpCount > 0 ? (
                  <span className="h-1.5 w-1.5 rounded-full bg-sf-emerald" />
                ) : null}
                <span>动态码 2FA</span>
                <span className="font-mono text-[10.5px] sf-tabular opacity-75">
                  {healthReport.totpCount}
                </span>
              </button>
            </div>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {gitSyncPillNode}
          {!currentStatus.unlocked ? (
            <SpacefoldButton
              variant="secondary"
              size="sm"
              icon="fileUpload"
              disabled={busy}
              onClick={() => void ctrl.handleImportEncrypted(false)}
            >
              导入 .sfvault
            </SpacefoldButton>
          ) : (
            <>
              <SpacefoldButton
                variant="secondary"
                size="sm"
                icon="deviceMobile"
                data-testid="vault-header-handoff-btn"
                disabled={busy}
                onClick={() => {
                  ctrl.setConsumedHandoffSessionId(null);
                  ctrl.setHandoffModalOpen(true);
                }}
              >
                授权手机解锁
              </SpacefoldButton>
              <SpacefoldButton
                variant="secondary"
                size="sm"
                icon="quantumKey"
                data-testid="vault-header-recovery-btn"
                disabled={busy}
                onClick={() => ctrl.setRecoveryModalOpen(true)}
              >
                应急恢复与动态码
              </SpacefoldButton>
              <SpacefoldButton
                variant="primary"
                size="sm"
                icon="plus"
                disabled={busy}
                onClick={() => {
                  if (ctrl.activeViewMode === 'totp') {
                    ctrl.setQuickTotpModalOpen(true);
                  } else {
                    ctrl.setEntryModalTarget({ open: true, entry: null });
                  }
                }}
              >
                {ctrl.activeViewMode === 'totp' ? '绑定 2FA' : '新增凭据'}
              </SpacefoldButton>
              <SpacefoldButton
                variant="secondary"
                size="sm"
                icon="daemonShield"
                disabled={busy}
                onClick={() => void ctrl.handleLockVault()}
              >
                立即锁定
              </SpacefoldButton>
            </>
          )}
        </div>
      </header>

      {/* State 1: Uninitialized — Edge-to-Edge Dual-Pane Setup */}
      {!currentStatus.initialized ? (
        <VaultUninitializedView
          status={currentStatus}
          busy={busy}
          actionError={ctrl.actionError}
          onClearActionError={() => ctrl.setActionError(null)}
          onSetActionError={ctrl.setActionError}
          onCreateVault={ctrl.handleCreateVault}
          onSaveMasterPasswordToMacPasswords={ctrl.handleSaveMasterPasswordToMacPasswords}
          onImportEncrypted={() => ctrl.handleImportEncrypted(false)}
          onOpenGitSyncModal={() => ctrl.setGitSyncModalOpen(true)}
        />
      ) : null}

      {/* State 2: Locked — Edge-to-Edge Dual-Pane Unlock */}
      {currentStatus.initialized && !currentStatus.unlocked ? (
        <VaultLockedView
          status={currentStatus}
          busy={busy}
          actionError={ctrl.actionError}
          onClearActionError={() => ctrl.setActionError(null)}
          onSetActionError={ctrl.setActionError}
          onUnlockWithPassword={ctrl.handleUnlockWithPassword}
          onUnlockWithTouchId={ctrl.handleUnlockWithTouchId}
          onOpenForgotPassword={() => ctrl.setForgotPasswordOpen(true)}
        />
      ) : null}

      {/* State 3: Unlocked — Full-Bleed Dual-Pane Vault Workspace or Authy 2FA View */}
      {currentStatus.initialized && currentStatus.unlocked ? (
        ctrl.activeViewMode === 'totp' ? (
          <VaultTotpAuthenticatorView
            entries={entries}
            nowMs={ctrl.nowMs}
            busy={busy}
            onCopyTotp={ctrl.handleCopyTotp}
            onToggleFavorite={ctrl.handleToggleFavorite}
            onEditEntry={(entry) => ctrl.setEntryModalTarget({ open: true, entry })}
            onDeleteEntry={(entry) => ctrl.setDeleteTarget(entry)}
            onOpenQuickAdd={() => ctrl.setQuickTotpModalOpen(true)}
          />
        ) : (
          <VaultEntryListPane
            status={currentStatus}
            gitSync={gitSync}
            entries={entries}
            healthReport={healthReport}
            peers={peers}
            peerConfigs={peerConfigs}
            busy={busy}
            nowMs={ctrl.nowMs}
            actionError={ctrl.actionError}
            entriesError={ctrl.entriesError}
            onRetryFetchEntries={() => {
              ctrl.setActionError(null);
              void ctrl.fetchEntries();
            }}
            onOpenGitSyncModal={() => ctrl.setGitSyncModalOpen(true)}
            onOpenBackupSettingsModal={() => ctrl.setBackupSettingsOpen(true)}
            onOpenRecoveryModal={() => ctrl.setRecoveryModalOpen(true)}
            onOpenChangePasswordModal={() => ctrl.setChangePasswordOpen(true)}
            onToggleTouchId={ctrl.handleToggleTouchId}
            onExportEncrypted={ctrl.handleExportEncrypted}
            onImportEncrypted={() => ctrl.handleImportEncrypted(false)}
            onAddEntry={() => ctrl.setEntryModalTarget({ open: true, entry: null })}
            onEditEntry={(entry) => ctrl.setEntryModalTarget({ open: true, entry })}
            onDeleteEntry={(entry) => ctrl.setDeleteTarget(entry)}
            onToggleFavorite={ctrl.handleToggleFavorite}
            onCopyUsername={ctrl.handleCopyUsername}
            onCopyPassword={ctrl.handleCopyPassword}
            onCopyTotp={ctrl.handleCopyTotp}
            onCopyCustomField={ctrl.handleCopyCustomField}
          />
        )
      ) : null}

      {/* Modals */}
      {ctrl.quickTotpModalOpen ? (
        <VaultQuickTotpModal
          existingEntries={entries}
          busy={busy}
          onSubmit={ctrl.handleUpsertEntry}
          onClose={() => ctrl.setQuickTotpModalOpen(false)}
        />
      ) : null}

      {ctrl.entryModalTarget.open ? (
        <VaultEntryModal
          entry={ctrl.entryModalTarget.entry}
          peers={peers}
          peerConfigs={peerConfigs}
          busy={busy}
          onSubmit={ctrl.handleUpsertEntry}
          onClose={() => ctrl.setEntryModalTarget({ open: false })}
        />
      ) : null}

      {ctrl.deleteTarget ? (
        <VaultDeleteEntryModal
          entry={ctrl.deleteTarget}
          busy={busy}
          onConfirm={ctrl.handleConfirmDelete}
          onClose={() => ctrl.setDeleteTarget(null)}
        />
      ) : null}

      {ctrl.changePasswordOpen ? (
        <VaultChangePasswordModal
          busy={busy}
          hasRecoveryKey={currentStatus.hasRecoveryKey}
          vaultId={currentStatus.vaultId}
          keyEpoch={currentStatus.keyEpoch}
          onSubmit={ctrl.handleChangeMasterPassword}
          onCopySecret={ctrl.handleCopySensitiveString}
          onSaveToMacPasswords={ctrl.handleSaveMasterPasswordToMacPasswords}
          onClose={() => ctrl.setChangePasswordOpen(false)}
        />
      ) : null}

      {ctrl.backupSettingsOpen ? (
        <VaultBackupSettingsModal
          status={currentStatus}
          busy={busy}
          onPickBackupDir={ctrl.handlePickBackupDir}
          onUpdateBackupConfig={ctrl.handleUpdateBackupConfig}
          onRunBackupNow={ctrl.handleRunBackupNow}
          onExportEncrypted={ctrl.handleExportEncrypted}
          onImportEncrypted={() => ctrl.handleImportEncrypted(false)}
          onToggleTouchId={ctrl.handleToggleTouchId}
          onOpenChangePassword={() => ctrl.setChangePasswordOpen(true)}
          onOpenRecoveryModal={() => ctrl.setRecoveryModalOpen(true)}
          onClose={() => ctrl.setBackupSettingsOpen(false)}
        />
      ) : null}

      {ctrl.handoffModalOpen ? (
        <VaultMobileHandoffModal
          consumedSessionId={ctrl.consumedHandoffSessionId}
          onCreateHandoff={ctrl.handleCreateUnlockHandoff}
          onCancelHandoff={ctrl.handleCancelUnlockHandoff}
          onClose={() => {
            ctrl.setHandoffModalOpen(false);
            ctrl.setConsumedHandoffSessionId(null);
          }}
        />
      ) : null}

      {ctrl.recoveryModalOpen ? (
        <VaultRecoveryModal
          status={currentStatus}
          busy={busy}
          onGenerateRecoveryKey={ctrl.handleGenerateRecoveryKey}
          onRevokeRecoveryKey={ctrl.handleRevokeRecoveryKey}
          onBeginRecoveryTotpSetup={ctrl.handleBeginRecoveryTotpSetup}
          onConfirmRecoveryTotpSetup={ctrl.handleConfirmRecoveryTotpSetup}
          onDisableRecoveryTotp={ctrl.handleDisableRecoveryTotp}
          onCopySecret={ctrl.handleCopySensitiveString}
          onOpenOtpAuthInMacPasswords={ctrl.handleOpenOtpAuthInMacPasswords}
          onClose={() => ctrl.setRecoveryModalOpen(false)}
        />
      ) : null}

      {ctrl.forgotPasswordOpen ? (
        <VaultForgotPasswordModal
          status={currentStatus}
          busy={busy}
          onResetWithRecoveryKey={ctrl.handleResetWithRecoveryKey}
          onResetWithTouchId={ctrl.handleResetWithTouchId}
          onCopySecret={ctrl.handleCopySensitiveString}
          onSaveToMacPasswords={ctrl.handleSaveMasterPasswordToMacPasswords}
          onClose={() => ctrl.setForgotPasswordOpen(false)}
        />
      ) : null}

      {ctrl.gitSyncModalOpen ? (
        <VaultGitSyncModal
          gitSync={gitSync}
          vaultInitialized={currentStatus.initialized}
          busy={busy}
          onUpdateConfig={ctrl.handleUpdateGitSyncConfig}
          onTestRemote={ctrl.handleTestGitSyncRemote}
          onRunSyncNow={ctrl.handleRunGitSyncNow}
          onClose={() => ctrl.setGitSyncModalOpen(false)}
        />
      ) : null}

      {ctrl.importConflict ? (
        <VaultImportConflictModal
          remoteVaultId={ctrl.importConflict.remoteVaultId}
          remoteKeyEpoch={ctrl.importConflict.remoteKeyEpoch}
          busy={busy}
          onConfirmReplace={() => ctrl.handleImportEncrypted(true)}
          onClose={() => ctrl.setImportConflict(null)}
        />
      ) : null}
    </div>
  );
});
