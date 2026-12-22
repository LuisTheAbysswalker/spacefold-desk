import { useState, type FormEvent, type ReactElement } from 'react';
import {
  VAULT_DEFAULT_GIT_SYNC_BRANCH,
  VAULT_DEFAULT_GIT_SYNC_FILENAME,
  VAULT_MAX_BACKUP_SNAPSHOTS,
  VAULT_MAX_GIT_SYNC_POLL_MINUTES,
  VAULT_MIN_MASTER_PASSWORD_LENGTH,
  type VaultEntryPayload,
  type VaultGitSyncConfig,
  type VaultGitSyncConfigResult,
  type VaultGitSyncMode,
  type VaultGitSyncResult,
  type VaultGitSyncState,
  type VaultStatusSnapshot,
  type VaultTestGitRemoteInput,
  type VaultTestGitRemoteResult,
  type VaultUpdateBackupConfigInput,
  type VaultUpdateGitSyncConfigInput,
} from '../../../shared/types';
import {
  CosmicIcon,
  SpacefoldButton,
  SpacefoldModal,
  StatusPill,
  type StatusIndicator,
  type StatusTone,
} from '../../components/ui';
import { evaluatePasswordStrength, formatVaultUpdatedTime } from './vault-ui-utils';

export interface VaultChangePasswordModalProps {
  readonly busy: boolean;
  readonly onSubmit: (currentPassword: string, newPassword: string) => Promise<boolean>;
  readonly onClose: () => void;
}

export function VaultChangePasswordModal({
  busy,
  onSubmit,
  onClose,
}: VaultChangePasswordModalProps): ReactElement {
  const [currentPassword, setCurrentPassword] = useState<string>('');
  const [newPassword, setNewPassword] = useState<string>('');
  const [confirmPassword, setConfirmPassword] = useState<string>('');
  const [errorText, setErrorText] = useState<string | null>(null);

  const strength = evaluatePasswordStrength(newPassword);

  const handleSubmit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    if (currentPassword.length === 0) {
      setErrorText('请输入当前主密码');
      return;
    }
    if (newPassword.length < VAULT_MIN_MASTER_PASSWORD_LENGTH) {
      setErrorText(`新主密码至少需要 ${VAULT_MIN_MASTER_PASSWORD_LENGTH} 位字符`);
      return;
    }
    if (newPassword !== confirmPassword) {
      setErrorText('两次输入的新主密码不一致');
      return;
    }
    setErrorText(null);
    const ok = await onSubmit(currentPassword, newPassword);
    if (ok) {
      onClose();
    }
  };

  return (
    <SpacefoldModal
      title="修改密码库主密码"
      subtitle="将生成全新 32 字节随机盐并递增密钥纪元（keyEpoch + 1），原子重加密全部条目"
      onClose={onClose}
      busy={busy}
      maxWidthClass="max-w-md"
      footer={
        <>
          <SpacefoldButton variant="ghost" size="sm" disabled={busy} onClick={onClose}>
            取消
          </SpacefoldButton>
          <SpacefoldButton
            variant="primary"
            size="sm"
            loading={busy}
            type="submit"
            form="vault-change-password-form"
          >
            确认重加密
          </SpacefoldButton>
        </>
      }
    >
      <form
        id="vault-change-password-form"
        onSubmit={(e) => void handleSubmit(e)}
        className="space-y-3.5"
      >
        {errorText ? (
          <div
            role="alert"
            className="flex items-center gap-2 rounded-xl border border-sf-crimson/25 bg-[var(--sf-crimson-soft)] px-3 py-2 text-xs text-sf-crimson"
          >
            <CosmicIcon glyph="warning" size={14} className="shrink-0" />
            <span>{errorText}</span>
          </div>
        ) : null}

        <div className="space-y-1.5">
          <label htmlFor="vault-current-master-pw" className="block text-xs font-medium text-sf-text">
            当前主密码
          </label>
          <input
            id="vault-current-master-pw"
            type="password"
            value={currentPassword}
            onChange={(e) => setCurrentPassword(e.target.value)}
            disabled={busy}
            autoComplete="current-password"
            className="sf-input w-full rounded-xl px-3 py-2 text-xs"
          />
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <label htmlFor="vault-new-master-pw" className="text-xs font-medium text-sf-text">
              新主密码（至少 {VAULT_MIN_MASTER_PASSWORD_LENGTH} 位）
            </label>
            <StatusPill tone={strength.tone} indicator="none" size="sm">
              强度：{strength.label}
            </StatusPill>
          </div>
          <input
            id="vault-new-master-pw"
            type="password"
            value={newPassword}
            onChange={(e) => setNewPassword(e.target.value)}
            disabled={busy}
            autoComplete="new-password"
            className="sf-input w-full rounded-xl px-3 py-2 text-xs"
          />
        </div>

        <div className="space-y-1.5">
          <label htmlFor="vault-confirm-master-pw" className="block text-xs font-medium text-sf-text">
            确认新主密码
          </label>
          <input
            id="vault-confirm-master-pw"
            type="password"
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
            disabled={busy}
            autoComplete="new-password"
            className="sf-input w-full rounded-xl px-3 py-2 text-xs"
          />
        </div>

        <p className="text-[11px] leading-relaxed text-sf-muted">
          修改后，已开启 Touch ID 的本机封存密钥会自动更新；已配对手机端在下次同步后需使用新主密码解锁。
        </p>
      </form>
    </SpacefoldModal>
  );
}

export interface VaultDeleteEntryModalProps {
  readonly entry: VaultEntryPayload;
  readonly busy: boolean;
  readonly onConfirm: () => Promise<void>;
  readonly onClose: () => void;
}

export function VaultDeleteEntryModal({
  entry,
  busy,
  onConfirm,
  onClose,
}: VaultDeleteEntryModalProps): ReactElement {
  return (
    <SpacefoldModal
      title="删除加密凭据"
      subtitle="删除后将立即擦除密文并写入同步墓碑，跨端同步时其他设备也将同步移除"
      onClose={onClose}
      busy={busy}
      maxWidthClass="max-w-md"
      footer={
        <>
          <SpacefoldButton variant="ghost" size="sm" disabled={busy} onClick={onClose}>
            取消
          </SpacefoldButton>
          <SpacefoldButton
            variant="danger"
            size="sm"
            icon="trash"
            loading={busy}
            onClick={() => void onConfirm()}
          >
            确认彻底擦除
          </SpacefoldButton>
        </>
      }
    >
      <div className="space-y-2 text-xs text-sf-muted">
        <p>
          确定删除凭据 <span className="font-semibold text-sf-text">{entry.title}</span>
          {entry.username ? `（${entry.username}）` : ''} 吗？
        </p>
        <p className="text-[11px]">此操作不可撤销；墓碑记录不包含任何密文或密码数据。</p>
      </div>
    </SpacefoldModal>
  );
}

export interface VaultImportConflictModalProps {
  readonly remoteVaultId?: string;
  readonly remoteKeyEpoch?: number;
  readonly busy: boolean;
  readonly onConfirmReplace: () => Promise<void>;
  readonly onClose: () => void;
}

export function VaultImportConflictModal({
  remoteVaultId,
  remoteKeyEpoch,
  busy,
  onConfirmReplace,
  onClose,
}: VaultImportConflictModalProps): ReactElement {
  return (
    <SpacefoldModal
      title="检测到不同密码库标识（vaultId 不匹配）"
      subtitle="默认保护已有密码库不被意外覆盖"
      onClose={onClose}
      busy={busy}
      maxWidthClass="max-w-md"
      footer={
        <>
          <SpacefoldButton variant="ghost" size="sm" disabled={busy} onClick={onClose}>
            取消保留现有库
          </SpacefoldButton>
          <SpacefoldButton
            variant="danger"
            size="sm"
            loading={busy}
            onClick={() => void onConfirmReplace()}
          >
            重新选文件并强制覆盖
          </SpacefoldButton>
        </>
      }
    >
      <div className="space-y-2.5 text-xs text-sf-muted">
        <p>
          所选 <span className="font-mono text-sf-text">.sfvault</span> 备份来自另一个独立的密码库实例。
          如果继续覆盖，当前本地密码库信封将被替换为导入文件，并自动锁定与清除旧 Touch ID 封存密钥。
        </p>
        {remoteVaultId ? (
          <div className="rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed px-3 py-2 font-mono text-[11px] text-sf-muted">
            当前本地库：{remoteVaultId.slice(0, 12)}… · 纪元 v{remoteKeyEpoch ?? 1}
          </div>
        ) : null}
      </div>
    </SpacefoldModal>
  );
}

export interface VaultBackupSettingsModalProps {
  readonly status: VaultStatusSnapshot;
  readonly busy: boolean;
  readonly onPickBackupDir: () => Promise<string | null>;
  readonly onUpdateBackupConfig: (input: VaultUpdateBackupConfigInput) => Promise<boolean>;
  readonly onRunBackupNow: () => Promise<void>;
  readonly onExportEncrypted: () => Promise<void>;
  readonly onImportEncrypted: () => Promise<void>;
  readonly onToggleTouchId: () => Promise<void>;
  readonly onOpenChangePassword: () => void;
  readonly onClose: () => void;
}

export function VaultBackupSettingsModal({
  status,
  busy,
  onPickBackupDir,
  onUpdateBackupConfig,
  onRunBackupNow,
  onExportEncrypted,
  onImportEncrypted,
  onToggleTouchId,
  onOpenChangePassword,
  onClose,
}: VaultBackupSettingsModalProps): ReactElement {
  const backup = status.autoBackup;
  const [maxSnapshotsDraft, setMaxSnapshotsDraft] = useState<number>(backup.maxSnapshots);
  const [localError, setLocalError] = useState<string | null>(null);

  const handleChooseFolder = async (): Promise<void> => {
    setLocalError(null);
    const pickedPath = await onPickBackupDir();
    if (!pickedPath) return;
    await onUpdateBackupConfig({ dirPath: pickedPath, enabled: true });
  };

  const handleToggleEnabled = async (): Promise<void> => {
    setLocalError(null);
    const nextEnabled = !backup.enabled;
    if (nextEnabled && !backup.dirPath) {
      setLocalError('请先选择自动备份目录（例如 iCloud Drive 或私有 Git 仓库）');
      return;
    }
    await onUpdateBackupConfig({ enabled: nextEnabled });
  };

  const handleSaveMaxSnapshots = async (): Promise<void> => {
    const clamped = Math.max(1, Math.min(VAULT_MAX_BACKUP_SNAPSHOTS, Math.floor(maxSnapshotsDraft)));
    setMaxSnapshotsDraft(clamped);
    await onUpdateBackupConfig({ maxSnapshots: clamped });
  };

  return (
    <SpacefoldModal
      title="自动滚动密文备份与安全设置"
      subtitle="每次变更或同步后原子写入纯密文 spacefold-vault-latest.sfvault 与历史快照（0600）"
      onClose={onClose}
      busy={busy}
      maxWidthClass="max-w-lg"
      footer={
        <SpacefoldButton variant="secondary" size="sm" disabled={busy} onClick={onClose}>
          完成
        </SpacefoldButton>
      }
    >
      <div className="space-y-4">
        {localError || backup.lastBackupError ? (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-xl border border-sf-crimson/25 bg-[var(--sf-crimson-soft)] px-3 py-2.5 text-xs text-sf-crimson"
          >
            <CosmicIcon glyph="warning" size={14} className="mt-0.5 shrink-0" />
            <span>{localError ?? `最近备份失败：${backup.lastBackupError}`}</span>
          </div>
        ) : null}

        {/* Auto Rolling Ciphertext Backup Card */}
        <div className="space-y-3 rounded-xl border border-[var(--sf-border)] bg-sf-recessed p-3.5">
          <div className="flex items-center justify-between gap-2">
            <div>
              <p className="text-xs font-semibold text-sf-text">自动滚动密文备份</p>
              <p className="mt-0.5 text-[11px] text-sf-muted">
                绑定 iCloud Drive / 私有 Git 目录，仅写入加密信封，永不落盘任何明文
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={backup.enabled}
              aria-label="启用自动滚动密文备份"
              disabled={busy}
              onClick={() => void handleToggleEnabled()}
              className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors ${
                backup.enabled
                  ? 'border-[var(--sf-border-strong)] bg-sf-accent'
                  : 'border-[var(--sf-border)] bg-sf-surface'
              } disabled:opacity-50`}
            >
              <span
                className={`inline-block h-3.5 w-3.5 rounded-full transition-transform ${
                  backup.enabled
                    ? 'translate-x-4 bg-[var(--sf-canvas)]'
                    : 'translate-x-0.5 bg-sf-muted'
                }`}
              />
            </button>
          </div>

          <div className="space-y-1.5">
            <span className="block text-[11px] font-medium text-sf-muted">备份目标目录</span>
            <div className="flex items-center gap-2">
              <div
                data-testid="vault-backup-dir-display"
                className="min-w-0 flex-1 truncate rounded-lg border border-[var(--sf-border)] bg-sf-surface px-2.5 py-1.5 font-mono text-[11px] text-sf-text"
                title={backup.dirPath ?? undefined}
              >
                {backup.dirPath ?? '尚未选择目录'}
              </div>
              <SpacefoldButton
                variant="secondary"
                size="xs"
                disabled={busy}
                onClick={() => void handleChooseFolder()}
              >
                选择目录
              </SpacefoldButton>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
            <label className="flex items-center gap-2 text-[11px] text-sf-muted">
              <span>保留历史快照上限（1–50）</span>
              <input
                type="number"
                aria-label="保留历史快照上限"
                min={1}
                max={VAULT_MAX_BACKUP_SNAPSHOTS}
                value={maxSnapshotsDraft}
                disabled={busy}
                onChange={(e) => setMaxSnapshotsDraft(Number(e.target.value) || 1)}
                onBlur={() => {
                  if (maxSnapshotsDraft !== backup.maxSnapshots) {
                    void handleSaveMaxSnapshots();
                  }
                }}
                className="sf-input w-16 rounded-lg px-2 py-1 text-center font-mono text-[11px]"
              />
            </label>

            <SpacefoldButton
              variant="primary"
              size="xs"
              icon="orbitalSync"
              disabled={busy || !backup.dirPath}
              onClick={() => void onRunBackupNow()}
            >
              立即备份
            </SpacefoldButton>
          </div>

          <div className="flex items-center justify-between border-t border-[var(--sf-border-subtle)] pt-2 text-[11px] text-sf-muted">
            <span>最近自动备份时间</span>
            <span className="font-mono sf-tabular text-sf-text">
              {formatVaultUpdatedTime(backup.lastBackupAt)}
            </span>
          </div>
        </div>

        {/* Manual Export / Import & Master Key Controls */}
        <div className="space-y-2.5 rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed p-3.5">
          <p className="text-xs font-semibold text-sf-text">手动备份与密钥管理</p>
          <div className="flex flex-wrap items-center gap-2">
            <SpacefoldButton
              variant="secondary"
              size="xs"
              disabled={busy}
              onClick={() => void onExportEncrypted()}
            >
              导出 .sfvault
            </SpacefoldButton>
            <SpacefoldButton
              variant="secondary"
              size="xs"
              disabled={busy}
              onClick={() => void onImportEncrypted()}
            >
              导入 .sfvault
            </SpacefoldButton>
            <SpacefoldButton
              variant="secondary"
              size="xs"
              icon="quantumKey"
              disabled={busy}
              onClick={() => {
                onClose();
                onOpenChangePassword();
              }}
            >
              修改主密码
            </SpacefoldButton>
            {status.touchIdAvailable ? (
              <SpacefoldButton
                variant="ghost"
                size="xs"
                disabled={busy}
                onClick={() => void onToggleTouchId()}
              >
                Touch ID：{status.touchIdEnabled ? '已开启' : '未开启'}
              </SpacefoldButton>
            ) : null}
          </div>
        </div>
      </div>
    </SpacefoldModal>
  );
}

export function getGitSyncStateBadge(state: VaultGitSyncState): {
  readonly label: string;
  readonly tone: StatusTone;
  readonly indicator: StatusIndicator;
} {
  switch (state) {
    case 'synced':
      return { label: '已同步', tone: 'emerald', indicator: 'dot' };
    case 'syncing':
      return { label: '同步中', tone: 'neutral', indicator: 'orb' };
    case 'offline':
      return { label: '离线', tone: 'amber', indicator: 'dot' };
    case 'conflict':
      return { label: '冲突', tone: 'crimson', indicator: 'pulse' };
    case 'error':
      return { label: '错误', tone: 'crimson', indicator: 'dot' };
    case 'idle':
    default:
      return { label: '未同步', tone: 'neutral', indicator: 'dot' };
  }
}

export interface VaultGitSyncModalProps {
  readonly gitSync: VaultGitSyncConfig;
  readonly vaultInitialized: boolean;
  readonly busy: boolean;
  readonly onUpdateConfig: (input: VaultUpdateGitSyncConfigInput) => Promise<VaultGitSyncConfigResult>;
  readonly onTestRemote: (input: VaultTestGitRemoteInput) => Promise<VaultTestGitRemoteResult>;
  readonly onRunSyncNow: (mode: VaultGitSyncMode) => Promise<VaultGitSyncResult>;
  readonly onClose: () => void;
}

export function VaultGitSyncModal({
  gitSync,
  vaultInitialized,
  busy,
  onUpdateConfig,
  onTestRemote,
  onRunSyncNow,
  onClose,
}: VaultGitSyncModalProps): ReactElement {
  const [enabledDraft, setEnabledDraft] = useState<boolean>(gitSync.enabled);
  const [remoteUrlDraft, setRemoteUrlDraft] = useState<string>(gitSync.remoteUrl ?? '');
  const [branchDraft, setBranchDraft] = useState<string>(
    gitSync.branch || VAULT_DEFAULT_GIT_SYNC_BRANCH,
  );
  const [fileNameDraft, setFileNameDraft] = useState<string>(
    gitSync.fileName || VAULT_DEFAULT_GIT_SYNC_FILENAME,
  );
  const [autoSyncDraft, setAutoSyncDraft] = useState<boolean>(gitSync.autoSync);
  const [pollMinutesDraft, setPollMinutesDraft] = useState<string>(
    String(gitSync.pollIntervalMinutes),
  );
  const [localError, setLocalError] = useState<string | null>(null);
  const [localNotice, setLocalNotice] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<VaultTestGitRemoteResult | null>(null);
  const [testing, setTesting] = useState<boolean>(false);
  const [submitting, setSubmitting] = useState<boolean>(false);

  const effectiveBusy = busy || testing || submitting || gitSync.lastSyncState === 'syncing';
  const badge = getGitSyncStateBadge(gitSync.lastSyncState);

  const parsePollMinutes = (): number => {
    const parsed = Number.parseInt(pollMinutesDraft.trim(), 10);
    if (!Number.isFinite(parsed) || parsed < 0) {
      return 0;
    }
    return Math.min(VAULT_MAX_GIT_SYNC_POLL_MINUTES, parsed);
  };

  const buildConfigPayload = (): VaultUpdateGitSyncConfigInput => {
    const cleanUrl = remoteUrlDraft.trim();
    const cleanBranch = branchDraft.trim() || VAULT_DEFAULT_GIT_SYNC_BRANCH;
    const cleanFileName = fileNameDraft.trim() || VAULT_DEFAULT_GIT_SYNC_FILENAME;
    const pollMinutes = parsePollMinutes();
    return {
      enabled: enabledDraft,
      remoteUrl: cleanUrl.length > 0 ? cleanUrl : null,
      branch: cleanBranch,
      fileName: cleanFileName,
      autoSync: autoSyncDraft,
      pollIntervalMinutes: pollMinutes,
    };
  };

  const isDraftDirty = (): boolean => {
    const payload = buildConfigPayload();
    return (
      payload.enabled !== gitSync.enabled ||
      payload.remoteUrl !== gitSync.remoteUrl ||
      payload.branch !== gitSync.branch ||
      payload.fileName !== gitSync.fileName ||
      payload.autoSync !== gitSync.autoSync ||
      payload.pollIntervalMinutes !== gitSync.pollIntervalMinutes
    );
  };

  const handleTestConnection = async (): Promise<void> => {
    if (effectiveBusy) return;
    const cleanUrl = remoteUrlDraft.trim();
    if (cleanUrl.length === 0) {
      setLocalError('请先填写 Git 仓库地址后再测试连接');
      return;
    }
    setLocalError(null);
    setLocalNotice(null);
    setTestResult(null);
    setTesting(true);
    try {
      const res = await onTestRemote({
        remoteUrl: cleanUrl,
        branch: branchDraft.trim() || VAULT_DEFAULT_GIT_SYNC_BRANCH,
      });
      setTestResult(res);
    } finally {
      setTesting(false);
    }
  };

  const handleSaveConfig = async (event?: FormEvent): Promise<boolean> => {
    event?.preventDefault();
    if (effectiveBusy) return false;
    setLocalError(null);
    setLocalNotice(null);
    setSubmitting(true);
    try {
      const payload = buildConfigPayload();
      setPollMinutesDraft(String(payload.pollIntervalMinutes ?? 0));
      const res = await onUpdateConfig(payload);
      if (res.ok) {
        setEnabledDraft(res.gitSync.enabled);
        setRemoteUrlDraft(res.gitSync.remoteUrl ?? '');
        setBranchDraft(res.gitSync.branch);
        setFileNameDraft(res.gitSync.fileName);
        setAutoSyncDraft(res.gitSync.autoSync);
        setPollMinutesDraft(String(res.gitSync.pollIntervalMinutes));
        setLocalNotice('私有 Git 同步配置已保存');
        return true;
      }
      setLocalError(res.message);
      return false;
    } finally {
      setSubmitting(false);
    }
  };

  const handleSyncWithMode = async (mode: VaultGitSyncMode): Promise<void> => {
    if (effectiveBusy) return;
    setLocalError(null);
    setLocalNotice(null);
    setSubmitting(true);
    try {
      const cleanUrl = remoteUrlDraft.trim();
      if (cleanUrl.length === 0) {
        setLocalError('请先填写私有 Git 仓库地址');
        return;
      }
      if (mode === 'sync' && isDraftDirty()) {
        const saved = await onUpdateConfig(buildConfigPayload());
        if (!saved.ok) {
          setLocalError(saved.message);
          return;
        }
      }
      const res = await onRunSyncNow(mode);
      if (res.ok) {
        setLocalNotice(res.message);
        if (!vaultInitialized && res.status?.initialized) {
          onClose();
        }
      } else if (res.state !== 'conflict') {
        setLocalError(res.message);
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <SpacefoldModal
      title="私有 Git 仓库双向加密同步"
      subtitle="支持任意私有 Git 仓库（GitHub / GitLab / Gitea / 自建 SSH 或 HTTPS），全程仅同步纯密文 .sfvault"
      onClose={onClose}
      busy={effectiveBusy}
      maxWidthClass="max-w-xl"
      footer={
        <div className="flex w-full flex-wrap items-center justify-between gap-2">
          <SpacefoldButton
            variant="secondary"
            size="sm"
            loading={testing}
            disabled={effectiveBusy || remoteUrlDraft.trim().length === 0}
            onClick={() => void handleTestConnection()}
          >
            测试连接
          </SpacefoldButton>
          <div className="flex items-center gap-2">
            <SpacefoldButton
              variant="secondary"
              size="sm"
              disabled={effectiveBusy}
              type="submit"
              form="vault-git-sync-form"
            >
              保存配置
            </SpacefoldButton>
            <SpacefoldButton
              variant="primary"
              size="sm"
              icon="orbitalSync"
              loading={submitting || gitSync.lastSyncState === 'syncing'}
              disabled={effectiveBusy || remoteUrlDraft.trim().length === 0}
              onClick={() => void handleSyncWithMode('sync')}
            >
              立即双向同步
            </SpacefoldButton>
          </div>
        </div>
      }
    >
      <div className="space-y-4">
        {/* Live Sync Status Card */}
        <div
          data-testid="vault-git-sync-status-card"
          className="space-y-2 rounded-xl border border-[var(--sf-border)] bg-sf-recessed p-3.5"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-sf-text">当前同步状态</span>
            <StatusPill tone={badge.tone} indicator={badge.indicator} size="sm">
              {badge.label}
            </StatusPill>
          </div>
          <div className="grid grid-cols-2 gap-2 text-[11px]">
            <div className="flex items-center justify-between gap-2 rounded-lg border border-[var(--sf-border-subtle)] bg-sf-surface px-2.5 py-1.5">
              <span className="text-sf-muted">最近同步</span>
              <span className="font-mono sf-tabular text-sf-text">
                {formatVaultUpdatedTime(gitSync.lastSyncAt)}
              </span>
            </div>
            <div className="flex items-center justify-between gap-2 rounded-lg border border-[var(--sf-border-subtle)] bg-sf-surface px-2.5 py-1.5">
              <span className="text-sf-muted">最近提交</span>
              <span className="font-mono sf-tabular text-sf-text">
                {gitSync.lastPushCommit ? gitSync.lastPushCommit.slice(0, 7) : '—'}
              </span>
            </div>
          </div>
          {gitSync.lastSyncError && gitSync.lastSyncState !== 'conflict' ? (
            <p className="text-[11px] leading-relaxed text-sf-crimson">{gitSync.lastSyncError}</p>
          ) : null}
        </div>

        {/* Conflict Resolution Banner */}
        {gitSync.lastSyncState === 'conflict' ? (
          <div
            role="alert"
            data-testid="vault-git-sync-conflict-banner"
            className="space-y-3 rounded-xl border border-sf-crimson/35 bg-[var(--sf-crimson-soft)] p-3.5"
          >
            <div className="flex items-start gap-2 text-xs text-sf-crimson">
              <CosmicIcon glyph="warning" size={15} className="mt-0.5 shrink-0" />
              <div className="space-y-1">
                <p className="font-semibold">
                  {gitSync.conflictKind === 'vault_id_mismatch'
                    ? '检测到密码库冲突（vaultId 不匹配）'
                    : '检测到密钥纪元冲突（云端存在旧纪元未合并变更）'}
                </p>
                <p className="text-[11px] leading-relaxed opacity-90">
                  {gitSync.lastSyncError ??
                    '为避免意外覆盖数据，已停止自动同步。请明确选择以云端或本机为准。'}
                </p>
                {gitSync.conflictRemoteVaultId ? (
                  <p className="font-mono text-[10.5px] opacity-85">
                    云端库：{gitSync.conflictRemoteVaultId.slice(0, 12)}… · 纪元 v
                    {gitSync.conflictRemoteKeyEpoch ?? 1}
                  </p>
                ) : null}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <SpacefoldButton
                variant="danger"
                size="xs"
                disabled={effectiveBusy}
                onClick={() => void handleSyncWithMode('adopt_remote')}
              >
                采用云端库（覆盖本机）
              </SpacefoldButton>
              <SpacefoldButton
                variant="secondary"
                size="xs"
                disabled={effectiveBusy || !vaultInitialized}
                onClick={() => void handleSyncWithMode('replace_remote')}
              >
                推送本机库（覆盖云端）
              </SpacefoldButton>
            </div>
          </div>
        ) : null}

        {localError ? (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-xl border border-sf-crimson/25 bg-[var(--sf-crimson-soft)] px-3 py-2 text-xs text-sf-crimson"
          >
            <CosmicIcon glyph="warning" size={14} className="mt-0.5 shrink-0" />
            <span>{localError}</span>
          </div>
        ) : null}

        {testResult ? (
          <div
            role="status"
            className={`flex items-start gap-2 rounded-xl border px-3 py-2 text-xs ${
              testResult.ok
                ? 'border-sf-emerald/25 bg-[var(--sf-emerald-soft)] text-sf-emerald'
                : 'border-sf-crimson/25 bg-[var(--sf-crimson-soft)] text-sf-crimson'
            }`}
          >
            <CosmicIcon
              glyph={testResult.ok ? 'checkMark' : 'warning'}
              size={14}
              className="mt-0.5 shrink-0"
            />
            <span>{testResult.message}</span>
          </div>
        ) : null}

        {localNotice ? (
          <div
            role="status"
            className="flex items-start gap-2 rounded-xl border border-sf-emerald/25 bg-[var(--sf-emerald-soft)] px-3 py-2 text-xs text-sf-emerald"
          >
            <CosmicIcon glyph="checkMark" size={14} className="mt-0.5 shrink-0" />
            <span>{localNotice}</span>
          </div>
        ) : null}

        {/* Config Form */}
        <form
          id="vault-git-sync-form"
          onSubmit={(e) => void handleSaveConfig(e)}
          className="space-y-3.5"
        >
          <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--sf-border)] bg-sf-recessed px-3.5 py-2.5">
            <div>
              <p className="text-xs font-semibold text-sf-text">启用私有 Git 仓库双向同步</p>
              <p className="mt-0.5 text-[11px] text-sf-muted">
                多台电脑与移动端经 E2EE 密文 LWW 自动合并，提交日志不含任何凭据标题或明文
              </p>
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={enabledDraft}
              aria-label="启用私有 Git 仓库双向同步"
              disabled={effectiveBusy}
              onClick={() => {
                setEnabledDraft((prev) => !prev);
                setLocalError(null);
              }}
              className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors ${
                enabledDraft
                  ? 'border-[var(--sf-border-strong)] bg-sf-accent'
                  : 'border-[var(--sf-border)] bg-sf-surface'
              } disabled:opacity-50`}
            >
              <span
                className={`inline-block h-3.5 w-3.5 rounded-full transition-transform ${
                  enabledDraft
                    ? 'translate-x-4 bg-[var(--sf-canvas)]'
                    : 'translate-x-0.5 bg-sf-muted'
                }`}
              />
            </button>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="vault-git-remote-url" className="block text-xs font-medium text-sf-text">
              Git 仓库地址
            </label>
            <input
              id="vault-git-remote-url"
              type="text"
              value={remoteUrlDraft}
              onChange={(e) => {
                setRemoteUrlDraft(e.target.value);
                setLocalError(null);
                setTestResult(null);
              }}
              placeholder="git@github.com:your-name/my-private-vault.git"
              disabled={effectiveBusy}
              spellCheck={false}
              className="sf-input w-full rounded-xl px-3 py-2 font-mono text-xs"
            />
            <p className="text-[11px] leading-relaxed text-sf-muted">
              强烈建议使用 SSH 密钥 + <strong className="text-sf-text">Private 私有仓库</strong>
              ，并为主密码设置 ≥14 位高强度随机口令；支持 SCP SSH / ssh:// / HTTPS（禁止在 URL
              中内嵌账号或令牌）。
            </p>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <label htmlFor="vault-git-branch" className="block text-xs font-medium text-sf-text">
                分支
              </label>
              <input
                id="vault-git-branch"
                type="text"
                value={branchDraft}
                onChange={(e) => {
                  setBranchDraft(e.target.value);
                  setLocalError(null);
                }}
                placeholder={VAULT_DEFAULT_GIT_SYNC_BRANCH}
                disabled={effectiveBusy}
                spellCheck={false}
                className="sf-input w-full rounded-xl px-3 py-2 font-mono text-xs"
              />
            </div>

            <div className="space-y-1.5">
              <label htmlFor="vault-git-filename" className="block text-xs font-medium text-sf-text">
                密文文件名
              </label>
              <input
                id="vault-git-filename"
                type="text"
                value={fileNameDraft}
                onChange={(e) => {
                  setFileNameDraft(e.target.value);
                  setLocalError(null);
                }}
                placeholder={VAULT_DEFAULT_GIT_SYNC_FILENAME}
                disabled={effectiveBusy}
                spellCheck={false}
                className="sf-input w-full rounded-xl px-3 py-2 font-mono text-xs"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed px-3.5 py-2.5">
            <div className="flex items-center gap-2.5">
              <button
                type="button"
                role="switch"
                aria-checked={autoSyncDraft}
                aria-label="本地/手机改动自动同步（5 秒防抖）"
                disabled={effectiveBusy}
                onClick={() => setAutoSyncDraft((prev) => !prev)}
                className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full border transition-colors ${
                  autoSyncDraft
                    ? 'border-[var(--sf-border-strong)] bg-sf-accent'
                    : 'border-[var(--sf-border)] bg-sf-surface'
                } disabled:opacity-50`}
              >
                <span
                  className={`inline-block h-3.5 w-3.5 rounded-full transition-transform ${
                    autoSyncDraft
                      ? 'translate-x-4 bg-[var(--sf-canvas)]'
                      : 'translate-x-0.5 bg-sf-muted'
                  }`}
                />
              </button>
              <span className="text-xs text-sf-text">本地/手机改动自动同步（5 秒防抖）</span>
            </div>

            <label
              htmlFor="vault-git-poll-minutes"
              className="flex items-center gap-2 text-[11px] text-sf-muted"
            >
              <span>定时拉取间隔（分钟，0 关闭）</span>
              <input
                id="vault-git-poll-minutes"
                type="number"
                min={0}
                max={VAULT_MAX_GIT_SYNC_POLL_MINUTES}
                value={pollMinutesDraft}
                disabled={effectiveBusy}
                onChange={(e) => setPollMinutesDraft(e.target.value)}
                className="sf-input w-16 rounded-lg px-2 py-1 text-center font-mono text-[11px]"
              />
            </label>
          </div>
        </form>
      </div>
    </SpacefoldModal>
  );
}
