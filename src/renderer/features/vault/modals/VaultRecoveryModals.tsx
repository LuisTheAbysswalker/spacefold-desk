import { useMemo, useState, type FormEvent, type ReactElement } from 'react';
import {
  VAULT_MIN_MASTER_PASSWORD_LENGTH,
  normalizeVaultRecoveryKey,
  type VaultBeginRecoveryTotpResult,
  type VaultGenerateRecoveryKeyResult,
  type VaultResetWithTouchIdInput,
  type VaultResetWithTouchIdResult,
  type VaultStatusResult,
  type VaultStatusSnapshot,
} from '../../../../shared/types';
import {
  CosmicIcon,
  SpacefoldButton,
  SpacefoldModal,
  StatusPill,
} from '../../../components/ui';
import {
  VaultEmergencyKitCard,
  VaultQrCodeBox,
  type EmergencyKitData,
} from '../vault-primitives';
import {
  evaluatePasswordStrength,
  formatVaultUpdatedTime,
  generatePassphrase,
  generateStrongPassword,
} from '../vault-ui-utils';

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
