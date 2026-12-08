import { useState, type FormEvent, type ReactElement } from 'react';
import type {
  ActiveTunnel,
  OpenPortInput,
  PortPreset,
  TailscalePeer,
  UpsertPortPresetInput,
} from '../../../shared/types';
import {
  CosmicIcon,
  GlassCard,
  SpacefoldButton,
  SpacefoldModal,
  StatusPill,
  type StatusTone,
} from '../../components/ui';
import { createClientId, getErrorMessage } from '../../lib/bridge';

export interface PortForwardModalProps {
  readonly peer: TailscalePeer;
  readonly displayName: string;
  readonly sshUser?: string;
  readonly presets: readonly PortPreset[];
  readonly activeTunnels: readonly ActiveTunnel[];
  readonly onOpenPort: (input: OpenPortInput) => Promise<void>;
  readonly onCloseTunnel: (tunnelId: string) => Promise<void>;
  readonly onUpsertPreset: (preset: UpsertPortPresetInput) => Promise<void>;
  readonly onDeletePreset: (presetId: string) => Promise<void>;
  readonly onOpenExternalUrl: (url: string) => Promise<void>;
  readonly onNotify?: (message: string, tone?: StatusTone) => void;
  readonly onClose: () => void;
}

export function PortForwardModal({
  peer,
  displayName,
  sshUser,
  presets,
  activeTunnels,
  onOpenPort,
  onCloseTunnel,
  onUpsertPreset,
  onDeletePreset,
  onOpenExternalUrl,
  onNotify,
  onClose,
}: PortForwardModalProps): ReactElement {
  const [title, setTitle] = useState<string>('');
  const [portText, setPortText] = useState<string>('3000');
  const [pathText, setPathText] = useState<string>('');
  const [https, setHttps] = useState<boolean>(false);
  const [viaSsh, setViaSsh] = useState<boolean>(false);
  const [submittingAction, setSubmittingAction] = useState<'launch' | 'preset' | null>(null);
  const [busyPresetId, setBusyPresetId] = useState<string | null>(null);
  const [busyTunnelId, setBusyTunnelId] = useState<string | null>(null);
  const [confirmDeletePresetId, setConfirmDeletePresetId] = useState<string | null>(null);
  const [deletingPresetId, setDeletingPresetId] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  const peerPresets = presets.filter((item) => item.peerIp === peer.ip);
  const peerTunnels = activeTunnels.filter((tunnel) => tunnel.peerIp === peer.ip);

  const parsePort = (): number | null => {
    const parsed = Number.parseInt(portText.trim(), 10);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
      setFormError('端口号必须在 1 - 65535 之间');
      return null;
    }
    return parsed;
  };

  const handleAddPreset = async (event: FormEvent<HTMLFormElement>): Promise<void> => {
    event.preventDefault();
    if (submittingAction !== null) {
      return;
    }
    const parsedPort = parsePort();
    if (parsedPort === null) {
      return;
    }
    const cleanTitle = title.trim() || `服务 :${parsedPort}`;
    setSubmittingAction('preset');
    setFormError(null);
    try {
      await onUpsertPreset({
        id: createClientId('port'),
        peerIp: peer.ip,
        title: cleanTitle,
        port: parsedPort,
        path: pathText.trim(),
        https,
        viaSsh,
      });
      setTitle('');
      setPathText('');
    } catch (error: unknown) {
      setFormError(getErrorMessage(error, '添加端口预设失败'));
    } finally {
      setSubmittingAction(null);
    }
  };

  const handleQuickLaunch = async (): Promise<void> => {
    if (submittingAction !== null) {
      return;
    }
    const parsedPort = parsePort();
    if (parsedPort === null) {
      return;
    }
    setSubmittingAction('launch');
    setFormError(null);
    try {
      await onOpenPort({
        peerIp: peer.ip,
        port: parsedPort,
        path: pathText.trim(),
        https,
        viaSsh,
        sshUser: sshUser || undefined,
        title: title.trim() || `${displayName}:${parsedPort}`,
      });
    } catch (error: unknown) {
      setFormError(getErrorMessage(error, '打开端口服务失败'));
    } finally {
      setSubmittingAction(null);
    }
  };

  const handleLaunchPreset = async (preset: PortPreset): Promise<void> => {
    if (busyPresetId !== null) {
      return;
    }
    setBusyPresetId(preset.id);
    setFormError(null);
    try {
      await onOpenPort({
        peerIp: preset.peerIp,
        port: preset.port,
        path: preset.path,
        https: preset.https,
        viaSsh: preset.viaSsh,
        sshUser: sshUser || undefined,
        title: preset.title,
      });
    } catch (error: unknown) {
      const msg = getErrorMessage(error, `打开端口预设「${preset.title}」失败`);
      setFormError(msg);
      onNotify?.(msg, 'crimson');
    } finally {
      setBusyPresetId(null);
    }
  };

  const handleConfirmDeletePreset = async (preset: PortPreset): Promise<void> => {
    if (deletingPresetId !== null) {
      return;
    }
    setDeletingPresetId(preset.id);
    setFormError(null);
    try {
      await onDeletePreset(preset.id);
      setConfirmDeletePresetId(null);
    } catch (error: unknown) {
      const msg = getErrorMessage(error, `删除端口预设「${preset.title}」失败`);
      setFormError(msg);
      onNotify?.(msg, 'crimson');
    } finally {
      setDeletingPresetId(null);
    }
  };

  const handleCloseTunnelClick = async (tunnelId: string): Promise<void> => {
    if (busyTunnelId !== null) {
      return;
    }
    setBusyTunnelId(tunnelId);
    setFormError(null);
    try {
      await onCloseTunnel(tunnelId);
    } catch (error: unknown) {
      const msg = getErrorMessage(error, '关闭本地 SSH 隧道失败');
      setFormError(msg);
      onNotify?.(msg, 'crimson');
    } finally {
      setBusyTunnelId(null);
    }
  };

  const isModalBusy =
    submittingAction !== null ||
    busyPresetId !== null ||
    busyTunnelId !== null ||
    deletingPresetId !== null;

  return (
    <SpacefoldModal
      title="端口映射与本地隧道"
      subtitle={`${displayName} · ${peer.ip}`}
      busy={isModalBusy}
      onClose={onClose}
      maxWidthClass="max-w-xl"
      footer={
        <SpacefoldButton variant="secondary" size="sm" disabled={isModalBusy} onClick={onClose}>
          完成
        </SpacefoldButton>
      }
    >
      <div className="space-y-5">
        {/* Saved port presets */}
        <div>
          <div className="mb-2 flex items-center justify-between">
            <h3 className="text-xs font-semibold text-sf-text">常用端口预设</h3>
            <span className="text-[11px] text-sf-muted sf-tabular">{peerPresets.length} 项</span>
          </div>
          {peerPresets.length === 0 ? (
            <GlassCard variant="recessed" padding="sm" className="text-center text-xs text-sf-muted">
              暂无预设，可在下方快速直开或保存常用 Web / API 端口。
            </GlassCard>
          ) : (
            <div className="space-y-2">
              {peerPresets.map((preset) => {
                const scheme = preset.https ? 'https' : 'http';
                const targetPreview = preset.viaSsh
                  ? `SSH 隧道 → :${preset.port}${preset.path}`
                  : `${scheme}://${peer.ip}:${preset.port}${preset.path}`;
                return (
                  <GlassCard
                    key={preset.id}
                    variant="elevated"
                    padding="sm"
                    className="flex items-center justify-between gap-3"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span className="text-xs font-medium text-sf-text truncate">
                          {preset.title}
                        </span>
                        <StatusPill tone={preset.viaSsh ? 'amber' : 'neutral'} indicator="none">
                          {preset.viaSsh ? 'SSH 隧道' : '直连'}
                        </StatusPill>
                      </div>
                      <p className="mt-0.5 text-[11px] font-mono text-sf-muted truncate sf-tabular">
                        {targetPreview}
                      </p>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {confirmDeletePresetId === preset.id ? (
                        <>
                          <SpacefoldButton
                            variant="danger"
                            size="xs"
                            aria-label={`确认删除预设 ${preset.title}`}
                            loading={deletingPresetId === preset.id}
                            onClick={() => void handleConfirmDeletePreset(preset)}
                          >
                            确认删除
                          </SpacefoldButton>
                          <SpacefoldButton
                            variant="ghost"
                            size="xs"
                            disabled={deletingPresetId === preset.id}
                            onClick={() => setConfirmDeletePresetId(null)}
                          >
                            取消
                          </SpacefoldButton>
                        </>
                      ) : (
                        <>
                          <SpacefoldButton
                            variant="primary"
                            size="xs"
                            icon={preset.viaSsh ? 'warpTunnel' : 'externalLink'}
                            loading={busyPresetId === preset.id}
                            onClick={() => void handleLaunchPreset(preset)}
                          >
                            {preset.viaSsh ? '建隧道' : '打开'}
                          </SpacefoldButton>
                          <SpacefoldButton
                            variant="ghost"
                            size="xs"
                            icon="trash"
                            aria-label={`删除预设 ${preset.title}`}
                            onClick={() => setConfirmDeletePresetId(preset.id)}
                          />
                        </>
                      )}
                    </div>
                  </GlassCard>
                );
              })}
            </div>
          )}
        </div>

        {/* Active tunnels for this peer */}
        <div>
          <div className="mb-2 flex items-center justify-between">
            <h3 className="text-xs font-semibold text-sf-text">活跃本地隧道</h3>
            <span className="text-[11px] text-sf-muted sf-tabular">{peerTunnels.length} 条</span>
          </div>
          {peerTunnels.length === 0 ? (
            <GlassCard variant="recessed" padding="sm" className="text-center text-xs text-sf-muted">
              当前设备无运行中的本地 SSH 转发隧道。
            </GlassCard>
          ) : (
            <div className="space-y-2">
              {peerTunnels.map((tunnel) => {
                const scheme = tunnel.https ? 'https' : 'http';
                const rawPath = tunnel.path?.trim() ?? '';
                const normalizedPath =
                  rawPath.length > 0 ? (rawPath.startsWith('/') ? rawPath : `/${rawPath}`) : '';
                const localUrl = `${scheme}://127.0.0.1:${tunnel.localPort}${normalizedPath}`;
                return (
                  <GlassCard
                    key={tunnel.id}
                    variant="elevated"
                    padding="sm"
                    className="flex items-center justify-between gap-3"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <StatusPill
                          tone={tunnel.status === 'running' ? 'emerald' : 'crimson'}
                          indicator={tunnel.status === 'running' ? 'pulse' : 'dot'}
                        >
                          {tunnel.status === 'running' ? '运行中' : '异常'}
                        </StatusPill>
                        <span className="text-xs font-medium text-sf-text truncate">
                          {tunnel.title}
                        </span>
                      </div>
                      <p className="mt-1 text-[11px] font-mono text-sf-muted sf-tabular">
                        {tunnel.https ? 'https://' : ''}127.0.0.1:{tunnel.localPort}
                        {normalizedPath} → {tunnel.peerIp}:{tunnel.remotePort}
                      </p>
                      {tunnel.error ? (
                        <p className="mt-0.5 text-[11px] text-sf-crimson">{tunnel.error}</p>
                      ) : null}
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      {tunnel.status === 'running' ? (
                        <SpacefoldButton
                          variant="secondary"
                          size="xs"
                          icon="externalLink"
                          onClick={() => void onOpenExternalUrl(localUrl)}
                        >
                          浏览
                        </SpacefoldButton>
                      ) : null}
                      <SpacefoldButton
                        variant="danger"
                        size="xs"
                        loading={busyTunnelId === tunnel.id}
                        onClick={() => void handleCloseTunnelClick(tunnel.id)}
                      >
                        关闭
                      </SpacefoldButton>
                    </div>
                  </GlassCard>
                );
              })}
            </div>
          )}
        </div>

        {/* Add / Quick launch form */}
        <GlassCard variant="recessed" padding="md">
          <div className="mb-3 flex items-center gap-2 text-xs font-semibold text-sf-text">
            <CosmicIcon glyph="warpTunnel" size={15} />
            <span>新增预设或立即访问</span>
          </div>
          <form onSubmit={handleAddPreset} className="space-y-3">
            <div className="grid grid-cols-3 gap-2.5">
              <div className="col-span-2">
                <label htmlFor="sf-port-title" className="block text-[11px] text-sf-muted mb-1">
                  名称
                </label>
                <input
                  id="sf-port-title"
                  type="text"
                  maxLength={64}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  placeholder="例如 Next.js Dev / Grafana"
                  className="w-full rounded-xl border border-[var(--sf-border)] bg-sf-surface px-2.5 py-1.5 text-xs text-sf-text placeholder:text-sf-muted/65 transition focus:border-[var(--sf-border-strong)]"
                />
              </div>
              <div>
                <label htmlFor="sf-port-num" className="block text-[11px] text-sf-muted mb-1">
                  端口
                </label>
                <input
                  id="sf-port-num"
                  type="number"
                  min={1}
                  max={65535}
                  value={portText}
                  onChange={(e) => setPortText(e.target.value)}
                  className="w-full rounded-xl border border-[var(--sf-border)] bg-sf-surface px-2.5 py-1.5 text-xs font-mono text-sf-text sf-tabular transition focus:border-[var(--sf-border-strong)]"
                />
              </div>
            </div>

            <div>
              <label htmlFor="sf-port-path" className="block text-[11px] text-sf-muted mb-1">
                路径（可选）
              </label>
              <input
                id="sf-port-path"
                type="text"
                maxLength={256}
                value={pathText}
                onChange={(e) => setPathText(e.target.value)}
                placeholder="/dashboard"
                className="w-full rounded-xl border border-[var(--sf-border)] bg-sf-surface px-2.5 py-1.5 text-xs font-mono text-sf-text placeholder:text-sf-muted/65 transition focus:border-[var(--sf-border-strong)]"
              />
            </div>

            <div className="flex flex-wrap items-center gap-4 pt-0.5 text-xs text-sf-text">
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={https}
                  onChange={(e) => setHttps(e.target.checked)}
                  className="rounded border-sf-border accent-[var(--sf-accent)]"
                />
                <span>使用 HTTPS</span>
              </label>
              <label className="inline-flex items-center gap-2 cursor-pointer">
                <input
                  type="checkbox"
                  checked={viaSsh}
                  onChange={(e) => setViaSsh(e.target.checked)}
                  className="rounded border-sf-border accent-[var(--sf-accent)]"
                />
                <span>通过本地 SSH 隧道穿透（访问远端 localhost）</span>
              </label>
            </div>

            {formError ? (
              <p role="alert" className="text-xs text-sf-crimson">
                {formError}
              </p>
            ) : null}

            <div className="flex items-center justify-end gap-2 pt-1">
              <SpacefoldButton
                variant="secondary"
                size="sm"
                loading={submittingAction === 'launch'}
                disabled={submittingAction === 'preset'}
                onClick={() => void handleQuickLaunch()}
              >
                直接打开
              </SpacefoldButton>
              <SpacefoldButton
                variant="primary"
                size="sm"
                type="submit"
                icon="plus"
                loading={submittingAction === 'preset'}
                disabled={submittingAction === 'launch'}
              >
                保存为预设
              </SpacefoldButton>
            </div>
          </form>
        </GlassCard>
      </div>
    </SpacefoldModal>
  );
}
