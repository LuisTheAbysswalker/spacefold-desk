import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type DragEvent,
  type FormEvent,
  type ReactElement,
} from 'react';
import {
  formatTotpCode,
  parseOtpAuthUri,
  type VaultEntryPayload,
  type VaultTotpAlgorithm,
  type VaultTotpConfig,
  type VaultUpsertEntryInput,
} from '../../../shared/types';
import {
  CosmicIcon,
  SpacefoldButton,
  SpacefoldModal,
  SpacefoldSelect,
  StatusPill,
} from '../../components/ui';
import {
  decodeTotpFromImageBlob,
  type DecodeQrImageResult,
} from './qr-image-decoder';
import { TotpCountdownRing } from './VaultTotpAuthenticatorView';
import { safeGenerateTotpCode } from './vault-ui-utils';

export interface VaultQuickTotpModalProps {
  readonly existingEntries: readonly VaultEntryPayload[];
  readonly busy: boolean;
  readonly onSubmit: (input: VaultUpsertEntryInput) => Promise<boolean>;
  readonly onClose: () => void;
  readonly decodeImageOverride?: (blob: Blob) => Promise<DecodeQrImageResult>;
}

export function VaultQuickTotpModal({
  existingEntries,
  busy,
  onSubmit,
  onClose,
  decodeImageOverride,
}: VaultQuickTotpModalProps): ReactElement {
  const [secretInput, setSecretInput] = useState<string>('');
  const [title, setTitle] = useState<string>('');
  const [account, setAccount] = useState<string>('');
  const [issuer, setIssuer] = useState<string>('');
  const [digits, setDigits] = useState<6 | 8>(6);
  const [period, setPeriod] = useState<number>(30);
  const [algorithm, setAlgorithm] = useState<VaultTotpAlgorithm>('SHA1');
  const [favorite, setFavorite] = useState<boolean>(false);
  const [attachEntryId, setAttachEntryId] = useState<string>('');
  const [showAdvanced, setShowAdvanced] = useState<boolean>(false);
  const [decodingQr, setDecodingQr] = useState<boolean>(false);
  const [dragActive, setDragActive] = useState<boolean>(false);
  const [qrStatusNote, setQrStatusNote] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const decodeImage = decodeImageOverride ?? decodeTotpFromImageBlob;

  const attachableEntries = useMemo(
    () => existingEntries.filter((entry) => entry.totp === null),
    [existingEntries],
  );

  const selectedAttachEntry = useMemo(
    () => existingEntries.find((entry) => entry.id === attachEntryId) ?? null,
    [attachEntryId, existingEntries],
  );

  const totpDraftState = useMemo(() => {
    const trimmed = secretInput.trim();
    if (trimmed.length === 0) {
      return { state: 'empty' as const };
    }
    const parsed = parseOtpAuthUri(trimmed);
    if (!parsed.ok) {
      return { state: 'invalid' as const, message: parsed.message };
    }
    const effectiveConfig: VaultTotpConfig = {
      secret: parsed.config.secret,
      issuer: issuer.trim() || parsed.config.issuer,
      account: account.trim() || parsed.config.account,
      digits,
      period,
      algorithm,
    };
    return { state: 'valid' as const, config: effectiveConfig };
  }, [account, algorithm, digits, issuer, period, secretInput]);

  useEffect(() => {
    if (totpDraftState.state !== 'valid') {
      return undefined;
    }
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 500);
    return () => window.clearInterval(timer);
  }, [totpDraftState.state]);

  const livePreview = useMemo(() => {
    if (totpDraftState.state !== 'valid') return null;
    return safeGenerateTotpCode(totpDraftState.config, nowMs);
  }, [nowMs, totpDraftState]);

  const applyParsedSecret = useCallback(
    (rawValue: string, sourceNote?: string): void => {
      setSecretInput(rawValue);
      setFormError(null);
      if (sourceNote) {
        setQrStatusNote(sourceNote);
      }
      const trimmed = rawValue.trim();
      if (trimmed.toLowerCase().startsWith('otpauth://')) {
        const parsed = parseOtpAuthUri(trimmed);
        if (parsed.ok) {
          setIssuer(parsed.config.issuer);
          setAccount(parsed.config.account);
          setDigits(parsed.config.digits);
          setPeriod(parsed.config.period);
          setAlgorithm(parsed.config.algorithm);
          setTitle((prev) => {
            if (prev.trim().length > 0) return prev;
            if (parsed.config.issuer) return parsed.config.issuer;
            if (parsed.config.account) return parsed.config.account;
            return prev;
          });
        }
      }
    },
    [],
  );

  const handleImageBlob = useCallback(
    async (blob: Blob): Promise<void> => {
      if (decodingQr || busy) return;
      setDecodingQr(true);
      setFormError(null);
      setQrStatusNote(null);
      try {
        const res = await decodeImage(blob);
        if (!res.ok) {
          setFormError(res.message);
          return;
        }
        applyParsedSecret(
          res.rawText,
          res.config.issuer
            ? `已从二维码识别 ${res.config.issuer}${res.config.account ? ` · ${res.config.account}` : ''}`
            : '已成功识别 2FA 二维码',
        );
      } finally {
        setDecodingQr(false);
      }
    },
    [applyParsedSecret, busy, decodeImage, decodingQr],
  );

  // Listen for Cmd+V screenshot image paste anywhere inside this modal
  useEffect(() => {
    const onPaste = (event: ClipboardEvent): void => {
      const items = event.clipboardData?.items;
      if (!items) return;
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        if (item && item.type.toLowerCase().startsWith('image/')) {
          const file = item.getAsFile();
          if (file) {
            event.preventDefault();
            void handleImageBlob(file);
            return;
          }
        }
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [handleImageBlob]);

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (file) {
      void handleImageBlob(file);
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault();
    setDragActive(false);
    const file = event.dataTransfer.files?.[0];
    if (file) {
      void handleImageBlob(file);
    }
  };

  const handleSubmit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (busy || decodingQr) return;

    if (totpDraftState.state !== 'valid') {
      setFormError(
        totpDraftState.state === 'invalid'
          ? totpDraftState.message
          : '请粘贴二维码截图、导入图片，或输入 otpauth:// / Base32 密钥',
      );
      return;
    }

    if (period < 15 || period > 120) {
      setShowAdvanced(true);
      setFormError('TOTP 周期须在 15–120 秒之间');
      return;
    }

    if (selectedAttachEntry) {
      setFormError(null);
      const ok = await onSubmit({
        id: selectedAttachEntry.id,
        title: selectedAttachEntry.title,
        category: selectedAttachEntry.category,
        username: selectedAttachEntry.username || account.trim(),
        password: selectedAttachEntry.password,
        peerIds: [...selectedAttachEntry.peerIds],
        peerHosts: [...selectedAttachEntry.peerHosts],
        urls: [...selectedAttachEntry.urls],
        appPackages: [...selectedAttachEntry.appPackages],
        totp: totpDraftState.config,
        customFields: [...selectedAttachEntry.customFields],
        tags: [...selectedAttachEntry.tags],
        favorite: selectedAttachEntry.favorite || favorite,
        notes: selectedAttachEntry.notes,
        autoSubmit: selectedAttachEntry.autoSubmit,
      });
      if (ok) onClose();
      return;
    }

    const resolvedTitle =
      title.trim() || totpDraftState.config.issuer || totpDraftState.config.account;
    if (resolvedTitle.length === 0) {
      setFormError('请输入服务名称（例如：GitHub / AWS / Cloudflare）');
      return;
    }

    setFormError(null);
    const ok = await onSubmit({
      title: resolvedTitle,
      category: 'web_app',
      username: account.trim() || totpDraftState.config.account,
      password: '',
      peerIds: [],
      peerHosts: [],
      urls: [],
      appPackages: [],
      totp: {
        ...totpDraftState.config,
        issuer: totpDraftState.config.issuer || resolvedTitle,
      },
      customFields: [],
      tags: [],
      favorite,
      notes: '',
      autoSubmit: false,
    });
    if (ok) onClose();
  };

  return (
    <SpacefoldModal
      title="绑定 2FA 动态码"
      subtitle="免填密码 · 支持 ⌘V 粘贴二维码截图、导入图片或输入密钥，全端 E2EE 同步"
      onClose={onClose}
      busy={busy}
      maxWidthClass="max-w-lg"
      footer={
        <>
          <SpacefoldButton variant="ghost" size="sm" disabled={busy} onClick={onClose}>
            取消
          </SpacefoldButton>
          <SpacefoldButton
            variant="primary"
            size="sm"
            loading={busy}
            disabled={decodingQr || totpDraftState.state !== 'valid'}
            type="submit"
            form="vault-quick-totp-form"
            data-testid="vault-quick-totp-submit"
          >
            {selectedAttachEntry ? '绑定到所选凭据' : '加密保存动态码'}
          </SpacefoldButton>
        </>
      }
    >
      <form
        id="vault-quick-totp-form"
        onSubmit={(e) => void handleSubmit(e)}
        className="space-y-3.5"
      >
        {formError ? (
          <div
            role="alert"
            className="flex items-center gap-2 rounded-xl border border-sf-crimson/25 bg-[var(--sf-crimson-soft)] px-3 py-2 text-xs text-sf-crimson"
          >
            <CosmicIcon glyph="warning" size={14} className="shrink-0" />
            <span>{formError}</span>
          </div>
        ) : null}

        {/* 1. QR Screenshot Paste / Upload Dropzone */}
        <div
          data-testid="vault-totp-qr-dropzone"
          onDragOver={(e) => {
            e.preventDefault();
            setDragActive(true);
          }}
          onDragLeave={() => setDragActive(false)}
          onDrop={handleDrop}
          className={`flex flex-col items-center justify-center gap-2 rounded-2xl border border-dashed px-4 py-4 text-center transition-colors ${
            dragActive
              ? 'border-sf-emerald bg-sf-emerald/[0.08]'
              : 'border-[var(--sf-border-strong)] bg-sf-recessed'
          }`}
        >
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            data-testid="vault-totp-qr-file-input"
            onChange={handleFileChange}
            className="hidden"
          />
          <div className="flex items-center gap-2 text-xs font-medium text-sf-text">
            <CosmicIcon glyph="quantumKey" size={15} />
            <span>
              {decodingQr
                ? '正在本地离线识别二维码…'
                : '按 ⌘V 直接粘贴二维码截图，或拖入 / 选择图片'}
            </span>
          </div>
          <p className="text-[11px] text-sf-muted">
            推荐快捷键 ⌘⇧⌃4 截取网页 2FA 二维码后直接按 ⌘V · 全程本地离线解码
          </p>
          <SpacefoldButton
            variant="secondary"
            size="xs"
            icon="fileUpload"
            disabled={busy || decodingQr}
            onClick={() => fileInputRef.current?.click()}
          >
            选择二维码图片
          </SpacefoldButton>
          {qrStatusNote ? (
            <StatusPill tone="emerald" indicator="dot" size="sm">
              {qrStatusNote}
            </StatusPill>
          ) : null}
        </div>

        {/* 2. Secret / otpauth URI input */}
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <label
              htmlFor="vault-quick-totp-secret"
              className="text-xs font-medium text-sf-text"
            >
              密钥或 otpauth:// 链接
            </label>
            {secretInput.trim().length > 0 ? (
              <button
                type="button"
                className="text-[11px] text-sf-muted hover:text-sf-text"
                onClick={() => {
                  setSecretInput('');
                  setQrStatusNote(null);
                  setFormError(null);
                }}
              >
                清空
              </button>
            ) : null}
          </div>
          <input
            id="vault-quick-totp-secret"
            data-testid="vault-totp-quick-secret-input"
            type="text"
            value={secretInput}
            onChange={(e) => applyParsedSecret(e.target.value)}
            disabled={busy}
            placeholder="粘贴 otpauth://totp/... 或 Base32 密钥（如 JBSWY3DPEHPK3PXP）"
            className="sf-input w-full rounded-xl px-3 py-2 font-mono text-xs"
          />
        </div>

        {/* 3. Live Authy Preview Card */}
        {livePreview ? (
          <div
            data-testid="vault-quick-totp-preview"
            className="flex items-center justify-between gap-3 rounded-2xl border border-sf-emerald/35 bg-sf-elevated px-4 py-3"
          >
            <div className="space-y-1">
              <div className="flex items-center gap-2">
                <StatusPill tone="emerald" indicator="pulse" size="sm">
                  实时预览
                </StatusPill>
                <span className="font-mono text-[10.5px] text-sf-muted">
                  {digits}位 · {period}s · {algorithm}
                </span>
              </div>
              <div className="font-mono text-[24px] font-bold tracking-[0.14em] text-sf-text sf-tabular">
                {formatTotpCode(livePreview.code)}
              </div>
              <div className="font-mono text-[10.5px] text-sf-muted sf-tabular">
                下期 {formatTotpCode(livePreview.nextCode)}
              </div>
            </div>
            <TotpCountdownRing
              remainingSeconds={livePreview.remainingSeconds}
              period={livePreview.period}
              size={44}
              urgent={livePreview.remainingSeconds <= 5}
            />
          </div>
        ) : null}

        {/* 4. Bind Mode: New Standalone 2FA vs Attach to Existing Credential */}
        {attachableEntries.length > 0 ? (
          <div className="space-y-1.5">
            <label
              htmlFor="vault-quick-totp-attach"
              className="block text-xs font-medium text-sf-text"
            >
              保存方式
            </label>
            <SpacefoldSelect
              id="vault-quick-totp-attach"
              ariaLabel="保存方式"
              value={attachEntryId}
              disabled={busy}
              variant="field"
              align="left"
              options={[
                { value: '', label: '新建独立动态码（免密码）' },
                ...attachableEntries.map((item) => ({
                  value: item.id,
                  label: `关联到已有凭据：${item.title}${item.username ? ` (${item.username})` : ''}`,
                })),
              ]}
              onChange={setAttachEntryId}
            />
          </div>
        ) : null}

        {/* 5. Service Title & Account (when creating standalone 2FA) */}
        {!selectedAttachEntry ? (
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <div className="space-y-1.5">
              <label
                htmlFor="vault-quick-totp-title"
                className="block text-xs font-medium text-sf-text"
              >
                服务名称
              </label>
              <input
                id="vault-quick-totp-title"
                data-testid="vault-totp-quick-title-input"
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                maxLength={120}
                disabled={busy}
                placeholder="例如：GitHub / AWS / Google"
                className="sf-input w-full rounded-xl px-3 py-2 text-xs"
              />
            </div>
            <div className="space-y-1.5">
              <label
                htmlFor="vault-quick-totp-account"
                className="block text-xs font-medium text-sf-text"
              >
                账号 / 邮箱（可选）
              </label>
              <input
                id="vault-quick-totp-account"
                data-testid="vault-totp-quick-account-input"
                type="text"
                value={account}
                onChange={(e) => setAccount(e.target.value)}
                maxLength={256}
                disabled={busy}
                placeholder="例如：lu@example.com"
                className="sf-input w-full rounded-xl px-3 py-2 text-xs"
              />
            </div>
          </div>
        ) : null}

        <div className="flex items-center justify-between pt-0.5">
          <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-sf-text">
            <input
              type="checkbox"
              checked={favorite}
              disabled={busy}
              onChange={(e) => setFavorite(e.target.checked)}
              className="h-3.5 w-3.5 accent-current"
            />
            <span>置顶收藏</span>
          </label>

          <button
            type="button"
            className="text-[11px] text-sf-muted hover:text-sf-text"
            onClick={() => setShowAdvanced((prev) => !prev)}
          >
            {showAdvanced ? '收起高级参数' : '高级参数（位数 / 周期 / 算法）'}
          </button>
        </div>

        {showAdvanced ? (
          <div className="grid grid-cols-3 gap-2 rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed p-2.5">
            <div className="space-y-1">
              <span className="block text-[10.5px] text-sf-muted">位数</span>
              <SpacefoldSelect
                ariaLabel="快速绑定 TOTP 位数"
                value={String(digits) as '6' | '8'}
                disabled={busy}
                variant="field"
                size="sm"
                align="left"
                menuMinWidth={100}
                options={[
                  { value: '6', label: '6 位' },
                  { value: '8', label: '8 位' },
                ]}
                onChange={(val) => setDigits(val === '8' ? 8 : 6)}
                className="font-mono"
              />
            </div>
            <label className="space-y-1">
              <span className="block text-[10.5px] text-sf-muted">周期（秒）</span>
              <input
                type="number"
                aria-label="快速绑定 TOTP 周期"
                min={15}
                max={120}
                value={period}
                disabled={busy}
                onChange={(e) =>
                  setPeriod(Math.max(15, Math.min(120, Number(e.target.value) || 30)))
                }
                className="sf-input w-full rounded-lg px-2 py-1 font-mono text-[11px]"
              />
            </label>
            <div className="space-y-1">
              <span className="block text-[10.5px] text-sf-muted">算法</span>
              <SpacefoldSelect
                ariaLabel="快速绑定 TOTP 算法"
                value={algorithm}
                disabled={busy}
                variant="field"
                size="sm"
                align="right"
                menuMinWidth={112}
                options={[
                  { value: 'SHA1', label: 'SHA1' },
                  { value: 'SHA256', label: 'SHA256' },
                  { value: 'SHA512', label: 'SHA512' },
                ]}
                onChange={(val) => setAlgorithm(val)}
                className="font-mono"
              />
            </div>
          </div>
        ) : null}
      </form>
    </SpacefoldModal>
  );
}
