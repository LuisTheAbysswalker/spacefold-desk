import { memo, type ReactElement } from 'react';
import type { LocalImServiceStatus, LocalImStatus } from '../../../shared/local-im-types';
import { CosmicIcon, SpacefoldButton, StatusPill } from '../../components/ui';

export interface ImOfflineWorkspaceProps {
  readonly status: LocalImStatus | null;
  readonly serviceStatus: LocalImServiceStatus | null;
  readonly serviceActionBusy: boolean;
  readonly reconnecting: boolean;
  readonly errorBanner: string | null;
  readonly onOpenSettings?: () => void;
  readonly onStartService: () => void | Promise<void>;
  readonly onPickAndStartService: () => void | Promise<void>;
  readonly onPickProjectDir: () => void | Promise<unknown>;
  readonly onReconnect: () => void | Promise<void>;
  readonly onCopyText: (text: string, toastLabel?: string) => void;
}

export const ImOfflineWorkspace = memo(function ImOfflineWorkspace({
  status,
  serviceStatus,
  serviceActionBusy,
  reconnecting,
  errorBanner,
  onOpenSettings,
  onStartService,
  onPickAndStartService,
  onPickProjectDir,
  onReconnect,
  onCopyText,
}: ImOfflineWorkspaceProps): ReactElement {
  const disabledByUser = status?.enabled === false;
  const offlineErrorDetail = status?.error || errorBanner;
  const targetEngineUrl = status?.url ?? 'http://127.0.0.1:3890';

  return (
    <div className="flex flex-1 min-h-0 flex-col overflow-hidden">
      {/* Full-width workspace header bar */}
      <header className="flex shrink-0 flex-wrap items-center justify-between gap-4 border-b border-[var(--sf-border-subtle)] px-6 py-4">
        <div className="flex min-w-0 items-center gap-3">
          <div
            className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border ${
              disabledByUser
                ? 'border-sf-amber/25 bg-[var(--sf-amber-soft)] text-sf-amber'
                : 'border-sf-crimson/25 bg-[var(--sf-crimson-soft)] text-sf-crimson'
            }`}
          >
            <CosmicIcon glyph="agentIm" size={17} />
          </div>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-[15px] font-semibold tracking-tight text-sf-text">
                {disabledByUser ? 'Agent IM 桌面桥接已关闭' : '未连接到本地 Agent IM 引擎'}
              </h2>
              <StatusPill tone={disabledByUser ? 'amber' : 'crimson'} indicator="dot">
                {disabledByUser ? '已关闭' : '未连接'}
              </StatusPill>
            </div>
            <p className="mt-0.5 text-xs text-sf-muted">
              {disabledByUser
                ? '开启桥接后将自动连接本机 local-im-agent 守护进程，提供多助手、专题群组与主动推送体验。'
                : 'Spacefold Desk 通过本机回环自动连接 local-im-agent，守护进程启动后会自动恢复在线。'}
            </p>
          </div>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          {disabledByUser ? (
            <>
              {onOpenSettings ? (
                <SpacefoldButton
                  variant="primary"
                  size="sm"
                  icon="astrolabe"
                  onClick={onOpenSettings}
                >
                  前往设置开启桥接
                </SpacefoldButton>
              ) : null}
              <SpacefoldButton
                variant="secondary"
                size="sm"
                icon="orbitalSync"
                loading={reconnecting}
                disabled={serviceActionBusy}
                onClick={() => void onReconnect()}
              >
                立即重连
              </SpacefoldButton>
            </>
          ) : (
            <>
              {serviceStatus?.projectValid ? (
                <SpacefoldButton
                  variant="primary"
                  size="sm"
                  icon="pulsarOps"
                  loading={serviceActionBusy || serviceStatus.state === 'starting'}
                  disabled={serviceActionBusy || reconnecting}
                  onClick={() => void onStartService()}
                >
                  一键启动服务
                </SpacefoldButton>
              ) : (
                <SpacefoldButton
                  variant="primary"
                  size="sm"
                  icon="pulsarOps"
                  loading={serviceActionBusy}
                  disabled={serviceActionBusy || reconnecting}
                  onClick={() => void onPickAndStartService()}
                >
                  选择项目并启动
                </SpacefoldButton>
              )}
              <SpacefoldButton
                variant="secondary"
                size="sm"
                icon="orbitalSync"
                loading={reconnecting}
                disabled={serviceActionBusy}
                onClick={() => void onReconnect()}
              >
                立即重连
              </SpacefoldButton>
              {onOpenSettings ? (
                <SpacefoldButton
                  variant="ghost"
                  size="sm"
                  icon="astrolabe"
                  onClick={onOpenSettings}
                >
                  前往设置配置
                </SpacefoldButton>
              ) : null}
            </>
          )}
        </div>
      </header>

      {/* Full-bleed edge-to-edge diagnostic & quick-start workspace */}
      <div className="flex-1 overflow-y-auto px-6 py-6 space-y-6">
        {offlineErrorDetail && !disabledByUser ? (
          <div
            role="alert"
            className="flex items-start gap-2.5 rounded-xl border border-sf-crimson/25 bg-[var(--sf-crimson-soft)] px-4 py-3 text-xs leading-relaxed text-sf-crimson"
          >
            <CosmicIcon glyph="warning" size={15} className="mt-0.5 shrink-0" />
            <span className="font-mono break-all">{offlineErrorDetail}</span>
          </div>
        ) : null}

        <section
          aria-label="连接参数"
          className="grid grid-cols-[repeat(auto-fit,minmax(220px,1fr))] gap-3"
        >
          <div className="rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed px-4 py-3">
            <p className="text-[11px] font-medium text-sf-muted">目标回环地址</p>
            <code className="mt-1 block truncate font-mono text-xs text-sf-text">
              {targetEngineUrl}
            </code>
          </div>
          <div className="rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed px-4 py-3">
            <div className="flex items-center justify-between gap-2">
              <p className="text-[11px] font-medium text-sf-muted">本地项目目录</p>
              <button
                type="button"
                onClick={() => void onPickProjectDir()}
                className="text-[10.5px] font-medium text-sf-text/80 underline-offset-2 hover:text-sf-text hover:underline"
              >
                {serviceStatus?.projectPath ? '更换目录' : '选择目录'}
              </button>
            </div>
            <p
              title={serviceStatus?.projectPath || undefined}
              className={`mt-1 truncate font-mono text-xs ${
                serviceStatus?.projectPath && !serviceStatus.projectValid
                  ? 'text-sf-amber'
                  : 'text-sf-text'
              }`}
            >
              {serviceStatus?.projectPath || '未绑定（点击上方按钮选择 local-im-agent）'}
            </p>
          </div>
          <div className="rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed px-4 py-3">
            <p className="text-[11px] font-medium text-sf-muted">本地认证与运行模式</p>
            <p className="mt-1 text-xs font-medium text-sf-text">
              {status?.hasToken ? 'Token 已加密' : '未设 Token'} · 独立守护进程
            </p>
          </div>
        </section>

        {disabledByUser ? (
          <section
            aria-label="开启桌面桥接"
            className="border-t border-[var(--sf-border-subtle)] pt-5 space-y-2"
          >
            <h3 className="text-xs font-semibold tracking-tight text-sf-text">
              如何重新启用桌面桥接
            </h3>
            <p className="text-xs leading-relaxed text-sf-muted">
              当前已在设置中手动关闭 Agent IM 桌面桥接。点击右上角「前往设置开启桥接」打开开关后，Spacefold Desk 将自动重新连接本地{' '}
              <code className="font-mono text-sf-text">local-im-agent</code> 引擎并恢复会话同步。
            </p>
          </section>
        ) : (
          <section
            aria-label="快速启动指引"
            className="border-t border-[var(--sf-border-subtle)] pt-5 space-y-3"
          >
            <h3 className="text-xs font-semibold tracking-tight text-sf-text">
              桌面一键拉起或手动启动
            </h3>
            <p className="text-xs leading-relaxed text-sf-muted">
              绑定本机 <code className="font-mono text-sf-text">local-im-agent</code>{' '}
              项目目录后，可直接点击右上角一键后台启动（退出 Spacefold Desk 后守护进程仍可常驻运行）；也可以在终端手动运行。若服务端配置了{' '}
              <code className="font-mono text-sf-text">LOCAL_IM_TOKEN</code> 或{' '}
              <code className="font-mono text-sf-text">ADMIN_TOKEN</code>
              ，在系统设置的 Agent IM 卡片中填入一次即可加密保存。
            </p>
            <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed px-4 py-2.5">
              <code className="font-mono text-xs text-sf-text">npm start</code>
              <SpacefoldButton
                variant="ghost"
                size="xs"
                icon="holoCopy"
                onClick={() => onCopyText('npm start', '已复制启动命令')}
              >
                复制命令
              </SpacefoldButton>
            </div>
          </section>
        )}

        <section
          aria-label="就绪能力概览"
          className="border-t border-[var(--sf-border-subtle)] pt-5 space-y-3"
        >
          <h3 className="text-xs font-semibold tracking-tight text-sf-text">连接就绪后自动激活</h3>
          <div className="grid grid-cols-[repeat(auto-fit,minmax(220px,1fr))] gap-3">
            <div className="rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed px-4 py-3">
              <p className="text-xs font-semibold text-sf-text">独立助手与专题群</p>
              <p className="mt-1 text-[11.5px] leading-relaxed text-sf-muted">
                支持独立助手 DM 与 Forum 多专题隔离会话，顶栏实时切换后端、模型、推理强度与工作区。
              </p>
            </div>
            <div className="rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed px-4 py-3">
              <p className="text-xs font-semibold text-sf-text">交互卡片与工具追踪</p>
              <p className="mt-1 text-[11.5px] leading-relaxed text-sf-muted">
                原生渲染流式输出、可折叠 Tool Trace、写入审批卡片、
                <code className="font-mono text-sf-text">/</code> 命令面板与{' '}
                <code className="font-mono text-sf-text">file:///</code> 源码预览。
              </p>
            </div>
            <div className="rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed px-4 py-3">
              <p className="text-xs font-semibold text-sf-text">4 类主动推送频道</p>
              <p className="mt-1 text-[11.5px] leading-relaxed text-sf-muted">
                早报频道、系统告警、定时任务与情报雷达自动镜像入列，支持静音、置顶与引用追问。
              </p>
            </div>
          </div>
        </section>
      </div>
    </div>
  );
});
