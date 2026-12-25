import { useState, type FormEvent, type ReactElement } from 'react';
import {
  VAULT_MAX_BACKUP_SNAPSHOTS,
  VAULT_MIN_MASTER_PASSWORD_LENGTH,
  type VaultEntryPayload,
  type VaultStatusSnapshot,
  type VaultUpdateBackupConfigInput,
} from '../../../../shared/types';
import {
  CosmicIcon,
  SpacefoldButton,
  SpacefoldModal,
  StatusPill,
} from '../../../components/ui';
import { VaultEmergencyKitCard, type EmergencyKitData } from '../vault-primitives';
import {
  evaluatePasswordStrength,
  formatVaultUpdatedTime,
  generatePassphrase,
  generateStrongPassword,
} from '../vault-ui-utils';

export interface VaultChangePasswordModalProps {
  readonly busy: boolean;
  readonly hasRecoveryKey: boolean;
  readonly vaultId: string | null;
  readonly keyEpoch: number;
  readonly onSubmit: (
    currentPassword: string,
    newPassword: string,
    generateNewRecoveryKey: boolean,
  ) => Promise<
    | { readonly ok: true; readonly recoveryKey?: string; readonly qrUri?: string }
    | { readonly ok: false; readonly message?: string }
  >;
  readonly onCopySecret: (text: string, label: string) => Promise<void>;
  readonly onSaveToMacPasswords?: (password: string) => Promise<void>;
  readonly onClose: () => void;
}

export function VaultChangePasswordModal({
  busy,
  hasRecoveryKey,
  vaultId,
  keyEpoch,
  onSubmit,
  onCopySecret,
  onSaveToMacPasswords,
  onClose,
}: VaultChangePasswordModalProps): ReactElement {
  const [currentPassword, setCurrentPassword] = useState<string>('');
  const [newPassword, setNewPassword] = useState<string>('');
  const [confirmPassword, setConfirmPassword] = useState<string>('');
  const [showNewPassword, setShowNewPassword] = useState<boolean>(false);
  const [generateNewRecoveryKey, setGenerateNewRecoveryKey] = useState<boolean>(false);
  const [generatedKit, setGeneratedKit] = useState<EmergencyKitData | null>(null);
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
    const res = await onSubmit(currentPassword, newPassword, generateNewRecoveryKey);
    if (res.ok) {
      if (res.recoveryKey && res.qrUri) {
        setCurrentPassword('');
        setNewPassword('');
        setConfirmPassword('');
        setGeneratedKit({
          recoveryKey: res.recoveryKey,
          qrUri: res.qrUri,
          createdAt: Date.now(),
        });
      } else {
        onClose();
      }
    } else if (res.message) {
      setErrorText(res.message);
    }
  };

  if (generatedKit) {
    return (
      <SpacefoldModal
        title="主密码已更新 · 请保存新应急恢复码"
        subtitle="新主密码已完成全库重加密，旧应急恢复码已失效"
        onClose={onClose}
        busy={busy}
        maxWidthClass="max-w-lg"
        footer={
          <SpacefoldButton variant="primary" size="sm" onClick={onClose}>
            我已妥善保存，完成
          </SpacefoldButton>
        }
      >
        <VaultEmergencyKitCard
          kit={generatedKit}
          vaultId={vaultId}
          keyEpoch={keyEpoch}
          onCopySecret={onCopySecret}
        />
      </SpacefoldModal>
    );
  }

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

        {hasRecoveryKey ? (
          <div
            data-testid="vault-change-pw-recovery-warning"
            className="space-y-2 rounded-xl border border-sf-amber/30 bg-[var(--sf-amber-soft)] px-3 py-2.5 text-xs text-sf-amber"
          >
            <div className="flex items-start gap-2">
              <CosmicIcon glyph="warning" size={14} className="mt-0.5 shrink-0" />
              <span className="leading-relaxed">
                修改主密码会递增密钥纪元并使旧应急恢复码失效。如需继续保留跨机自救能力，请勾选下方立即生成新恢复码。
              </span>
            </div>
            <label className="flex cursor-pointer items-center gap-2 text-[11.5px] text-sf-text">
              <input
                type="checkbox"
                checked={generateNewRecoveryKey}
                disabled={busy}
                onChange={(e) => setGenerateNewRecoveryKey(e.target.checked)}
                className="h-3.5 w-3.5 shrink-0 accent-current"
              />
              <span>修改后立即生成新的 256 位应急恢复码</span>
            </label>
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
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label htmlFor="vault-new-master-pw" className="text-xs font-medium text-sf-text">
              新主密码（至少 {VAULT_MIN_MASTER_PASSWORD_LENGTH} 位）
            </label>
            <div className="flex items-center gap-1.5">
              <SpacefoldButton
                variant="secondary"
                size="xs"
                icon="quantumKey"
                disabled={busy}
                onClick={() => {
                  const generated = generateStrongPassword(20);
                  setNewPassword(generated);
                  setConfirmPassword(generated);
                  setShowNewPassword(true);
                  setErrorText(null);
                }}
              >
                强随机
              </SpacefoldButton>
              <SpacefoldButton
                variant="secondary"
                size="xs"
                icon="sparkle"
                disabled={busy}
                onClick={() => {
                  const generated = generatePassphrase(5);
                  setNewPassword(generated);
                  setConfirmPassword(generated);
                  setShowNewPassword(true);
                  setErrorText(null);
                }}
              >
                易记词组
              </SpacefoldButton>
              {onSaveToMacPasswords ? (
                <SpacefoldButton
                  variant="ghost"
                  size="xs"
                  icon="holoCopy"
                  disabled={busy || newPassword.length < VAULT_MIN_MASTER_PASSWORD_LENGTH}
                  onClick={() => void onSaveToMacPasswords(newPassword)}
                >
                  存到 Mac 密码
                </SpacefoldButton>
              ) : null}
              <StatusPill tone={strength.tone} indicator="none" size="sm">
                强度：{strength.label}
              </StatusPill>
            </div>
          </div>
          <div className="relative">
            <input
              id="vault-new-master-pw"
              type={showNewPassword ? 'text' : 'password'}
              value={newPassword}
              onChange={(e) => setNewPassword(e.target.value)}
              disabled={busy}
              autoComplete="new-password"
              className={`sf-input w-full rounded-xl py-2 pl-3 pr-12 text-xs ${
                showNewPassword ? 'font-mono tracking-wide' : ''
              }`}
            />
            <button
              type="button"
              disabled={busy}
              onClick={() => setShowNewPassword((prev) => !prev)}
              className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium text-sf-muted hover:text-sf-text"
            >
              {showNewPassword ? '隐藏' : '显示'}
            </button>
          </div>
        </div>

        <div className="space-y-1.5">
          <label htmlFor="vault-confirm-master-pw" className="block text-xs font-medium text-sf-text">
            确认新主密码
          </label>
          <input
            id="vault-confirm-master-pw"
            type={showNewPassword ? 'text' : 'password'}
            value={confirmPassword}
            onChange={(e) => setConfirmPassword(e.target.value)}
            disabled={busy}
            autoComplete="new-password"
            className={`sf-input w-full rounded-xl px-3 py-2 text-xs ${
              showNewPassword ? 'font-mono tracking-wide' : ''
            }`}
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
  readonly onOpenRecoveryModal: () => void;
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
  onOpenRecoveryModal,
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
            <SpacefoldButton
              variant="secondary"
              size="xs"
              icon="daemonShield"
              disabled={busy}
              onClick={() => {
                onClose();
                onOpenRecoveryModal();
              }}
            >
              应急恢复与动态码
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
