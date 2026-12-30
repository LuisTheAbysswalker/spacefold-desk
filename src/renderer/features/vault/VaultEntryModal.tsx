import { useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent, type ReactElement } from 'react';
import {
  formatTotpCode,
  parseOtpAuthUri,
  type PeerCustomConfig,
  type TailscalePeer,
  type VaultCategory,
  type VaultCustomField,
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
import { decodeTotpFromImageBlob } from './qr-image-decoder';
import {
  VAULT_ENTRY_CATEGORY_OPTIONS,
  evaluatePasswordStrength,
  generatePassphrase,
  generateStrongPassword,
  parseDelimitedList,
  resolveVaultPeerLabel,
  safeGenerateTotpCode,
} from './vault-ui-utils';

export interface VaultEntryModalProps {
  readonly entry: VaultEntryPayload | null;
  readonly peers: readonly TailscalePeer[];
  readonly peerConfigs: Readonly<Record<string, PeerCustomConfig>>;
  readonly busy: boolean;
  readonly onSubmit: (input: VaultUpsertEntryInput) => Promise<boolean>;
  readonly onClose: () => void;
}

interface EditableCustomField {
  readonly key: string;
  readonly label: string;
  readonly value: string;
  readonly hidden: boolean;
}

function createInitialCustomFields(fields: readonly VaultCustomField[]): EditableCustomField[] {
  return fields.map((field, idx) => ({
    key: `cf-init-${idx}`,
    label: field.label,
    value: field.value,
    hidden: field.hidden,
  }));
}

function isDeviceCategory(category: VaultCategory): boolean {
  return category === 'system_login' || category === 'sudo' || category === 'ssh';
}

function defaultTitleForDevice(label: string, category: VaultCategory): string {
  switch (category) {
    case 'system_login':
      return `${label} 锁屏密码`;
    case 'sudo':
      return `${label} sudo`;
    case 'ssh':
      return `${label} SSH`;
    default:
      return label;
  }
}

export function VaultEntryModal({
  entry,
  peers,
  peerConfigs,
  busy,
  onSubmit,
  onClose,
}: VaultEntryModalProps): ReactElement {
  const isEditing = entry !== null;
  const [title, setTitle] = useState<string>(entry?.title ?? '');
  const [category, setCategory] = useState<VaultCategory>(entry?.category ?? 'system_login');
  const [favorite, setFavorite] = useState<boolean>(entry?.favorite ?? false);
  const [username, setUsername] = useState<string>(entry?.username ?? '');
  const [password, setPassword] = useState<string>(entry?.password ?? '');
  const [showPassword, setShowPassword] = useState<boolean>(!isEditing);
  const [urlsText, setUrlsText] = useState<string>((entry?.urls ?? []).join('\n'));
  const [appPackagesText, setAppPackagesText] = useState<string>(
    (entry?.appPackages ?? []).join('\n'),
  );
  const [tagsText, setTagsText] = useState<string>((entry?.tags ?? []).join(', '));

  // TOTP 2FA fields
  const [totpInput, setTotpInput] = useState<string>(entry?.totp?.secret ?? '');
  const [totpIssuer, setTotpIssuer] = useState<string>(entry?.totp?.issuer ?? '');
  const [totpAccount, setTotpAccount] = useState<string>(entry?.totp?.account ?? '');
  const [totpDigits, setTotpDigits] = useState<6 | 8>(entry?.totp?.digits ?? 6);
  const [totpPeriod, setTotpPeriod] = useState<number>(entry?.totp?.period ?? 30);
  const [totpAlgorithm, setTotpAlgorithm] = useState<VaultTotpAlgorithm>(
    entry?.totp?.algorithm ?? 'SHA1',
  );
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  // Dynamic Custom Fields
  const [customFields, setCustomFields] = useState<EditableCustomField[]>(() =>
    createInitialCustomFields(entry?.customFields ?? []),
  );
  const [nextFieldSeq, setNextFieldSeq] = useState<number>(entry?.customFields.length ?? 0);

  // Tailnet device binding & behavior
  const [selectedPeerIds, setSelectedPeerIds] = useState<string[]>(entry?.peerIds ?? []);
  const [peerHosts, setPeerHosts] = useState<string[]>(entry?.peerHosts ?? []);
  const [customHostInput, setCustomHostInput] = useState<string>('');
  const [notes, setNotes] = useState<string>(entry?.notes ?? '');
  const [autoSubmit, setAutoSubmit] = useState<boolean>(entry?.autoSubmit ?? true);
  const [formError, setFormError] = useState<string | null>(null);
  const [decodingQr, setDecodingQr] = useState<boolean>(false);
  const totpQrFileRef = useRef<HTMLInputElement | null>(null);

  // Progressive disclosure: expand advanced fields automatically only when
  // editing an entry that already has hidden advanced data populated.
  const [showMoreOptions, setShowMoreOptions] = useState<boolean>(() => {
    if (!entry) return false;
    const deviceCat = isDeviceCategory(entry.category);
    const webCat = entry.category === 'web_app';
    return Boolean(
      entry.tags.length > 0 ||
        entry.customFields.length > 0 ||
        entry.notes.trim().length > 0 ||
        entry.appPackages.length > 0 ||
        (!webCat && entry.urls.length > 0) ||
        (!webCat && entry.totp !== null) ||
        (!deviceCat && (entry.peerIds.length > 0 || entry.peerHosts.length > 0)),
    );
  });

  const strength = evaluatePasswordStrength(password);
  const deviceCat = isDeviceCategory(category);
  const webCat = category === 'web_app';
  const apiCat = category === 'api_secret';

  const advancedFilledCount = useMemo(() => {
    let count = 0;
    if (!webCat && totpInput.trim().length > 0) count += 1;
    if (!webCat && urlsText.trim().length > 0) count += 1;
    if (appPackagesText.trim().length > 0) count += 1;
    if (tagsText.trim().length > 0) count += 1;
    if (customFields.length > 0) count += 1;
    if (notes.trim().length > 0) count += 1;
    if (!deviceCat && (selectedPeerIds.length > 0 || peerHosts.length > 0)) count += 1;
    return count;
  }, [
    appPackagesText,
    customFields.length,
    deviceCat,
    notes,
    peerHosts.length,
    selectedPeerIds.length,
    tagsText,
    totpInput,
    urlsText,
    webCat,
  ]);

  // Parse TOTP input live (accepts either `otpauth://totp/...` URI or raw Base32 secret)
  const totpDraftState = useMemo(() => {
    const trimmed = totpInput.trim();
    if (trimmed.length === 0) {
      return { state: 'empty' as const };
    }
    const parsed = parseOtpAuthUri(trimmed);
    if (!parsed.ok) {
      return { state: 'invalid' as const, message: parsed.message };
    }
    const effectiveConfig: VaultTotpConfig = {
      secret: parsed.config.secret,
      issuer: totpIssuer.trim() || parsed.config.issuer,
      account: totpAccount.trim() || parsed.config.account,
      digits: totpDigits,
      period: totpPeriod,
      algorithm: totpAlgorithm,
    };
    return { state: 'valid' as const, config: effectiveConfig };
  }, [totpAccount, totpAlgorithm, totpDigits, totpInput, totpIssuer, totpPeriod]);

  useEffect(() => {
    if (totpDraftState.state !== 'valid') {
      return undefined;
    }
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, [totpDraftState.state]);

  const liveTotpPreview = useMemo(() => {
    if (totpDraftState.state !== 'valid') {
      return null;
    }
    return safeGenerateTotpCode(totpDraftState.config, nowMs);
  }, [nowMs, totpDraftState]);

  const handleTotpInputChange = (nextValue: string): void => {
    setTotpInput(nextValue);
    const trimmed = nextValue.trim();
    if (trimmed.toLowerCase().startsWith('otpauth://')) {
      const parsed = parseOtpAuthUri(trimmed);
      if (parsed.ok) {
        setTotpIssuer(parsed.config.issuer);
        setTotpAccount(parsed.config.account);
        setTotpDigits(parsed.config.digits);
        setTotpPeriod(parsed.config.period);
        setTotpAlgorithm(parsed.config.algorithm);
      }
    }
  };

  const handleClearTotp = (): void => {
    setTotpInput('');
    setTotpIssuer('');
    setTotpAccount('');
    setTotpDigits(6);
    setTotpPeriod(30);
    setTotpAlgorithm('SHA1');
  };

  const handleTotpQrFileChange = async (event: ChangeEvent<HTMLInputElement>): Promise<void> => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file || decodingQr) return;
    setDecodingQr(true);
    setFormError(null);
    try {
      const res = await decodeTotpFromImageBlob(file);
      if (!res.ok) {
        setFormError(res.message);
        return;
      }
      handleTotpInputChange(res.rawText);
      if (!isEditing && title.trim().length === 0 && res.config.issuer) {
        setTitle(res.config.issuer);
      }
      if (username.trim().length === 0 && res.config.account) {
        setUsername(res.config.account);
      }
    } finally {
      setDecodingQr(false);
    }
  };

  const handleAddCustomField = (): void => {
    if (customFields.length >= 20) return;
    const seq = nextFieldSeq + 1;
    setNextFieldSeq(seq);
    setCustomFields((prev) => [
      ...prev,
      { key: `cf-new-${seq}`, label: '', value: '', hidden: false },
    ]);
  };

  const handleUpdateCustomField = (
    key: string,
    patch: Partial<Pick<EditableCustomField, 'label' | 'value' | 'hidden'>>,
  ): void => {
    setCustomFields((prev) =>
      prev.map((item) => (item.key === key ? { ...item, ...patch } : item)),
    );
  };

  const handleRemoveCustomField = (key: string): void => {
    setCustomFields((prev) => prev.filter((item) => item.key !== key));
  };

  const togglePeer = (peer: TailscalePeer): void => {
    const isSelected = selectedPeerIds.includes(peer.id);
    const label = resolveVaultPeerLabel(peer, peerConfigs);
    if (isSelected) {
      setSelectedPeerIds((prev) => prev.filter((id) => id !== peer.id));
      const peerMatchTokens = new Set(
        [peer.ip, peer.hostName, label]
          .map((t) => t.trim().toLowerCase())
          .filter((t) => t.length > 0),
      );
      setPeerHosts((prev) =>
        prev.filter((host) => !peerMatchTokens.has(host.trim().toLowerCase())),
      );
    } else {
      setSelectedPeerIds((prev) => [...prev, peer.id]);
      const primaryHost = peer.hostName.trim() || peer.ip;
      const toAdd = [primaryHost, peer.ip].filter((v) => v.trim().length > 0);
      setPeerHosts((prev) => Array.from(new Set([...prev, ...toAdd])));
      if (!isEditing && title.trim().length === 0 && label.trim().length > 0) {
        setTitle(defaultTitleForDevice(label.trim(), category));
      }
    }
  };

  const handleAddCustomHost = (): void => {
    const trimmed = customHostInput.trim();
    if (trimmed.length === 0) {
      return;
    }
    setPeerHosts((prev) => (prev.includes(trimmed) ? prev : [...prev, trimmed]));
    setCustomHostInput('');
  };

  const handleRemoveHost = (host: string): void => {
    setPeerHosts((prev) => prev.filter((item) => item !== host));
  };

  const handleGeneratePassword = (): void => {
    setPassword(generateStrongPassword(20));
    setShowPassword(true);
    setFormError(null);
  };

  const handleGeneratePassphrase = (): void => {
    setPassword(generatePassphrase(5));
    setShowPassword(true);
    setFormError(null);
  };

  const handleFormSubmit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    const trimmedTitle = title.trim();
    if (trimmedTitle.length === 0) {
      setFormError('请输入凭据标题（例如：Mac Studio 锁屏密码 / GitHub）');
      return;
    }
    if (password.length === 0 && totpDraftState.state !== 'valid') {
      setFormError('请输入密码内容（若为纯 2FA 动态码可先填写下方 2FA 密钥）');
      return;
    }
    if (totpDraftState.state === 'invalid') {
      setShowMoreOptions(true);
      setFormError(totpDraftState.message);
      return;
    }
    if (totpDraftState.state === 'valid' && (totpPeriod < 15 || totpPeriod > 120)) {
      setShowMoreOptions(true);
      setFormError('TOTP 刷新周期须在 15–120 秒之间');
      return;
    }

    const cleanedCustomFields: VaultCustomField[] = [];
    for (const field of customFields) {
      const label = field.label.trim();
      if (label.length === 0 && field.value.length === 0) {
        continue;
      }
      if (label.length === 0) {
        setShowMoreOptions(true);
        setFormError('自定义字段已填写值，请补充字段名称');
        return;
      }
      cleanedCustomFields.push({
        label,
        value: field.value,
        hidden: field.hidden,
      });
    }

    setFormError(null);
    const pendingHost = customHostInput.trim();
    const finalHosts =
      pendingHost.length > 0 && !peerHosts.includes(pendingHost)
        ? [...peerHosts, pendingHost]
        : peerHosts;

    const ok = await onSubmit({
      ...(entry ? { id: entry.id } : {}),
      title: trimmedTitle,
      category,
      username: username.trim(),
      password,
      peerIds: selectedPeerIds,
      peerHosts: finalHosts,
      urls: parseDelimitedList(urlsText, 32),
      appPackages: parseDelimitedList(appPackagesText, 32),
      totp: totpDraftState.state === 'valid' ? totpDraftState.config : null,
      customFields: cleanedCustomFields,
      tags: parseDelimitedList(tagsText, 16),
      favorite,
      notes: notes.trim(),
      autoSubmit,
    });
    if (ok) {
      onClose();
    }
  };

  const titlePlaceholder = deviceCat
    ? category === 'ssh'
      ? '例如：生产服务器 SSH'
      : category === 'sudo'
        ? '例如：Mac Studio sudo'
        : '点选上方电脑自动填充，或输入如 Mac Studio 锁屏'
    : webCat
      ? '例如：GitHub / Gmail / AWS 控制台'
      : apiCat
        ? '例如：OpenAI API Key / Stripe Live Secret'
        : '例如：路由器管理密码';

  const usernamePlaceholder = deviceCat
    ? category === 'ssh'
      ? '例如：root / ubuntu'
      : '锁屏可留空，或填系统用户名'
    : apiCat
      ? '可选（如 Key ID / 账号邮箱）'
      : '例如：user@example.com / 用户名';

  const renderPeerBindingBlock = (compactPrimary: boolean): ReactElement => (
    <div
      data-testid="vault-entry-peer-section"
      className="space-y-2 rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed p-3"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium text-sf-text">
          {compactPrimary ? '绑定远控电脑（点选即关联）' : '绑定 Tailnet 设备'}
        </span>
        <span className="text-[11px] text-sf-muted">手机远控该机器时自动置顶</span>
      </div>

      {peers.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {peers.map((peer) => {
            const selected = selectedPeerIds.includes(peer.id);
            const label = resolveVaultPeerLabel(peer, peerConfigs);
            return (
              <button
                key={peer.id}
                type="button"
                disabled={busy}
                aria-pressed={selected}
                onClick={() => togglePeer(peer)}
                className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11.5px] font-medium transition-colors ${
                  selected
                    ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text'
                    : 'border-[var(--sf-border)] bg-sf-surface text-sf-muted hover:text-sf-text'
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    peer.online ? 'bg-sf-emerald' : 'bg-sf-muted/50'
                  }`}
                />
                <span>{label}</span>
                <span className="font-mono text-[10px] opacity-65">{peer.ip}</span>
              </button>
            );
          })}
        </div>
      ) : (
        <p className="text-[11px] text-sf-muted">
          当前未读取到在线 Tailnet 节点，可手动输入主机名或 IP。
        </p>
      )}

      {!compactPrimary || peers.length === 0 || showMoreOptions ? (
        <div className="flex items-center gap-1.5 pt-0.5">
          <input
            type="text"
            value={customHostInput}
            onChange={(e) => setCustomHostInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault();
                handleAddCustomHost();
              }
            }}
            placeholder="手动添加主机名 / Tailnet IP（回车确认）"
            disabled={busy}
            className="sf-input min-w-0 flex-1 rounded-lg px-2.5 py-1.5 font-mono text-[11px]"
          />
          <SpacefoldButton
            variant="secondary"
            size="xs"
            icon="plus"
            disabled={busy || customHostInput.trim().length === 0}
            onClick={handleAddCustomHost}
          >
            添加
          </SpacefoldButton>
        </div>
      ) : null}

      {peerHosts.length > 0 && (!compactPrimary || showMoreOptions) ? (
        <div className="flex flex-wrap gap-1.5 pt-0.5">
          {peerHosts.map((host) => (
            <span
              key={host}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--sf-border)] bg-sf-elevated px-2 py-0.5 font-mono text-[10px] text-sf-text"
            >
              <span>{host}</span>
              <button
                type="button"
                disabled={busy}
                aria-label={`移除绑定主机 ${host}`}
                onClick={() => handleRemoveHost(host)}
                className="text-sf-muted hover:text-sf-text"
              >
                ×
              </button>
            </span>
          ))}
        </div>
      ) : null}
    </div>
  );

  const renderTotpBlock = (): ReactElement => (
    <div className="space-y-2 rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed p-3">
      <input
        ref={totpQrFileRef}
        type="file"
        accept="image/*"
        data-testid="vault-entry-totp-qr-file-input"
        onChange={(e) => void handleTotpQrFileChange(e)}
        className="hidden"
      />
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label htmlFor="vault-entry-totp" className="text-xs font-medium text-sf-text">
          2FA 动态验证码（TOTP · 可选）
        </label>
        <div className="flex items-center gap-1.5">
          {liveTotpPreview ? (
            <>
              <StatusPill tone="emerald" indicator="none" size="sm">
                预览 {formatTotpCode(liveTotpPreview.code)} · {liveTotpPreview.remainingSeconds}s
              </StatusPill>
              <button
                type="button"
                disabled={busy}
                onClick={handleClearTotp}
                className="text-[11px] text-sf-muted hover:text-sf-text"
              >
                清除
              </button>
            </>
          ) : null}
          <SpacefoldButton
            variant="secondary"
            size="xs"
            icon="fileUpload"
            disabled={busy || decodingQr}
            data-testid="vault-entry-import-totp-qr-btn"
            onClick={() => totpQrFileRef.current?.click()}
          >
            {decodingQr ? '识别中…' : '导入二维码'}
          </SpacefoldButton>
        </div>
      </div>

      <input
        id="vault-entry-totp"
        type="text"
        value={totpInput}
        onChange={(e) => handleTotpInputChange(e.target.value)}
        placeholder="粘贴 otpauth://totp/... 链接或 Base32 密钥"
        disabled={busy}
        autoComplete="off"
        className="sf-input w-full rounded-lg px-2.5 py-1.5 font-mono text-[11px]"
      />

      {totpDraftState.state === 'invalid' ? (
        <p className="text-[11px] text-sf-crimson">{totpDraftState.message}</p>
      ) : null}

      {totpDraftState.state === 'valid' ? (
        <div className="grid grid-cols-3 gap-2 pt-0.5">
          <div className="space-y-1">
            <span className="block text-[10.5px] text-sf-muted">位数</span>
            <SpacefoldSelect
              ariaLabel="TOTP 位数"
              value={String(totpDigits) as '6' | '8'}
              disabled={busy}
              variant="field"
              size="sm"
              align="left"
              menuMinWidth={100}
              options={[
                { value: '6', label: '6 位' },
                { value: '8', label: '8 位' },
              ]}
              onChange={(val) => setTotpDigits(val === '8' ? 8 : 6)}
              className="font-mono"
            />
          </div>
          <label className="space-y-1">
            <span className="block text-[10.5px] text-sf-muted">周期（秒）</span>
            <input
              type="number"
              aria-label="TOTP 周期"
              min={15}
              max={120}
              value={totpPeriod}
              disabled={busy}
              onChange={(e) =>
                setTotpPeriod(Math.max(15, Math.min(120, Number(e.target.value) || 30)))
              }
              className="sf-input w-full rounded-lg px-2 py-1 font-mono text-[11px]"
            />
          </label>
          <div className="space-y-1">
            <span className="block text-[10.5px] text-sf-muted">哈希算法</span>
            <SpacefoldSelect
              ariaLabel="TOTP 算法"
              value={totpAlgorithm}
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
              onChange={(val) => setTotpAlgorithm(val)}
              className="font-mono"
            />
          </div>
        </div>
      ) : null}
    </div>
  );

  const renderUrlsBlock = (): ReactElement => (
    <div className="space-y-1.5">
      <label htmlFor="vault-entry-urls" className="block text-xs font-medium text-sf-text">
        网站域名 / URL（可选）
      </label>
      <input
        id="vault-entry-urls"
        type="text"
        value={urlsText.replace(/\n+/g, ', ')}
        onChange={(e) => setUrlsText(e.target.value)}
        disabled={busy}
        placeholder="例如：https://github.com（多个用逗号分隔）"
        className="sf-input w-full rounded-xl px-3 py-2 font-mono text-[11px]"
      />
    </div>
  );

  return (
    <SpacefoldModal
      title={isEditing ? '编辑凭据条目' : '新增加密凭据'}
      subtitle="AES-256-GCM 端到端加密 · 保存后自动同步到手机"
      onClose={onClose}
      busy={busy}
      maxWidthClass="max-w-xl"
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
            form="vault-entry-form"
          >
            {isEditing ? '保存加密变更' : '加密保存'}
          </SpacefoldButton>
        </>
      }
    >
      <form id="vault-entry-form" onSubmit={(e) => void handleFormSubmit(e)} className="space-y-3.5">
        {formError ? (
          <div
            role="alert"
            className="flex items-center gap-2 rounded-xl border border-sf-crimson/25 bg-[var(--sf-crimson-soft)] px-3 py-2 text-xs text-sf-crimson"
          >
            <CosmicIcon glyph="warning" size={14} className="shrink-0" />
            <span>{formError}</span>
          </div>
        ) : null}

        {/* 1. Category Selector First — shapes the fields below */}
        <div className="space-y-1.5">
          <span className="block text-xs font-medium text-sf-text">凭据分类</span>
          <div
            className="grid grid-cols-3 gap-1.5 sm:grid-cols-6"
            role="radiogroup"
            aria-label="凭据分类"
          >
            {VAULT_ENTRY_CATEGORY_OPTIONS.map((opt) => {
              const active = category === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  disabled={busy}
                  onClick={() => setCategory(opt.id)}
                  className={`rounded-xl border px-2 py-1.5 text-xs font-medium transition-colors ${
                    active
                      ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text'
                      : 'border-[var(--sf-border)] bg-sf-recessed text-sf-muted hover:text-sf-text'
                  }`}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* 2. For Device Categories: Peer Picker Front-and-Center */}
        {deviceCat ? renderPeerBindingBlock(true) : null}

        {/* 3. Title & Favorite */}
        <div className="flex items-end gap-2">
          <div className="min-w-0 flex-1 space-y-1.5">
            <label htmlFor="vault-entry-title" className="block text-xs font-medium text-sf-text">
              标题
            </label>
            <input
              id="vault-entry-title"
              type="text"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder={titlePlaceholder}
              maxLength={120}
              disabled={busy}
              className="sf-input w-full rounded-xl px-3 py-2 text-xs"
            />
          </div>
          <label className="flex h-[34px] shrink-0 cursor-pointer items-center gap-1.5 rounded-xl border border-[var(--sf-border)] bg-sf-recessed px-2.5 text-xs text-sf-text">
            <input
              type="checkbox"
              checked={favorite}
              disabled={busy}
              onChange={(e) => setFavorite(e.target.checked)}
              className="h-3.5 w-3.5 accent-current"
            />
            <span>收藏</span>
          </label>
        </div>

        {/* 4. Password + Username */}
        <div className="space-y-3">
          <div className="space-y-1.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label htmlFor="vault-entry-password" className="text-xs font-medium text-sf-text">
                {totpDraftState.state === 'valid' ? '密码（可选 · 已绑 2FA）' : '密码'}
              </label>
              <div className="flex items-center gap-1.5">
                <SpacefoldButton
                  variant="secondary"
                  size="xs"
                  icon="quantumKey"
                  disabled={busy}
                  title="生成 20 位高强度随机密码"
                  onClick={handleGeneratePassword}
                >
                  强随机
                </SpacefoldButton>
                <SpacefoldButton
                  variant="secondary"
                  size="xs"
                  icon="sparkle"
                  disabled={busy}
                  title="生成易记英文词组"
                  onClick={handleGeneratePassphrase}
                >
                  易记词组
                </SpacefoldButton>
                <StatusPill tone={strength.tone} indicator="none" size="sm">
                  {strength.label}
                </StatusPill>
              </div>
            </div>
            <div className="relative">
              <input
                id="vault-entry-password"
                type={showPassword ? 'text' : 'password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={apiCat ? '输入或粘贴 API Key / Secret' : '输入或点击上方生成密码'}
                maxLength={4096}
                disabled={busy}
                autoComplete="new-password"
                className="sf-input w-full rounded-xl py-2 pl-3 pr-14 font-mono text-xs"
              />
              <button
                type="button"
                disabled={busy}
                aria-label={showPassword ? '隐藏密码' : '显示密码'}
                onClick={() => setShowPassword((prev) => !prev)}
                className="absolute right-2 top-1/2 -translate-y-1/2 rounded-lg px-2 py-1 text-[11px] font-medium text-sf-muted hover:text-sf-text"
              >
                {showPassword ? '隐藏' : '显示'}
              </button>
            </div>
          </div>

          <div className="space-y-1.5">
            <label htmlFor="vault-entry-username" className="block text-xs font-medium text-sf-text">
              用户名（可选）
            </label>
            <input
              id="vault-entry-username"
              type="text"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder={usernamePlaceholder}
              maxLength={256}
              disabled={busy}
              autoComplete="off"
              className="sf-input w-full rounded-xl px-3 py-2 font-mono text-xs"
            />
          </div>
        </div>

        {/* 5. Category-Specific Compact Primary Extra */}
        {deviceCat ? (
          <label className="flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed px-3 py-2">
            <span className="text-xs text-sf-text">远控输密后自动按回车（适合锁屏 / sudo）</span>
            <input
              type="checkbox"
              checked={autoSubmit}
              disabled={busy}
              onChange={(e) => setAutoSubmit(e.target.checked)}
              className="h-4 w-4 shrink-0 accent-current"
            />
          </label>
        ) : null}

        {webCat ? (
          <div className="space-y-3">
            {renderUrlsBlock()}
            {renderTotpBlock()}
          </div>
        ) : null}

        {/* 6. Progressive Disclosure: Collapsible Advanced Options */}
        <div className="border-t border-[var(--sf-border-subtle)] pt-2.5">
          <button
            type="button"
            data-testid="vault-entry-more-options-btn"
            aria-expanded={showMoreOptions}
            onClick={() => setShowMoreOptions((prev) => !prev)}
            className="flex w-full items-center justify-between rounded-xl px-2 py-1.5 text-left text-xs font-medium text-sf-muted transition-colors hover:bg-sf-recessed hover:text-sf-text"
          >
            <span>
              {showMoreOptions ? '▾ 收起更多选项' : '▸ 更多选项（备注 · 标签 · 自定义字段等）'}
            </span>
            {advancedFilledCount > 0 ? (
              <StatusPill tone="neutral" indicator="none" size="sm">
                已填 {advancedFilledCount} 项
              </StatusPill>
            ) : null}
          </button>

          {showMoreOptions ? (
            <div className="mt-3 space-y-3">
              {!webCat ? renderTotpBlock() : null}
              {!webCat ? renderUrlsBlock() : null}

              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <label
                    htmlFor="vault-entry-app-packages"
                    className="block text-xs font-medium text-sf-text"
                  >
                    Android App 包名（Autofill）
                  </label>
                  <input
                    id="vault-entry-app-packages"
                    type="text"
                    value={appPackagesText.replace(/\n+/g, ', ')}
                    onChange={(e) => setAppPackagesText(e.target.value)}
                    disabled={busy}
                    placeholder="例如：com.github.android"
                    className="sf-input w-full rounded-xl px-3 py-2 font-mono text-[11px]"
                  />
                </div>

                <div className="space-y-1.5">
                  <label htmlFor="vault-entry-tags" className="block text-xs font-medium text-sf-text">
                    标签（逗号分隔）
                  </label>
                  <input
                    id="vault-entry-tags"
                    type="text"
                    value={tagsText}
                    onChange={(e) => setTagsText(e.target.value)}
                    disabled={busy}
                    placeholder="例如：生产环境, 个人主力"
                    className="sf-input w-full rounded-xl px-3 py-2 text-xs"
                  />
                </div>
              </div>

              {!deviceCat ? renderPeerBindingBlock(false) : null}

              <div className="space-y-2 rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed p-3">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-medium text-sf-text">
                    自定义字段（{customFields.length}/20）
                  </span>
                  <SpacefoldButton
                    variant="secondary"
                    size="xs"
                    icon="plus"
                    disabled={busy || customFields.length >= 20}
                    onClick={handleAddCustomField}
                  >
                    添加字段
                  </SpacefoldButton>
                </div>
                {customFields.length === 0 ? (
                  <p className="text-[11px] text-sf-muted">
                    可附加恢复码、Access Key ID、PIN 码等加密字段。
                  </p>
                ) : (
                  <div className="space-y-2">
                    {customFields.map((field, idx) => (
                      <div key={field.key} className="flex flex-wrap items-center gap-1.5">
                        <input
                          type="text"
                          aria-label={`自定义字段名 ${idx + 1}`}
                          value={field.label}
                          onChange={(e) =>
                            handleUpdateCustomField(field.key, { label: e.target.value })
                          }
                          placeholder="字段名"
                          maxLength={64}
                          disabled={busy}
                          className="sf-input w-[130px] rounded-lg px-2.5 py-1.5 text-[11px]"
                        />
                        <input
                          type={field.hidden ? 'password' : 'text'}
                          aria-label={`自定义字段值 ${idx + 1}`}
                          value={field.value}
                          onChange={(e) =>
                            handleUpdateCustomField(field.key, { value: e.target.value })
                          }
                          placeholder="字段值"
                          maxLength={4096}
                          disabled={busy}
                          className="sf-input min-w-[130px] flex-1 rounded-lg px-2.5 py-1.5 font-mono text-[11px]"
                        />
                        <label className="flex shrink-0 cursor-pointer items-center gap-1 rounded-lg border border-[var(--sf-border)] bg-sf-surface px-2 py-1 text-[10.5px] text-sf-muted">
                          <input
                            type="checkbox"
                            checked={field.hidden}
                            disabled={busy}
                            onChange={(e) =>
                              handleUpdateCustomField(field.key, { hidden: e.target.checked })
                            }
                            className="h-3 w-3 accent-current"
                          />
                          <span>掩码</span>
                        </label>
                        <button
                          type="button"
                          disabled={busy}
                          aria-label={`删除自定义字段 ${idx + 1}`}
                          onClick={() => handleRemoveCustomField(field.key)}
                          className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-sf-muted hover:bg-sf-accent-soft hover:text-sf-text"
                        >
                          ×
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="space-y-1.5">
                <label htmlFor="vault-entry-notes" className="block text-xs font-medium text-sf-text">
                  备注（可选）
                </label>
                <textarea
                  id="vault-entry-notes"
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  rows={2}
                  maxLength={4000}
                  disabled={busy}
                  placeholder="例如：仅限内网运维，季度轮换"
                  className="sf-input w-full resize-none rounded-xl px-3 py-2 text-xs"
                />
              </div>
            </div>
          ) : null}
        </div>
      </form>
    </SpacefoldModal>
  );
}
