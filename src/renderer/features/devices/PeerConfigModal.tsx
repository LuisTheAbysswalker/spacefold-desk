import { useState, type FormEvent, type ReactElement } from 'react';
import type { PeerCustomConfig, TailscalePeer } from '../../../shared/types';
import { SpacefoldButton, SpacefoldModal } from '../../components/ui';
import { getErrorMessage } from '../../lib/bridge';

export interface PeerConfigModalProps {
  readonly peer: TailscalePeer;
  readonly currentConfig?: PeerCustomConfig;
  readonly onSave: (input: { peerIp: string; alias: string; sshUser: string }) => Promise<void>;
  readonly onClose: () => void;
}

export function PeerConfigModal({
  peer,
  currentConfig,
  onSave,
  onClose,
}: PeerConfigModalProps): ReactElement {
  const [alias, setAlias] = useState<string>(currentConfig?.alias ?? '');
  const [sshUser, setSshUser] = useState<string>(currentConfig?.sshUser ?? '');
  const [saving, setSaving] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const handleSubmit = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (saving) {
      return;
    }
    setSaving(true);
    setErrorMsg(null);
    try {
      await onSave({
        peerIp: peer.ip,
        alias: alias.trim(),
        sshUser: sshUser.trim(),
      });
      onClose();
    } catch (error: unknown) {
      setErrorMsg(getErrorMessage(error, '保存设备配置失败'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <SpacefoldModal
      title="设备配置"
      subtitle={`${peer.hostName} · ${peer.ip}`}
      busy={saving}
      onClose={onClose}
      maxWidthClass="max-w-md"
      footer={
        <>
          <SpacefoldButton variant="ghost" size="sm" onClick={onClose} disabled={saving}>
            取消
          </SpacefoldButton>
          <SpacefoldButton
            variant="primary"
            size="sm"
            type="submit"
            form="sf-peer-config-form"
            loading={saving}
          >
            保存配置
          </SpacefoldButton>
        </>
      }
    >
      <form id="sf-peer-config-form" onSubmit={handleSubmit} className="space-y-4">
        <div>
          <label
            htmlFor="sf-peer-alias"
            className="block text-xs font-medium text-sf-text mb-1.5"
          >
            自定义别名
          </label>
          <input
            id="sf-peer-alias"
            type="text"
            maxLength={64}
            value={alias}
            onChange={(e) => setAlias(e.target.value)}
            placeholder={peer.hostName}
            className="w-full rounded-xl border border-[var(--sf-border)] bg-sf-recessed px-3 py-2 text-xs text-sf-text placeholder:text-sf-muted/65 transition focus:border-[var(--sf-border-strong)]"
          />
          <p className="mt-1 text-[11px] text-sf-muted">
            留空则显示 Tailnet 默认主机名（{peer.hostName}）。
          </p>
        </div>

        <div>
          <label
            htmlFor="sf-peer-ssh-user"
            className="block text-xs font-medium text-sf-text mb-1.5"
          >
            默认 SSH 用户名
          </label>
          <input
            id="sf-peer-ssh-user"
            type="text"
            maxLength={64}
            value={sshUser}
            onChange={(e) => setSshUser(e.target.value)}
            placeholder="例如 root / ubuntu / lu（留空复用 ~/.ssh/config）"
            className="w-full rounded-xl border border-[var(--sf-border)] bg-sf-recessed px-3 py-2 text-xs text-sf-text font-mono placeholder:font-sans placeholder:text-sf-muted/65 transition focus:border-[var(--sf-border-strong)]"
          />
          <p className="mt-1 text-[11px] text-sf-muted">
            用于内嵌 SSH 终端和 SSH 端口穿透隧道连接。
          </p>
        </div>

        {errorMsg ? (
          <p role="alert" className="rounded-xl border border-sf-crimson/30 bg-[var(--sf-crimson-soft)] px-3 py-2 text-xs text-sf-crimson">
            {errorMsg}
          </p>
        ) : null}
      </form>
    </SpacefoldModal>
  );
}
