import { useState, type FormEvent, type ReactElement } from 'react';
import {
  VAULT_MIN_MASTER_PASSWORD_LENGTH,
  type VaultEntryPayload,
} from '../../../shared/types';
import { CosmicIcon, SpacefoldButton, SpacefoldModal, StatusPill } from '../../components/ui';
import { evaluatePasswordStrength } from './vault-ui-utils';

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
