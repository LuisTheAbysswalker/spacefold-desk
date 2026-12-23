import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactElement,
} from 'react';
import {
  VAULT_DEFAULT_GIT_SYNC_BRANCH,
  VAULT_DEFAULT_GIT_SYNC_FILENAME,
  VAULT_MAX_BACKUP_SNAPSHOTS,
  VAULT_MAX_GIT_SYNC_POLL_MINUTES,
  VAULT_MIN_MASTER_PASSWORD_LENGTH,
  normalizeVaultRecoveryKey,
  type VaultBeginRecoveryTotpResult,
  type VaultCreateUnlockHandoffResult,
  type VaultEntryPayload,
  type VaultGenerateRecoveryKeyResult,
  type VaultGitSyncConfig,
  type VaultGitSyncConfigResult,
  type VaultGitSyncMode,
  type VaultGitSyncResult,
  type VaultGitSyncState,
  type VaultResetWithTouchIdInput,
  type VaultResetWithTouchIdResult,
  type VaultStatusResult,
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
import { encodeQrMatrix, qrMatrixToSvgPath } from '../../lib/qr-svg';
import {
  evaluatePasswordStrength,
  formatVaultUpdatedTime,
  generatePassphrase,
  generateStrongPassword,
} from './vault-ui-utils';

interface EmergencyKitData {
  readonly recoveryKey: string;
  readonly qrUri: string;
  readonly createdAt?: number;
}

function VaultQrCodeBox({
  value,
  label,
  testId,
  size = 152,
}: {
  readonly value: string;
  readonly label: string;
  readonly testId?: string;
  readonly size?: number;
}): ReactElement {
  const qrRender = useMemo(() => {
    try {
      const matrix = encodeQrMatrix(value);
      return {
        ok: true as const,
        size: matrix.size,
        path: qrMatrixToSvgPath(matrix),
      };
    } catch {
      return { ok: false as const };
    }
  }, [value]);

  return (
    <div
      data-testid={testId}
      className="inline-flex shrink-0 items-center justify-center rounded-xl bg-white p-2.5 shadow-sm"
    >
      {qrRender.ok ? (
        <svg
          role="img"
          aria-label={label}
          width={size}
          height={size}
          viewBox={`-4 -4 ${qrRender.size + 8} ${qrRender.size + 8}`}
          shapeRendering="crispEdges"
        >
          <rect
            x={-4}
            y={-4}
            width={qrRender.size + 8}
            height={qrRender.size + 8}
            fill="#FFFFFF"
          />
          <path d={qrRender.path} fill="#000000" />
        </svg>
      ) : (
        <div
          style={{ width: size, height: size }}
          className="flex items-center justify-center text-center text-[11px] text-sf-crimson"
        >
          二维码生成失败
        </div>
      )}
    </div>
  );
}

function downloadEmergencyKitTxt(params: {
  readonly recoveryKey: string;
  readonly qrUri: string;
  readonly vaultId: string | null;
  readonly keyEpoch: number;
  readonly createdAt?: number;
}): void {
  const createdIso = new Date(params.createdAt ?? Date.now()).toISOString();
  const lines = [
    '============================================================',
    'Spacefold Vault — Emergency Recovery Kit (256-bit E2EE)',
    '============================================================',
    '',
    `Vault ID : ${params.vaultId ?? 'unknown'}`,
    `Key Epoch: v${params.keyEpoch}`,
    `Generated: ${createdIso}`,
    '',
    'Emergency Recovery Key:',
    params.recoveryKey,
    '',
    'QR Recovery URI:',
    params.qrUri,
    '',
    'IMPORTANT:',
    '- Store this Emergency Kit offline (printed paper or hardware vault).',
    '- Anyone with this Recovery Key AND your encrypted .sfvault file can reset the Master Password.',
    '- Spacefold never stores or transmits this plaintext Recovery Key.',
    '',
  ];
  const blob = new Blob([lines.join('\n')], { type: 'text/plain;charset=utf-8' });
  const objectUrl = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = objectUrl;
    anchor.download = `spacefold-vault-emergency-kit-${(params.vaultId ?? 'vault').slice(0, 8)}.txt`;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function VaultEmergencyKitCard({
  kit,
  vaultId,
  keyEpoch,
  onCopySecret,
}: {
  readonly kit: EmergencyKitData;
  readonly vaultId: string | null;
  readonly keyEpoch: number;
  readonly onCopySecret: (text: string, label: string) => Promise<void>;
}): ReactElement {
  return (
    <div
      data-testid="vault-emergency-kit-card"
      className="space-y-3 rounded-xl border border-sf-amber/35 bg-[var(--sf-amber-soft)] p-3.5"
    >
      <div className="flex items-start gap-2 text-xs text-sf-amber">
        <CosmicIcon glyph="warning" size={15} className="mt-0.5 shrink-0" />
        <p className="leading-relaxed font-medium">
          应急恢复码仅展示一次，关闭窗口后无法再次查看。请立即离线抄写、使用手机扫码保存或下载 .txt
          急救包。
        </p>
      </div>

      <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
        <VaultQrCodeBox
          value={kit.qrUri}
          label="应急恢复码二维码"
          testId="vault-recovery-qr"
          size={144}
        />

        <div className="min-w-0 flex-1 space-y-2.5">
          <div className="space-y-1">
            <span className="block text-[11px] font-medium text-sf-muted">
              256-bit 应急恢复码（SFVK）
            </span>
            <code
              data-testid="vault-recovery-key-display"
              className="block break-all rounded-lg border border-[var(--sf-border)] bg-sf-surface px-2.5 py-2 font-mono text-[11.5px] leading-relaxed text-sf-text select-all"
            >
              {kit.recoveryKey}
            </code>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <SpacefoldButton
              variant="secondary"
              size="xs"
              icon="holoCopy"
              onClick={() => void onCopySecret(kit.recoveryKey, '应急恢复码')}
            >
              一键复制恢复码
            </SpacefoldButton>
            <SpacefoldButton
              variant="secondary"
              size="xs"
              onClick={() =>
                downloadEmergencyKitTxt({
                  recoveryKey: kit.recoveryKey,
                  qrUri: kit.qrUri,
                  vaultId,
                  keyEpoch,
                  createdAt: kit.createdAt,
                })
              }
            >
              下载 .txt 急救包
            </SpacefoldButton>
          </div>
        </div>
      </div>
    </div>
  );
}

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

export interface VaultRecoveryModalProps {
  readonly status: VaultStatusSnapshot;
  readonly busy: boolean;
  readonly onGenerateRecoveryKey: () => Promise<VaultGenerateRecoveryKeyResult>;
  readonly onRevokeRecoveryKey: () => Promise<VaultStatusResult>;
  readonly onBeginRecoveryTotpSetup: () => Promise<VaultBeginRecoveryTotpResult>;
  readonly onConfirmRecoveryTotpSetup: (code: string) => Promise<VaultStatusResult>;
  readonly onDisableRecoveryTotp: (code?: string) => Promise<VaultStatusResult>;
  readonly onCopySecret: (text: string, label: string) => Promise<void>;
  readonly onOpenOtpAuthInMacPasswords?: (otpauthUri: string) => Promise<void>;
  readonly onClose: () => void;
}

export function VaultRecoveryModal({
  status,
  busy,
  onGenerateRecoveryKey,
  onRevokeRecoveryKey,
  onBeginRecoveryTotpSetup,
  onConfirmRecoveryTotpSetup,
  onDisableRecoveryTotp,
  onCopySecret,
  onOpenOtpAuthInMacPasswords,
  onClose,
}: VaultRecoveryModalProps): ReactElement {
  const [generatedKit, setGeneratedKit] = useState<EmergencyKitData | null>(null);
  const [pendingTotp, setPendingTotp] = useState<{
    readonly secret: string;
    readonly otpauthUri: string;
  } | null>(null);
  const [totpConfirmCode, setTotpConfirmCode] = useState<string>('');
  const [totpDisableCode, setTotpDisableCode] = useState<string>('');
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [noticeText, setNoticeText] = useState<string | null>(null);

  const effectiveBusy = busy || submitting;

  const handleGenerateKey = async (): Promise<void> => {
    if (effectiveBusy) return;
    setSubmitting(true);
    setErrorText(null);
    setNoticeText(null);
    try {
      const res = await onGenerateRecoveryKey();
      if (res.ok) {
        setGeneratedKit({
          recoveryKey: res.recoveryKey,
          qrUri: res.qrUri,
          createdAt: res.createdAt,
        });
        setNoticeText('已生成新的 256-bit 应急恢复码，并写入加密恢复槽');
      } else {
        setErrorText(res.message);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleRevokeKey = async (): Promise<void> => {
    if (effectiveBusy) return;
    setSubmitting(true);
    setErrorText(null);
    setNoticeText(null);
    try {
      const res = await onRevokeRecoveryKey();
      if (res.ok) {
        setGeneratedKit(null);
        setNoticeText('已撤销应急恢复码，旧恢复码已失效');
      } else {
        setErrorText(res.message);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleBeginTotp = async (): Promise<void> => {
    if (effectiveBusy) return;
    setSubmitting(true);
    setErrorText(null);
    setNoticeText(null);
    try {
      const res = await onBeginRecoveryTotpSetup();
      if (res.ok) {
        setPendingTotp({ secret: res.secret, otpauthUri: res.otpauthUri });
        setTotpConfirmCode('');
      } else {
        setErrorText(res.message);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleConfirmTotp = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (effectiveBusy) return;
    const cleanCode = totpConfirmCode.replace(/[\s-]+/g, '');
    if (!/^\d{6}$/.test(cleanCode)) {
      setErrorText('请输入 6 位数字动态验证码');
      return;
    }
    setSubmitting(true);
    setErrorText(null);
    setNoticeText(null);
    try {
      const res = await onConfirmRecoveryTotpSetup(cleanCode);
      if (res.ok) {
        setPendingTotp(null);
        setTotpConfirmCode('');
        setNoticeText('已绑定本机 Authy / TOTP 动态码二次核验守卫');
      } else {
        setErrorText(res.message);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleDisableTotp = async (): Promise<void> => {
    if (effectiveBusy) return;
    const cleanCode = totpDisableCode.replace(/[\s-]+/g, '');
    if (!status.touchIdAvailable && cleanCode.length === 0) {
      setErrorText('当前环境 Touch ID 不可用，请输入 6 位动态码以解绑');
      return;
    }
    setSubmitting(true);
    setErrorText(null);
    setNoticeText(null);
    try {
      const res = await onDisableRecoveryTotp(cleanCode.length > 0 ? cleanCode : undefined);
      if (res.ok) {
        setTotpDisableCode('');
        setPendingTotp(null);
        setNoticeText('已解绑本机 Authy / TOTP 动态码守卫');
      } else {
        setErrorText(res.message);
      }
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <SpacefoldModal
      title="应急恢复与动态码安全"
      subtitle="管理 256-bit 跨机零知识应急恢复码，以及仅存于本机系统钥匙串的 Authy / TOTP 二次核验"
      onClose={onClose}
      busy={effectiveBusy}
      maxWidthClass="max-w-xl"
      footer={
        <SpacefoldButton variant="secondary" size="sm" disabled={effectiveBusy} onClick={onClose}>
          完成
        </SpacefoldButton>
      }
    >
      <div className="space-y-4">
        {errorText ? (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-xl border border-sf-crimson/25 bg-[var(--sf-crimson-soft)] px-3 py-2 text-xs text-sf-crimson"
          >
            <CosmicIcon glyph="warning" size={14} className="mt-0.5 shrink-0" />
            <span>{errorText}</span>
          </div>
        ) : null}

        {noticeText ? (
          <div
            role="status"
            className="flex items-start gap-2 rounded-xl border border-sf-emerald/25 bg-[var(--sf-emerald-soft)] px-3 py-2 text-xs text-sf-emerald"
          >
            <CosmicIcon glyph="checkMark" size={14} className="mt-0.5 shrink-0" />
            <span>{noticeText}</span>
          </div>
        ) : null}

        {/* Section 1: 256-bit Emergency Recovery Key */}
        <section className="space-y-3 rounded-xl border border-[var(--sf-border)] bg-sf-recessed p-3.5">
          <div className="flex items-start justify-between gap-2">
            <div>
              <p className="text-xs font-semibold text-sf-text">256-bit 应急恢复码（跨机灾备）</p>
              <p className="mt-0.5 text-[11px] leading-relaxed text-sf-muted">
                使用独立 PBKDF2-SHA256 + AES-256-GCM 加密封装主密钥，随 .sfvault 与私有 Git
                同步。忘记主密码时可在任意设备零知识恢复全部凭据。
              </p>
            </div>
            <StatusPill
              tone={status.hasRecoveryKey ? 'emerald' : 'neutral'}
              indicator="dot"
              size="sm"
            >
              {status.hasRecoveryKey ? '已启用' : '未启用'}
            </StatusPill>
          </div>

          {status.hasRecoveryKey && status.recoveryKeyCreatedAt ? (
            <div className="flex items-center justify-between rounded-lg border border-[var(--sf-border-subtle)] bg-sf-surface px-2.5 py-1.5 text-[11px]">
              <span className="text-sf-muted">恢复槽生成时间</span>
              <span className="font-mono sf-tabular text-sf-text">
                {formatVaultUpdatedTime(status.recoveryKeyCreatedAt)}
              </span>
            </div>
          ) : null}

          <div className="flex flex-wrap items-center gap-2">
            {!status.hasRecoveryKey ? (
              <SpacefoldButton
                variant="primary"
                size="xs"
                icon="quantumKey"
                loading={submitting}
                disabled={effectiveBusy}
                onClick={() => void handleGenerateKey()}
              >
                生成应急恢复码
              </SpacefoldButton>
            ) : (
              <>
                <SpacefoldButton
                  variant="secondary"
                  size="xs"
                  icon="quantumKey"
                  disabled={effectiveBusy}
                  onClick={() => void handleGenerateKey()}
                >
                  轮换新恢复码
                </SpacefoldButton>
                <SpacefoldButton
                  variant="danger"
                  size="xs"
                  icon="trash"
                  disabled={effectiveBusy}
                  onClick={() => void handleRevokeKey()}
                >
                  撤销恢复码
                </SpacefoldButton>
              </>
            )}
          </div>

          {generatedKit ? (
            <VaultEmergencyKitCard
              kit={generatedKit}
              vaultId={status.vaultId}
              keyEpoch={status.keyEpoch}
              onCopySecret={onCopySecret}
            />
          ) : null}
        </section>

        {/* Section 2: Local Hardware-Sealed Authy / TOTP 2FA Guard */}
        <section className="space-y-3 rounded-xl border border-[var(--sf-border)] bg-sf-recessed p-3.5">
          <div className="flex items-start justify-between gap-2">
            <div>
              <p className="text-xs font-semibold text-sf-text">
                Authy / 动态码二次核验（本机防误重设）
              </p>
              <p className="mt-0.5 text-[11px] leading-relaxed text-sf-muted">
                密钥仅通过系统钥匙串（safeStorage）硬件封存于本机，永不写入 .sfvault 或推送至
                Git。绑定后，通过 Touch ID 原地重设主密码前须先输入 6 位动态码（连续错 5 次锁定 5
                分钟）。
              </p>
            </div>
            <StatusPill
              tone={status.recoveryTotpBound ? 'emerald' : 'neutral'}
              indicator="dot"
              size="sm"
            >
              {status.recoveryTotpBound ? '已绑定' : '未绑定'}
            </StatusPill>
          </div>

          {!status.recoveryTotpBound ? (
            !pendingTotp ? (
              <div>
                <SpacefoldButton
                  variant="secondary"
                  size="xs"
                  icon="daemonShield"
                  disabled={effectiveBusy}
                  onClick={() => void handleBeginTotp()}
                >
                  绑定 Authy / 动态码
                </SpacefoldButton>
              </div>
            ) : (
              <div
                data-testid="vault-recovery-totp-setup-panel"
                className="space-y-3 rounded-xl border border-[var(--sf-border-subtle)] bg-sf-surface p-3"
              >
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
                  <VaultQrCodeBox
                    value={pendingTotp.otpauthUri}
                    label="Authy 动态码绑定二维码"
                    testId="vault-recovery-totp-qr"
                    size={140}
                  />
                  <div className="min-w-0 flex-1 space-y-2">
                    <p className="text-[11px] leading-relaxed text-sf-muted">
                      使用 Authy、1Password 或 Google Authenticator 扫描左侧二维码，或手动录入下方
                      Base32 密钥：
                    </p>
                    <div className="flex items-center gap-2">
                      <code
                        data-testid="vault-recovery-totp-secret"
                        className="min-w-0 flex-1 break-all rounded-lg border border-[var(--sf-border)] bg-sf-recessed px-2 py-1.5 font-mono text-[11px] text-sf-text select-all"
                      >
                        {pendingTotp.secret}
                      </code>
                      <SpacefoldButton
                        variant="secondary"
                        size="xs"
                        icon="holoCopy"
                        onClick={() => void onCopySecret(pendingTotp.secret, '动态码 Base32 密钥')}
                      >
                        复制密钥
                      </SpacefoldButton>
                    </div>
                    {onOpenOtpAuthInMacPasswords ? (
                      <div>
                        <SpacefoldButton
                          variant="ghost"
                          size="xs"
                          icon="quantumKey"
                          data-testid="vault-totp-open-mac-passwords-btn"
                          onClick={() => void onOpenOtpAuthInMacPasswords(pendingTotp.otpauthUri)}
                        >
                          添加到 Mac「密码」App
                        </SpacefoldButton>
                      </div>
                    ) : null}
                  </div>
                </div>

                <form
                  onSubmit={(e) => void handleConfirmTotp(e)}
                  className="flex flex-wrap items-end gap-2"
                >
                  <div className="min-w-[180px] flex-1 space-y-1">
                    <label
                      htmlFor="vault-recovery-totp-confirm-input"
                      className="block text-[11px] font-medium text-sf-text"
                    >
                      输入验证器显示的 6 位动态码
                    </label>
                    <input
                      id="vault-recovery-totp-confirm-input"
                      type="text"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      value={totpConfirmCode}
                      onChange={(e) => {
                        setTotpConfirmCode(e.target.value);
                        setErrorText(null);
                      }}
                      placeholder="例如 123456"
                      disabled={effectiveBusy}
                      className="sf-input w-full rounded-xl px-3 py-1.5 font-mono text-xs tracking-widest"
                    />
                  </div>
                  <SpacefoldButton
                    variant="primary"
                    size="xs"
                    loading={submitting}
                    disabled={effectiveBusy}
                    type="submit"
                  >
                    验证并完成绑定
                  </SpacefoldButton>
                  <SpacefoldButton
                    variant="ghost"
                    size="xs"
                    disabled={effectiveBusy}
                    onClick={() => {
                      setPendingTotp(null);
                      setTotpConfirmCode('');
                      setErrorText(null);
                    }}
                  >
                    取消
                  </SpacefoldButton>
                </form>
              </div>
            )
          ) : (
            <div className="flex flex-wrap items-end gap-2 rounded-xl border border-[var(--sf-border-subtle)] bg-sf-surface p-3">
              <div className="min-w-[180px] flex-1 space-y-1">
                <label
                  htmlFor="vault-recovery-totp-disable-input"
                  className="block text-[11px] font-medium text-sf-text"
                >
                  {status.touchIdAvailable
                    ? '输入 6 位动态码解绑（留空则唤起 Touch ID 核验）'
                    : '输入 6 位动态码以解绑'}
                </label>
                <input
                  id="vault-recovery-totp-disable-input"
                  type="text"
                  inputMode="numeric"
                  autoComplete="one-time-code"
                  value={totpDisableCode}
                  onChange={(e) => {
                    setTotpDisableCode(e.target.value);
                    setErrorText(null);
                  }}
                  placeholder={status.touchIdAvailable ? '可选 · 6 位数字' : '必填 · 6 位数字'}
                  disabled={effectiveBusy}
                  className="sf-input w-full rounded-xl px-3 py-1.5 font-mono text-xs tracking-widest"
                />
              </div>
              <SpacefoldButton
                variant="danger"
                size="xs"
                loading={submitting}
                disabled={effectiveBusy}
                onClick={() => void handleDisableTotp()}
              >
                解绑动态码
              </SpacefoldButton>
            </div>
          )}
        </section>
      </div>
    </SpacefoldModal>
  );
}

export interface VaultForgotPasswordModalProps {
  readonly status: VaultStatusSnapshot;
  readonly busy: boolean;
  readonly onResetWithRecoveryKey: (
    recoveryKey: string,
    newPassword: string,
  ) => Promise<VaultStatusResult>;
  readonly onResetWithTouchId: (
    input: VaultResetWithTouchIdInput,
  ) => Promise<VaultResetWithTouchIdResult>;
  readonly onCopySecret: (text: string, label: string) => Promise<void>;
  readonly onSaveToMacPasswords?: (password: string) => Promise<void>;
  readonly onClose: () => void;
}

export function VaultForgotPasswordModal({
  status,
  busy,
  onResetWithRecoveryKey,
  onResetWithTouchId,
  onCopySecret,
  onSaveToMacPasswords,
  onClose,
}: VaultForgotPasswordModalProps): ReactElement {
  const [activeTab, setActiveTab] = useState<'recovery_key' | 'touch_id'>(() =>
    status.hasRecoveryKey ? 'recovery_key' : 'touch_id',
  );

  // Recovery key tab state
  const [recoveryKeyInput, setRecoveryKeyInput] = useState<string>('');
  const [rkNewPassword, setRkNewPassword] = useState<string>('');
  const [rkConfirmPassword, setRkConfirmPassword] = useState<string>('');
  const [rkShowPassword, setRkShowPassword] = useState<boolean>(false);

  // Touch ID (+ Authy) tab state
  const [totpCodeInput, setTotpCodeInput] = useState<string>('');
  const [tidNewPassword, setTidNewPassword] = useState<string>('');
  const [tidConfirmPassword, setTidConfirmPassword] = useState<string>('');
  const [tidShowPassword, setTidShowPassword] = useState<boolean>(false);
  const [generateNewRecoveryKey, setGenerateNewRecoveryKey] = useState<boolean>(false);

  const [generatedKit, setGeneratedKit] = useState<EmergencyKitData | null>(null);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [errorText, setErrorText] = useState<string | null>(null);

  const effectiveBusy = busy || submitting;
  const rkNormalized = useMemo(
    () => (recoveryKeyInput.trim().length > 0 ? normalizeVaultRecoveryKey(recoveryKeyInput) : null),
    [recoveryKeyInput],
  );
  const rkStrength = evaluatePasswordStrength(rkNewPassword);
  const tidStrength = evaluatePasswordStrength(tidNewPassword);
  const touchIdResetReady = status.touchIdAvailable && status.biometricSealed;

  const handleSubmitRecoveryKey = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (effectiveBusy) return;
    if (!status.hasRecoveryKey) {
      setErrorText('当前密码库未配置应急恢复码');
      return;
    }
    if (!rkNormalized) {
      setErrorText('应急恢复码格式无效，请检查 SFVK-... 字符或二维码链接');
      return;
    }
    if (rkNewPassword.length < VAULT_MIN_MASTER_PASSWORD_LENGTH) {
      setErrorText(`新主密码至少需要 ${VAULT_MIN_MASTER_PASSWORD_LENGTH} 位字符`);
      return;
    }
    if (rkNewPassword !== rkConfirmPassword) {
      setErrorText('两次输入的新主密码不一致');
      return;
    }
    setSubmitting(true);
    setErrorText(null);
    try {
      const res = await onResetWithRecoveryKey(rkNormalized, rkNewPassword);
      if (res.ok) {
        onClose();
      } else {
        setErrorText(res.message);
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmitTouchId = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (effectiveBusy) return;
    if (!touchIdResetReady) {
      setErrorText('当前环境未封存可用的 Touch ID 密钥，无法通过 Touch ID 原地重设');
      return;
    }
    const cleanTotp = totpCodeInput.replace(/[\s-]+/g, '');
    if (status.recoveryTotpBound && !/^\d{6}$/.test(cleanTotp)) {
      setErrorText('已绑定本机动态码守卫，请先输入 6 位 Authy / TOTP 动态码');
      return;
    }
    if (tidNewPassword.length < VAULT_MIN_MASTER_PASSWORD_LENGTH) {
      setErrorText(`新主密码至少需要 ${VAULT_MIN_MASTER_PASSWORD_LENGTH} 位字符`);
      return;
    }
    if (tidNewPassword !== tidConfirmPassword) {
      setErrorText('两次输入的新主密码不一致');
      return;
    }
    setSubmitting(true);
    setErrorText(null);
    try {
      const res = await onResetWithTouchId({
        newPassword: tidNewPassword,
        ...(status.recoveryTotpBound ? { totpCode: cleanTotp } : {}),
        generateNewRecoveryKey,
      });
      if (res.ok) {
        if (res.recoveryKey && res.qrUri) {
          setGeneratedKit({
            recoveryKey: res.recoveryKey,
            qrUri: res.qrUri,
            createdAt: Date.now(),
          });
        } else {
          onClose();
        }
      } else {
        setErrorText(res.message);
      }
    } finally {
      setSubmitting(false);
    }
  };

  if (generatedKit) {
    return (
      <SpacefoldModal
        title="主密码已重设 · 请立即保存新应急恢复码"
        subtitle="全部凭据已完成新纪元重加密并解锁，旧应急恢复码已失效"
        onClose={onClose}
        busy={effectiveBusy}
        maxWidthClass="max-w-lg"
        footer={
          <SpacefoldButton variant="primary" size="sm" onClick={onClose}>
            我已妥善保存，进入密码库
          </SpacefoldButton>
        }
      >
        <VaultEmergencyKitCard
          kit={generatedKit}
          vaultId={status.vaultId}
          keyEpoch={status.keyEpoch}
          onCopySecret={onCopySecret}
        />
      </SpacefoldModal>
    );
  }

  return (
    <SpacefoldModal
      title="忘记主密码 · 恢复与重设"
      subtitle="零知识本地重加密全部凭据并递增密钥纪元（keyEpoch + 1）"
      onClose={onClose}
      busy={effectiveBusy}
      maxWidthClass="max-w-lg"
      footer={
        <>
          <SpacefoldButton variant="ghost" size="sm" disabled={effectiveBusy} onClick={onClose}>
            取消
          </SpacefoldButton>
          {activeTab === 'recovery_key' ? (
            <SpacefoldButton
              variant="primary"
              size="sm"
              icon="quantumKey"
              loading={submitting}
              disabled={effectiveBusy || !status.hasRecoveryKey}
              type="submit"
              form="vault-forgot-recovery-key-form"
            >
              验证恢复码并重设主密码
            </SpacefoldButton>
          ) : (
            <SpacefoldButton
              variant="primary"
              size="sm"
              icon="daemonShield"
              loading={submitting}
              disabled={effectiveBusy || !touchIdResetReady}
              type="submit"
              form="vault-forgot-touch-id-form"
            >
              验证并原地重设主密码
            </SpacefoldButton>
          )}
        </>
      }
    >
      <div className="space-y-4">
        {/* Mode Switcher Tabs */}
        <div
          role="tablist"
          aria-label="主密码恢复方式"
          className="grid grid-cols-2 gap-1.5 rounded-xl border border-[var(--sf-border)] bg-sf-recessed p-1"
        >
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'recovery_key'}
            onClick={() => {
              setActiveTab('recovery_key');
              setErrorText(null);
            }}
            className={`rounded-lg px-3 py-2 text-xs font-medium transition-colors ${
              activeTab === 'recovery_key'
                ? 'bg-sf-elevated text-sf-text shadow-sm'
                : 'text-sf-muted hover:text-sf-text'
            }`}
          >
            应急恢复码恢复
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'touch_id'}
            disabled={!status.biometricSealed}
            onClick={() => {
              setActiveTab('touch_id');
              setErrorText(null);
            }}
            className={`rounded-lg px-3 py-2 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${
              activeTab === 'touch_id'
                ? 'bg-sf-elevated text-sf-text shadow-sm'
                : 'text-sf-muted hover:text-sf-text'
            }`}
          >
            Touch ID 原地重设
          </button>
        </div>

        {errorText ? (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-xl border border-sf-crimson/25 bg-[var(--sf-crimson-soft)] px-3 py-2 text-xs text-sf-crimson"
          >
            <CosmicIcon glyph="warning" size={14} className="mt-0.5 shrink-0" />
            <span>{errorText}</span>
          </div>
        ) : null}

        {activeTab === 'recovery_key' ? (
          <form
            id="vault-forgot-recovery-key-form"
            onSubmit={(e) => void handleSubmitRecoveryKey(e)}
            className="space-y-3.5"
          >
            {!status.hasRecoveryKey ? (
              <div className="rounded-xl border border-[var(--sf-border)] bg-sf-recessed px-3.5 py-3 text-xs text-sf-muted">
                当前密码库尚未配置 256-bit 应急恢复码。
                {status.biometricSealed ? '你可以切换到「Touch ID 原地重设」标签页。' : ''}
              </div>
            ) : (
              <>
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between gap-2">
                    <label
                      htmlFor="vault-forgot-recovery-key"
                      className="text-xs font-medium text-sf-text"
                    >
                      应急恢复码（SFVK-... 或恢复二维码链接）
                    </label>
                    {recoveryKeyInput.trim().length > 0 ? (
                      <StatusPill
                        tone={rkNormalized ? 'emerald' : 'crimson'}
                        indicator="none"
                        size="sm"
                      >
                        {rkNormalized ? '格式有效' : '格式无效'}
                      </StatusPill>
                    ) : null}
                  </div>
                  <textarea
                    id="vault-forgot-recovery-key"
                    rows={2}
                    value={recoveryKeyInput}
                    onChange={(e) => {
                      setRecoveryKeyInput(e.target.value);
                      setErrorText(null);
                    }}
                    placeholder="SFVK-XXXX-XXXX-..."
                    disabled={effectiveBusy}
                    spellCheck={false}
                    className="sf-input w-full rounded-xl px-3 py-2 font-mono text-xs"
                  />
                </div>

                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label
                      htmlFor="vault-forgot-rk-new-pw"
                      className="text-xs font-medium text-sf-text"
                    >
                      新主密码（至少 {VAULT_MIN_MASTER_PASSWORD_LENGTH} 位）
                    </label>
                    <div className="flex items-center gap-1.5">
                      <SpacefoldButton
                        variant="secondary"
                        size="xs"
                        icon="quantumKey"
                        disabled={effectiveBusy}
                        onClick={() => {
                          const generated = generateStrongPassword(20);
                          setRkNewPassword(generated);
                          setRkConfirmPassword(generated);
                          setRkShowPassword(true);
                          setErrorText(null);
                        }}
                      >
                        强随机
                      </SpacefoldButton>
                      <SpacefoldButton
                        variant="secondary"
                        size="xs"
                        icon="sparkle"
                        disabled={effectiveBusy}
                        onClick={() => {
                          const generated = generatePassphrase(5);
                          setRkNewPassword(generated);
                          setRkConfirmPassword(generated);
                          setRkShowPassword(true);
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
                          disabled={
                            effectiveBusy || rkNewPassword.length < VAULT_MIN_MASTER_PASSWORD_LENGTH
                          }
                          onClick={() => void onSaveToMacPasswords(rkNewPassword)}
                        >
                          存到 Mac 密码
                        </SpacefoldButton>
                      ) : null}
                      <StatusPill tone={rkStrength.tone} indicator="none" size="sm">
                        强度：{rkStrength.label}
                      </StatusPill>
                    </div>
                  </div>
                  <div className="relative">
                    <input
                      id="vault-forgot-rk-new-pw"
                      type={rkShowPassword ? 'text' : 'password'}
                      value={rkNewPassword}
                      onChange={(e) => {
                        setRkNewPassword(e.target.value);
                        setErrorText(null);
                      }}
                      disabled={effectiveBusy}
                      autoComplete="new-password"
                      className={`sf-input w-full rounded-xl py-2 pl-3 pr-12 text-xs ${
                        rkShowPassword ? 'font-mono tracking-wide' : ''
                      }`}
                    />
                    <button
                      type="button"
                      disabled={effectiveBusy}
                      onClick={() => setRkShowPassword((prev) => !prev)}
                      className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium text-sf-muted hover:text-sf-text"
                    >
                      {rkShowPassword ? '隐藏' : '显示'}
                    </button>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <label
                    htmlFor="vault-forgot-rk-confirm-pw"
                    className="block text-xs font-medium text-sf-text"
                  >
                    确认新主密码
                  </label>
                  <input
                    id="vault-forgot-rk-confirm-pw"
                    type={rkShowPassword ? 'text' : 'password'}
                    value={rkConfirmPassword}
                    onChange={(e) => {
                      setRkConfirmPassword(e.target.value);
                      setErrorText(null);
                    }}
                    disabled={effectiveBusy}
                    autoComplete="new-password"
                    className={`sf-input w-full rounded-xl px-3 py-2 text-xs ${
                      rkShowPassword ? 'font-mono tracking-wide' : ''
                    }`}
                  />
                </div>

                <p className="text-[11px] leading-relaxed text-sf-muted">
                  重设后将使用全新随机盐重加密全部凭据并递增密钥纪元；同一份应急恢复码会自动以新盐重新封装，继续有效。
                </p>
              </>
            )}
          </form>
        ) : (
          <form
            id="vault-forgot-touch-id-form"
            onSubmit={(e) => void handleSubmitTouchId(e)}
            className="space-y-3.5"
          >
            {!touchIdResetReady ? (
              <div className="rounded-xl border border-[var(--sf-border)] bg-sf-recessed px-3.5 py-3 text-xs text-sf-muted">
                当前设备未启用或无可用的 Touch ID 封存密钥，无法通过 Touch ID 原地重设主密码。
              </div>
            ) : (
              <>
                {status.recoveryTotpBound ? (
                  <div className="space-y-1.5 rounded-xl border border-[var(--sf-border-strong)] bg-sf-recessed p-3">
                    <label
                      htmlFor="vault-forgot-touchid-totp"
                      className="block text-xs font-medium text-sf-text"
                    >
                      Authy / TOTP 6 位动态码（本机二次核验）
                    </label>
                    <input
                      id="vault-forgot-touchid-totp"
                      type="text"
                      inputMode="numeric"
                      autoComplete="one-time-code"
                      value={totpCodeInput}
                      onChange={(e) => {
                        setTotpCodeInput(e.target.value);
                        setErrorText(null);
                      }}
                      placeholder="输入验证器 6 位数字"
                      disabled={effectiveBusy}
                      className="sf-input w-full rounded-xl px-3 py-2 font-mono text-xs tracking-widest"
                    />
                    <p className="text-[11px] text-sf-muted">
                      将先核验 6 位动态码，通过后再唤起 macOS Touch ID 验证。
                    </p>
                  </div>
                ) : null}

                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label
                      htmlFor="vault-forgot-touchid-new-pw"
                      className="text-xs font-medium text-sf-text"
                    >
                      新主密码（至少 {VAULT_MIN_MASTER_PASSWORD_LENGTH} 位）
                    </label>
                    <div className="flex items-center gap-1.5">
                      <SpacefoldButton
                        variant="secondary"
                        size="xs"
                        icon="quantumKey"
                        disabled={effectiveBusy}
                        onClick={() => {
                          const generated = generateStrongPassword(20);
                          setTidNewPassword(generated);
                          setTidConfirmPassword(generated);
                          setTidShowPassword(true);
                          setErrorText(null);
                        }}
                      >
                        强随机
                      </SpacefoldButton>
                      <SpacefoldButton
                        variant="secondary"
                        size="xs"
                        icon="sparkle"
                        disabled={effectiveBusy}
                        onClick={() => {
                          const generated = generatePassphrase(5);
                          setTidNewPassword(generated);
                          setTidConfirmPassword(generated);
                          setTidShowPassword(true);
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
                          disabled={
                            effectiveBusy ||
                            tidNewPassword.length < VAULT_MIN_MASTER_PASSWORD_LENGTH
                          }
                          onClick={() => void onSaveToMacPasswords(tidNewPassword)}
                        >
                          存到 Mac 密码
                        </SpacefoldButton>
                      ) : null}
                      <StatusPill tone={tidStrength.tone} indicator="none" size="sm">
                        强度：{tidStrength.label}
                      </StatusPill>
                    </div>
                  </div>
                  <div className="relative">
                    <input
                      id="vault-forgot-touchid-new-pw"
                      type={tidShowPassword ? 'text' : 'password'}
                      value={tidNewPassword}
                      onChange={(e) => {
                        setTidNewPassword(e.target.value);
                        setErrorText(null);
                      }}
                      disabled={effectiveBusy}
                      autoComplete="new-password"
                      className={`sf-input w-full rounded-xl py-2 pl-3 pr-12 text-xs ${
                        tidShowPassword ? 'font-mono tracking-wide' : ''
                      }`}
                    />
                    <button
                      type="button"
                      disabled={effectiveBusy}
                      onClick={() => setTidShowPassword((prev) => !prev)}
                      className="absolute right-2 top-1/2 -translate-y-1/2 rounded-md px-1.5 py-0.5 text-[10.5px] font-medium text-sf-muted hover:text-sf-text"
                    >
                      {tidShowPassword ? '隐藏' : '显示'}
                    </button>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <label
                    htmlFor="vault-forgot-touchid-confirm-pw"
                    className="block text-xs font-medium text-sf-text"
                  >
                    确认新主密码
                  </label>
                  <input
                    id="vault-forgot-touchid-confirm-pw"
                    type={tidShowPassword ? 'text' : 'password'}
                    value={tidConfirmPassword}
                    onChange={(e) => {
                      setTidConfirmPassword(e.target.value);
                      setErrorText(null);
                    }}
                    disabled={effectiveBusy}
                    autoComplete="new-password"
                    className={`sf-input w-full rounded-xl px-3 py-2 text-xs ${
                      tidShowPassword ? 'font-mono tracking-wide' : ''
                    }`}
                  />
                </div>

                <label className="flex cursor-pointer items-center gap-2 rounded-xl border border-[var(--sf-border)] bg-sf-recessed px-3 py-2.5 text-xs text-sf-text">
                  <input
                    type="checkbox"
                    checked={generateNewRecoveryKey}
                    disabled={effectiveBusy}
                    onChange={(e) => setGenerateNewRecoveryKey(e.target.checked)}
                    className="h-3.5 w-3.5 shrink-0 accent-current"
                  />
                  <span>重设后生成新应急恢复码</span>
                </label>

                <p className="text-[11px] leading-relaxed text-sf-muted">
                  原地重设会递增密钥纪元并自动刷新本机 Touch ID 封存密钥；原有应急恢复码将随之失效。
                </p>
              </>
            )}
          </form>
        )}
      </div>
    </SpacefoldModal>
  );
}

// ---------------------------------------------------------------------------
// Ephemeral Mobile QR Unlock Handoff Modal (60s burn-after-read)
// ---------------------------------------------------------------------------

export interface VaultMobileHandoffModalProps {
  readonly consumedSessionId: string | null;
  readonly onCreateHandoff: () => Promise<VaultCreateUnlockHandoffResult>;
  readonly onCancelHandoff: (sessionId?: string) => Promise<void>;
  readonly onClose: () => void;
}

interface ActiveHandoffSessionUi {
  readonly sessionId: string;
  readonly qrUri: string;
  readonly expiresAt: number;
  readonly ttlMs: number;
}

export function VaultMobileHandoffModal({
  consumedSessionId,
  onCreateHandoff,
  onCancelHandoff,
  onClose,
}: VaultMobileHandoffModalProps): ReactElement {
  const [session, setSession] = useState<ActiveHandoffSessionUi | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const sessionIdRef = useRef<string | null>(null);
  const consumedRef = useRef<boolean>(false);
  const mountedRef = useRef<boolean>(true);
  const onCreateRef = useRef(onCreateHandoff);
  const onCancelRef = useRef(onCancelHandoff);
  onCreateRef.current = onCreateHandoff;
  onCancelRef.current = onCancelHandoff;

  const isConsumed = Boolean(session && consumedSessionId === session.sessionId);
  consumedRef.current = isConsumed;

  const generateSession = useCallback(async (): Promise<void> => {
    setLoading(true);
    setErrorText(null);
    try {
      const res = await onCreateRef.current();
      if (!mountedRef.current) return;
      if (!res.ok) {
        setSession(null);
        sessionIdRef.current = null;
        setErrorText(res.message);
        return;
      }
      sessionIdRef.current = res.sessionId;
      setSession({
        sessionId: res.sessionId,
        qrUri: res.qrUri,
        expiresAt: res.expiresAt,
        ttlMs: res.ttlMs,
      });
      setNowMs(Date.now());
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setSession(null);
      sessionIdRef.current = null;
      setErrorText(err instanceof Error ? err.message : '生成手机授权二维码失败');
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void generateSession();
    return () => {
      mountedRef.current = false;
      const activeId = sessionIdRef.current;
      if (activeId && !consumedRef.current) {
        void onCancelRef.current(activeId);
      }
    };
  }, [generateSession]);

  useEffect(() => {
    if (!session || isConsumed) {
      return undefined;
    }
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 500);
    return () => window.clearInterval(timer);
  }, [isConsumed, session]);

  const remainingMs = session ? Math.max(0, session.expiresAt - nowMs) : 0;
  const remainingSec = Math.ceil(remainingMs / 1000);
  const expired = Boolean(session && !isConsumed && remainingMs <= 0);
  const progressPct =
    session && session.ttlMs > 0
      ? Math.max(0, Math.min(100, Math.round((remainingMs / session.ttlMs) * 100)))
      : 0;

  const qrMatrix = useMemo(() => {
    if (!session || expired || isConsumed) return null;
    try {
      return encodeQrMatrix(session.qrUri);
    } catch {
      return null;
    }
  }, [expired, isConsumed, session]);

  const handleClose = useCallback(() => {
    const activeId = sessionIdRef.current;
    if (activeId && !consumedRef.current) {
      void onCancelRef.current(activeId);
      sessionIdRef.current = null;
    }
    onClose();
  }, [onClose]);

  return (
    <SpacefoldModal
      onClose={handleClose}
      title="扫码授权手机免密解锁"
      subtitle="60 秒阅后即焚 · 仅限已配对设备 · 零明文落盘"
      maxWidthClass="max-w-md"
      footer={
        <>
          {!isConsumed ? (
            <SpacefoldButton
              variant="secondary"
              size="sm"
              icon="orbitalSync"
              data-testid="vault-handoff-regenerate-btn"
              disabled={loading}
              onClick={() => void generateSession()}
            >
              {expired ? '重新生成二维码' : '刷新二维码'}
            </SpacefoldButton>
          ) : null}
          <SpacefoldButton
            variant={isConsumed ? 'primary' : 'ghost'}
            size="sm"
            onClick={handleClose}
          >
            {isConsumed ? '完成' : '取消并作废'}
          </SpacefoldButton>
        </>
      }
    >
      <div className="space-y-4">
        {loading ? (
          <div className="flex flex-col items-center justify-center gap-3 py-8 text-xs text-sf-muted">
            <CosmicIcon glyph="orbitalSync" size={24} className="text-sf-accent" />
            <span>正在生成一次性临时加密授权码…</span>
          </div>
        ) : errorText ? (
          <div
            role="alert"
            className="rounded-xl border border-sf-crimson-border bg-sf-crimson-soft px-3.5 py-3 text-xs text-sf-crimson"
          >
            {errorText}
          </div>
        ) : isConsumed ? (
          <div
            data-testid="vault-handoff-consumed-state"
            className="flex flex-col items-center gap-3 rounded-2xl border border-sf-emerald-border bg-sf-emerald-soft px-4 py-6 text-center"
          >
            <div className="flex h-11 w-11 items-center justify-center rounded-full bg-sf-emerald/20 text-sf-emerald">
              <CosmicIcon glyph="checkMark" size={22} />
            </div>
            <div className="space-y-1">
              <p className="text-sm font-semibold text-sf-text">手机已完成扫码解锁</p>
              <p className="text-xs leading-relaxed text-sf-muted">
                一次性加密会话已立即从 Mac 内存销毁，刚才的二维码已彻底作废。
              </p>
            </div>
          </div>
        ) : expired ? (
          <div
            data-testid="vault-handoff-expired-state"
            className="flex flex-col items-center gap-3 rounded-2xl border border-sf-amber-border bg-sf-amber-soft px-4 py-6 text-center"
          >
            <CosmicIcon glyph="snoozeClock" size={24} className="text-sf-amber" />
            <div className="space-y-1">
              <p className="text-sm font-semibold text-sf-text">授权二维码已过期</p>
              <p className="text-xs text-sf-muted">
                临时加密会话已自动清零失效，点击下方「重新生成二维码」即可再扫。
              </p>
            </div>
          </div>
        ) : qrMatrix ? (
          <>
            <div className="flex flex-col items-center gap-3">
              <div
                data-testid="vault-mobile-handoff-qr"
                className="rounded-2xl border border-[var(--sf-border)] bg-white p-3.5 shadow-sm"
              >
                <svg
                  viewBox={`0 0 ${qrMatrix.size + 8} ${qrMatrix.size + 8}`}
                  className="h-52 w-52"
                  role="img"
                  aria-label="Spacefold 手机免密解锁一次性二维码"
                >
                  <rect width={qrMatrix.size + 8} height={qrMatrix.size + 8} fill="#ffffff" />
                  <path d={qrMatrixToSvgPath(qrMatrix, 4)} fill="#0b0d14" />
                </svg>
              </div>
              <div className="w-full space-y-1.5">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-sf-muted">有效倒计时（扫码一次即刻销毁）</span>
                  <span className="font-mono font-semibold text-sf-text">{remainingSec}s</span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-sf-recessed">
                  <div
                    className="h-full rounded-full bg-sf-emerald transition-all duration-300"
                    style={{ width: `${progressPct}%` }}
                  />
                </div>
              </div>
            </div>

            <div className="space-y-1.5 rounded-xl border border-[var(--sf-border)] bg-sf-recessed px-3.5 py-2.5 text-[11.5px] leading-relaxed text-sf-muted">
              <p className="font-medium text-sf-text">手机端操作步骤：</p>
              <p>1. 打开 Android 端 Spacefold → 底部「密码库」页；</p>
              <p>2. 点击「扫 Mac 码免密解锁」对准此二维码；</p>
              <p>3. 自动拉取并解锁后，顺手验证指纹即可永久免输主密码。</p>
            </div>
          </>
        ) : null}
      </div>
    </SpacefoldModal>
  );
}
