import { useState, type FormEvent, type ReactElement } from 'react';
import type {
  PeerCustomConfig,
  TailscalePeer,
  VaultCategory,
  VaultEntryPayload,
  VaultUpsertEntryInput,
} from '../../../shared/types';
import { CosmicIcon, SpacefoldButton, SpacefoldModal, StatusPill } from '../../components/ui';
import {
  VAULT_ENTRY_CATEGORY_OPTIONS,
  evaluatePasswordStrength,
  generateStrongPassword,
  resolveVaultPeerLabel,
} from './vault-ui-utils';

export interface VaultEntryModalProps {
  readonly entry: VaultEntryPayload | null;
  readonly peers: readonly TailscalePeer[];
  readonly peerConfigs: Readonly<Record<string, PeerCustomConfig>>;
  readonly busy: boolean;
  readonly onSubmit: (input: VaultUpsertEntryInput) => Promise<boolean>;
  readonly onClose: () => void;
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
  const [username, setUsername] = useState<string>(entry?.username ?? '');
  const [password, setPassword] = useState<string>(entry?.password ?? '');
  const [showPassword, setShowPassword] = useState<boolean>(!isEditing);
  const [selectedPeerIds, setSelectedPeerIds] = useState<string[]>(entry?.peerIds ?? []);
  const [peerHosts, setPeerHosts] = useState<string[]>(entry?.peerHosts ?? []);
  const [customHostInput, setCustomHostInput] = useState<string>('');
  const [notes, setNotes] = useState<string>(entry?.notes ?? '');
  const [autoSubmit, setAutoSubmit] = useState<boolean>(entry?.autoSubmit ?? true);
  const [formError, setFormError] = useState<string | null>(null);

  const strength = evaluatePasswordStrength(password);

  const togglePeer = (peer: TailscalePeer): void => {
    const isSelected = selectedPeerIds.includes(peer.id);
    if (isSelected) {
      setSelectedPeerIds((prev) => prev.filter((id) => id !== peer.id));
      const peerMatchTokens = new Set(
        [peer.ip, peer.hostName, resolveVaultPeerLabel(peer, peerConfigs)]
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

  const handleFormSubmit = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (busy) return;
    const trimmedTitle = title.trim();
    if (trimmedTitle.length === 0) {
      setFormError('请输入凭据标题（例如：Mac Studio 锁屏密码）');
      return;
    }
    if (password.length === 0) {
      setFormError('请输入密码内容');
      return;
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
      notes: notes.trim(),
      autoSubmit,
    });
    if (ok) {
      onClose();
    }
  };

  return (
    <SpacefoldModal
      title={isEditing ? '编辑凭据条目' : '新增加密凭据'}
      subtitle="条目经 AES-256-GCM 独立加密，支持跨设备 E2EE 同步与移动端远控直输"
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
      <form id="vault-entry-form" onSubmit={(e) => void handleFormSubmit(e)} className="space-y-4">
        {formError ? (
          <div
            role="alert"
            className="flex items-center gap-2 rounded-xl border border-sf-crimson/25 bg-[var(--sf-crimson-soft)] px-3 py-2 text-xs text-sf-crimson"
          >
            <CosmicIcon glyph="warning" size={14} className="shrink-0" />
            <span>{formError}</span>
          </div>
        ) : null}

        <div className="space-y-1.5">
          <label htmlFor="vault-entry-title" className="block text-xs font-medium text-sf-text">
            标题
          </label>
          <input
            id="vault-entry-title"
            type="text"
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="例如：Mac Studio 系统锁屏 / prod-box SSH"
            maxLength={120}
            disabled={busy}
            className="sf-input w-full rounded-xl px-3 py-2 text-xs"
          />
        </div>

        <div className="space-y-1.5">
          <span className="block text-xs font-medium text-sf-text">凭据分类</span>
          <div className="grid grid-cols-4 gap-1.5" role="radiogroup" aria-label="凭据分类">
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
                  className={`rounded-xl border px-2.5 py-2 text-xs font-medium transition-colors ${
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

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div className="space-y-1.5">
            <label htmlFor="vault-entry-username" className="block text-xs font-medium text-sf-text">
              用户名（可选）
            </label>
            <input
              id="vault-entry-username"
              type="text"
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="例如：lu / root / ubuntu"
              maxLength={256}
              disabled={busy}
              autoComplete="off"
              className="sf-input w-full rounded-xl px-3 py-2 font-mono text-xs"
            />
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label htmlFor="vault-entry-password" className="text-xs font-medium text-sf-text">
                密码
              </label>
              <StatusPill tone={strength.tone} indicator="none" size="sm">
                强度：{strength.label}
              </StatusPill>
            </div>
            <div className="flex items-center gap-1.5">
              <input
                id="vault-entry-password"
                type={showPassword ? 'text' : 'password'}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder="输入或生成高强度密码"
                maxLength={4096}
                disabled={busy}
                autoComplete="new-password"
                className="sf-input min-w-0 flex-1 rounded-xl px-3 py-2 font-mono text-xs"
              />
              <SpacefoldButton
                variant="secondary"
                size="sm"
                disabled={busy}
                aria-label={showPassword ? '隐藏密码' : '显示密码'}
                onClick={() => setShowPassword((prev) => !prev)}
              >
                {showPassword ? '隐藏' : '显示'}
              </SpacefoldButton>
              <SpacefoldButton
                variant="secondary"
                size="sm"
                icon="sparkle"
                disabled={busy}
                title="生成 20 位高强度随机密码"
                onClick={handleGeneratePassword}
              >
                生成
              </SpacefoldButton>
            </div>
          </div>
        </div>

        <div className="space-y-2 rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed p-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-sf-text">绑定 Tailnet 设备</span>
            <span className="text-[11px] text-sf-muted">
              移动端远控该设备时将自动置顶此凭据
            </span>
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
                    className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors ${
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
                    <span className="font-mono text-[10px] opacity-70">{peer.ip}</span>
                  </button>
                );
              })}
            </div>
          ) : (
            <p className="text-[11px] text-sf-muted">
              当前未读取到在线 Tailnet 节点，可手动添加主机名或 IP 标签。
            </p>
          )}

          <div className="flex items-center gap-1.5 pt-1">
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

          {peerHosts.length > 0 ? (
            <div className="flex flex-wrap gap-1.5 pt-1">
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

        <label className="flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed px-3 py-2.5">
          <div className="min-w-0">
            <p className="text-xs font-medium text-sf-text">远控输密后自动按回车（Auto Submit）</p>
            <p className="mt-0.5 text-[11px] text-sf-muted">
              适用于锁屏页与 sudo 提示；移动端支持一键输密并回车或仅键入
            </p>
          </div>
          <input
            type="checkbox"
            checked={autoSubmit}
            disabled={busy}
            onChange={(e) => setAutoSubmit(e.target.checked)}
            className="h-4 w-4 shrink-0 accent-current"
          />
        </label>

        <div className="space-y-1.5">
          <label htmlFor="vault-entry-notes" className="block text-xs font-medium text-sf-text">
            备注（可选，同样端到端加密）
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
      </form>
    </SpacefoldModal>
  );
}
