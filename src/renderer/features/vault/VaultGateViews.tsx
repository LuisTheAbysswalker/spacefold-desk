import { useEffect, useState, type FormEvent, type ReactElement } from 'react';
import {
  VAULT_MIN_MASTER_PASSWORD_LENGTH,
  type VaultStatusSnapshot,
} from '../../../shared/types';
import { CosmicIcon, GlassCard, SpacefoldButton } from '../../components/ui';
import { VaultStrengthMeter } from './vault-primitives';
import {
  formatVaultUpdatedTime,
  generatePassphrase,
  generateStrongPassword,
} from './vault-ui-utils';

export interface VaultUninitializedViewProps {
  readonly status: VaultStatusSnapshot;
  readonly busy: boolean;
  readonly actionError: string | null;
  readonly onClearActionError: () => void;
  readonly onSetActionError: (message: string) => void;
  readonly onCreateVault: (masterPassword: string, enableTouchId: boolean) => Promise<boolean>;
  readonly onSaveMasterPasswordToMacPasswords: (password: string) => Promise<void>;
  readonly onImportEncrypted: () => Promise<void>;
  readonly onOpenGitSyncModal: () => void;
}

export function VaultUninitializedView({
  status,
  busy,
  actionError,
  onClearActionError,
  onSetActionError,
  onCreateVault,
  onSaveMasterPasswordToMacPasswords,
  onImportEncrypted,
  onOpenGitSyncModal,
}: VaultUninitializedViewProps): ReactElement {
  const [setupPassword, setSetupPassword] = useState<string>('');
  const [setupConfirmPassword, setSetupConfirmPassword] = useState<string>('');
  const [setupShowPassword, setSetupShowPassword] = useState<boolean>(false);
  const [setupEnableTouchId, setSetupEnableTouchId] = useState<boolean>(
    () => status.touchIdAvailable,
  );
  const [setupTouchIdTouched, setSetupTouchIdTouched] = useState<boolean>(false);

  useEffect(() => {
    if (!setupTouchIdTouched) {
      setSetupEnableTouchId(status.touchIdAvailable);
    }
  }, [setupTouchIdTouched, status.touchIdAvailable]);

  const handleSubmit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (setupPassword.length < VAULT_MIN_MASTER_PASSWORD_LENGTH) {
      onSetActionError(`主密码至少需要 ${VAULT_MIN_MASTER_PASSWORD_LENGTH} 位字符`);
      return;
    }
    if (setupPassword !== setupConfirmPassword) {
      onSetActionError('两次输入的主密码不一致');
      return;
    }
    const ok = await onCreateVault(
      setupPassword,
      Boolean(status.touchIdAvailable && setupEnableTouchId),
    );
    if (ok) {
      setSetupPassword('');
      setSetupConfirmPassword('');
      setSetupShowPassword(false);
    }
  };

  return (
    <div className="flex flex-1 min-h-0 overflow-hidden">
      <div className="flex flex-[58] flex-col justify-center overflow-y-auto px-8 py-8">
        <div className="w-full max-w-lg space-y-5">
          <div>
            <h3 className="text-base font-semibold tracking-tight text-sf-text">
              初始化统一加密密码库
            </h3>
            <p className="mt-1 text-xs leading-relaxed text-sf-muted">
              设置一条独立主密码，用于派生本地 256 位 AES-GCM 主密钥。磁盘文件与 Tailnet
              移动端同步全程仅传输密文，Spacefold 无法找回忘记的主密码。
            </p>
          </div>

          {actionError ? (
            <div
              role="alert"
              className="flex items-center gap-2 rounded-xl border border-sf-crimson/25 bg-[var(--sf-crimson-soft)] px-3.5 py-2.5 text-xs text-sf-crimson"
            >
              <CosmicIcon glyph="warning" size={14} className="shrink-0" />
              <span>{actionError}</span>
            </div>
          ) : null}

          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
            <div className="space-y-1.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label
                  htmlFor="vault-setup-password"
                  className="block text-xs font-medium text-sf-text"
                >
                  主密码（至少 {VAULT_MIN_MASTER_PASSWORD_LENGTH} 位）
                </label>
                <div className="flex items-center gap-1.5">
                  <SpacefoldButton
                    variant="secondary"
                    size="xs"
                    icon="quantumKey"
                    data-testid="vault-setup-generate-btn"
                    disabled={busy}
                    onClick={() => {
                      const generated = generateStrongPassword(20);
                      setSetupPassword(generated);
                      setSetupConfirmPassword(generated);
                      setSetupShowPassword(true);
                      onClearActionError();
                    }}
                  >
                    生成强主密码
                  </SpacefoldButton>
                  <SpacefoldButton
                    variant="secondary"
                    size="xs"
                    icon="sparkle"
                    data-testid="vault-setup-passphrase-btn"
                    disabled={busy}
                    onClick={() => {
                      const generated = generatePassphrase(5);
                      setSetupPassword(generated);
                      setSetupConfirmPassword(generated);
                      setSetupShowPassword(true);
                      onClearActionError();
                    }}
                    title="生成 5 个常见英文词 + 数字组成的高熵易记词组，方便手机键盘手动输入"
                  >
                    易记词组
                  </SpacefoldButton>
                  <SpacefoldButton
                    variant="ghost"
                    size="xs"
                    icon="holoCopy"
                    data-testid="vault-setup-save-mac-passwords-btn"
                    disabled={busy || setupPassword.length < VAULT_MIN_MASTER_PASSWORD_LENGTH}
                    onClick={() => void onSaveMasterPasswordToMacPasswords(setupPassword)}
                    title="复制主密码（60s 自动清空）并打开 Apple「密码」App 保存至 iCloud"
                  >
                    存到 Mac 密码
                  </SpacefoldButton>
                </div>
              </div>
              <div className="relative">
                <input
                  id="vault-setup-password"
                  type={setupShowPassword ? 'text' : 'password'}
                  value={setupPassword}
                  onChange={(e) => {
                    setSetupPassword(e.target.value);
                    onClearActionError();
                  }}
                  placeholder="输入或点击右上生成高强度主密码"
                  disabled={busy}
                  autoComplete="new-password"
                  className={`sf-input w-full rounded-xl py-2.5 pl-3.5 pr-14 text-xs ${
                    setupShowPassword ? 'font-mono tracking-wide' : ''
                  }`}
                />
                <button
                  type="button"
                  aria-label={setupShowPassword ? '隐藏主密码' : '显示主密码'}
                  disabled={busy}
                  onClick={() => setSetupShowPassword((prev) => !prev)}
                  className="absolute right-2 top-1/2 -translate-y-1/2 rounded-lg px-2 py-1 text-[11px] font-medium text-sf-muted transition-colors hover:bg-sf-surface hover:text-sf-text disabled:opacity-50"
                >
                  {setupShowPassword ? '隐藏' : '显示'}
                </button>
              </div>
              <VaultStrengthMeter password={setupPassword} />
              {setupPassword.length >= VAULT_MIN_MASTER_PASSWORD_LENGTH ? (
                <p className="text-[11px] leading-relaxed text-sf-muted">
                  建议点击「存到 Mac 密码」，系统会复制主密码（60 秒自动清空）并打开 Apple
                  「密码」App，按 <span className="font-mono text-sf-text">⌘N</span> 新建后{' '}
                  <span className="font-mono text-sf-text">⌘V</span> 粘贴即可安全同步至 iCloud。
                </p>
              ) : null}
            </div>

            <div className="space-y-1.5">
              <label
                htmlFor="vault-setup-confirm"
                className="block text-xs font-medium text-sf-text"
              >
                确认主密码
              </label>
              <input
                id="vault-setup-confirm"
                type={setupShowPassword ? 'text' : 'password'}
                value={setupConfirmPassword}
                onChange={(e) => {
                  setSetupConfirmPassword(e.target.value);
                  onClearActionError();
                }}
                placeholder="再次输入主密码"
                disabled={busy}
                autoComplete="new-password"
                className={`sf-input w-full rounded-xl px-3.5 py-2.5 text-xs ${
                  setupShowPassword ? 'font-mono tracking-wide' : ''
                }`}
              />
            </div>

            <label
              className={`flex items-center justify-between gap-3 rounded-xl border border-[var(--sf-border)] bg-sf-recessed px-3.5 py-3 ${
                status.touchIdAvailable ? 'cursor-pointer' : 'opacity-60'
              }`}
            >
              <div className="min-w-0">
                <p className="text-xs font-medium text-sf-text">启用 macOS Touch ID 快捷解锁</p>
                <p className="mt-0.5 text-[11px] text-sf-muted">
                  {status.touchIdAvailable
                    ? '经系统安全钥匙串（safeStorage）封存派生密钥，支持一键指纹解锁'
                    : '当前环境不支持 Touch ID 或系统安全钥匙串不可用，将仅使用主密码解锁'}
                </p>
              </div>
              <input
                type="checkbox"
                checked={status.touchIdAvailable && setupEnableTouchId}
                disabled={busy || !status.touchIdAvailable}
                onChange={(e) => {
                  setSetupTouchIdTouched(true);
                  setSetupEnableTouchId(e.target.checked);
                }}
                className="h-4 w-4 shrink-0 accent-current"
              />
            </label>

            <div className="flex flex-wrap items-center gap-2.5 pt-1">
              <SpacefoldButton
                variant="primary"
                size="md"
                icon="keyVault"
                loading={busy}
                type="submit"
              >
                创建加密密码库
              </SpacefoldButton>
              <SpacefoldButton
                variant="secondary"
                size="md"
                icon="fileUpload"
                disabled={busy}
                onClick={() => void onImportEncrypted()}
              >
                从 .sfvault 恢复
              </SpacefoldButton>
              <SpacefoldButton
                variant="secondary"
                size="md"
                icon="orbitalSync"
                data-testid="vault-git-recover-btn"
                disabled={busy}
                onClick={onOpenGitSyncModal}
              >
                从私有 Git 仓库恢复
              </SpacefoldButton>
            </div>
          </form>
        </div>
      </div>

      <aside className="flex flex-[42] flex-col justify-center border-l border-[var(--sf-border-subtle)] bg-sf-recessed px-8 py-8">
        <div className="space-y-4">
          <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-sf-muted">
            零信任端到端安全模型
          </p>
          <GlassCard variant="recessed" padding="md" className="space-y-2.5">
            <div className="flex items-start gap-2.5">
              <CosmicIcon glyph="daemonShield" size={16} className="mt-0.5 shrink-0 text-sf-text" />
              <div>
                <p className="text-xs font-medium text-sf-text">磁盘与网络全程密文</p>
                <p className="mt-0.5 text-[11px] leading-relaxed text-sf-muted">
                  每条凭据绑定 vaultId / keyEpoch / entryId AAD 与独立 12 字节随机 IV；删除条目即刻擦除密文写入墓碑。
                </p>
              </div>
            </div>
          </GlassCard>
          <GlassCard variant="recessed" padding="md" className="space-y-2.5">
            <div className="flex items-start gap-2.5">
              <CosmicIcon glyph="deviceMobile" size={16} className="mt-0.5 shrink-0 text-sf-text" />
              <div>
                <p className="text-xs font-medium text-sf-text">移动端远控锁屏直输</p>
                <p className="mt-0.5 text-[11px] leading-relaxed text-sf-muted">
                  通过 Tailnet 伴侣自动执行密文 LWW 合并，无需桌面解锁即可同步；手机端逐字注入纯键盘事件，绝不碰剪贴板。
                </p>
              </div>
            </div>
          </GlassCard>
          <GlassCard variant="recessed" padding="md" className="space-y-2.5">
            <div className="flex items-start gap-2.5">
              <CosmicIcon glyph="snoozeClock" size={16} className="mt-0.5 shrink-0 text-sf-text" />
              <div>
                <p className="text-xs font-medium text-sf-text">自动上锁与内存清零</p>
                <p className="mt-0.5 text-[11px] leading-relaxed text-sf-muted">
                  空闲 5 分钟自动上锁并执行 Buffer.fill(0) 抹除主密钥；桌面复制密码 30 秒后自动清空剪贴板且绝不外泄至伴侣同步。
                </p>
              </div>
            </div>
          </GlassCard>
        </div>
      </aside>
    </div>
  );
}

export interface VaultLockedViewProps {
  readonly status: VaultStatusSnapshot;
  readonly busy: boolean;
  readonly actionError: string | null;
  readonly onClearActionError: () => void;
  readonly onSetActionError: (message: string) => void;
  readonly onUnlockWithPassword: (password: string) => Promise<boolean>;
  readonly onUnlockWithTouchId: () => Promise<boolean>;
  readonly onOpenForgotPassword: () => void;
}

export function VaultLockedView({
  status,
  busy,
  actionError,
  onClearActionError,
  onSetActionError,
  onUnlockWithPassword,
  onUnlockWithTouchId,
  onOpenForgotPassword,
}: VaultLockedViewProps): ReactElement {
  const [unlockPassword, setUnlockPassword] = useState<string>('');

  const handleSubmit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (unlockPassword.length === 0) {
      onSetActionError('请输入主密码');
      return;
    }
    const ok = await onUnlockWithPassword(unlockPassword);
    if (ok) {
      setUnlockPassword('');
    }
  };

  const handleTouchIdClick = async (): Promise<void> => {
    const ok = await onUnlockWithTouchId();
    if (ok) {
      setUnlockPassword('');
    }
  };

  return (
    <div className="flex flex-1 min-h-0 overflow-hidden">
      <div className="flex flex-[58] flex-col justify-center overflow-y-auto px-8 py-8">
        <div className="w-full max-w-md space-y-5">
          <div>
            <h3 className="text-base font-semibold tracking-tight text-sf-text">
              解锁 Spacefold 密码库
            </h3>
            <p className="mt-1 text-xs leading-relaxed text-sf-muted">
              当前共保存 {status.entryCount} 条加密凭据。解锁后将在{' '}
              {Math.round(status.autoLockSeconds / 60)} 分钟无操作后自动上锁。
            </p>
          </div>

          {actionError ? (
            <div
              role="alert"
              className="flex items-center gap-2 rounded-xl border border-sf-crimson/25 bg-[var(--sf-crimson-soft)] px-3.5 py-2.5 text-xs text-sf-crimson"
            >
              <CosmicIcon glyph="warning" size={14} className="shrink-0" />
              <span>{actionError}</span>
            </div>
          ) : null}

          {status.touchIdAvailable && status.biometricSealed ? (
            <div className="space-y-2 rounded-xl border border-[var(--sf-border-strong)] bg-sf-elevated p-4">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <p className="text-xs font-semibold text-sf-text">Touch ID 快捷解锁</p>
                  <p className="mt-0.5 text-[11px] text-sf-muted">
                    已绑定当前密钥纪元 v{status.keyEpoch}
                  </p>
                </div>
                <SpacefoldButton
                  variant="primary"
                  size="md"
                  icon="quantumKey"
                  loading={busy}
                  onClick={() => void handleTouchIdClick()}
                >
                  使用 Touch ID 解锁
                </SpacefoldButton>
              </div>
            </div>
          ) : null}

          <form onSubmit={(e) => void handleSubmit(e)} className="space-y-3.5">
            <div className="space-y-1.5">
              <label
                htmlFor="vault-unlock-password"
                className="block text-xs font-medium text-sf-text"
              >
                主密码解锁
              </label>
              <input
                id="vault-unlock-password"
                type="password"
                value={unlockPassword}
                onChange={(e) => {
                  setUnlockPassword(e.target.value);
                  onClearActionError();
                }}
                placeholder="输入密码库主密码"
                disabled={busy}
                autoComplete="current-password"
                className="sf-input w-full rounded-xl px-3.5 py-2.5 text-xs"
              />
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <SpacefoldButton
                variant={
                  status.touchIdAvailable && status.biometricSealed ? 'secondary' : 'primary'
                }
                size="md"
                icon="keyVault"
                loading={busy}
                type="submit"
              >
                主密码解锁
              </SpacefoldButton>
              {status.hasRecoveryKey || status.biometricSealed ? (
                <button
                  type="button"
                  data-testid="vault-forgot-password-btn"
                  disabled={busy}
                  onClick={onOpenForgotPassword}
                  className="text-xs font-medium text-sf-muted underline-offset-4 transition-colors hover:text-sf-text hover:underline disabled:opacity-50"
                >
                  忘记主密码？
                </button>
              ) : null}
            </div>
          </form>
        </div>
      </div>

      <aside className="flex flex-[42] flex-col justify-center border-l border-[var(--sf-border-subtle)] bg-sf-recessed px-8 py-8">
        <div className="space-y-3">
          <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-sf-muted">
            加密信封元数据（仅摘要，零明文）
          </p>
          <GlassCard variant="recessed" padding="md" className="space-y-2.5 text-xs">
            <div className="flex items-center justify-between">
              <span className="text-sf-muted">密码库 ID</span>
              <span className="font-mono text-sf-text">
                {status.vaultId ? `${status.vaultId.slice(0, 14)}…` : '—'}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-sf-muted">密钥纪元 / 修订号</span>
              <span className="font-mono sf-tabular text-sf-text">
                v{status.keyEpoch} · rev {status.revision}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-sf-muted">有效凭据数</span>
              <span className="font-mono sf-tabular text-sf-text">{status.entryCount}</span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-sf-muted">最近更新时间</span>
              <span className="font-mono sf-tabular text-sf-text">
                {formatVaultUpdatedTime(status.updatedAt)}
              </span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-sf-muted">Touch ID 封存</span>
              <span className="text-sf-text">{status.biometricSealed ? '已启用' : '未启用'}</span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-sf-muted">应急恢复码</span>
              <span className="text-sf-text">{status.hasRecoveryKey ? '已启用' : '未启用'}</span>
            </div>
            <div className="flex items-center justify-between">
              <span className="text-sf-muted">本机动态码守卫</span>
              <span className="text-sf-text">
                {status.recoveryTotpBound ? '已绑定' : '未绑定'}
              </span>
            </div>
          </GlassCard>
          <p className="text-[11px] leading-relaxed text-sf-muted">
            锁定期间移动端仍可经 Tailnet 伴侣执行加密信封同步与 LWW 合并，无需解锁本机。
          </p>
        </div>
      </aside>
    </div>
  );
}
