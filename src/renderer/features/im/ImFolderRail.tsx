import { memo, type ReactElement } from 'react';
import type { LocalImFolder, LocalImStatus } from '../../../shared/local-im-types';
import { CosmicIcon, SpacefoldButton } from '../../components/ui';
import { IM_FOLDERS } from './im-ui-utils';

export interface ImFolderCounts {
  readonly all: number;
  readonly chats: number;
  readonly topics: number;
  readonly channels: number;
  readonly approvalByFolder: Readonly<Record<LocalImFolder, boolean>>;
}

export interface ImFolderRailProps {
  readonly activeFolder: LocalImFolder;
  readonly counts: ImFolderCounts;
  readonly status: LocalImStatus | null;
  readonly onSelectFolder: (folder: LocalImFolder) => void;
  readonly onOpenCreateModal: () => void;
  readonly onOpenSettings?: () => void;
}

export const ImFolderRail = memo(function ImFolderRail({
  activeFolder,
  counts,
  status,
  onSelectFolder,
  onOpenCreateModal,
  onOpenSettings,
}: ImFolderRailProps): ReactElement {
  const connected = status?.connected === true;
  const enabled = status?.enabled !== false;

  return (
    <aside
      aria-label="Agent IM 会话分组"
      className="flex w-[66px] shrink-0 flex-col items-center justify-between border-r border-[var(--sf-border)] bg-sf-recessed py-3 px-1.5 select-none"
    >
      <div className="flex w-full flex-col items-center gap-2">
        {/* + 新建按钮 */}
        <button
          type="button"
          onClick={onOpenCreateModal}
          disabled={!connected}
          title="新建助手对话或专题群组"
          aria-label="新建助手对话或专题群组"
          className="sf-btn-primary flex h-9 w-9 items-center justify-center rounded-xl transition-transform duration-150 active:scale-[0.97] disabled:pointer-events-none"
        >
          <CosmicIcon glyph="plus" size={16} />
        </button>

        <div className="my-1 h-px w-6 bg-[var(--sf-border)]" />

        {/* Folder tabs */}
        <ul role="tablist" aria-label="IM 文件夹" className="flex w-full flex-col items-center gap-1">
          {IM_FOLDERS.map((folder) => {
            const active = activeFolder === folder.id;
            const unread = counts[folder.id];
            const hasApproval = counts.approvalByFolder[folder.id];
            return (
              <li key={folder.id} className="w-full">
                <button
                  type="button"
                  role="tab"
                  aria-selected={active}
                  title={folder.description}
                  onClick={() => onSelectFolder(folder.id)}
                  className={`relative flex w-full flex-col items-center justify-center gap-1.5 rounded-xl border py-2 px-1 transition-all duration-150 ${
                    active
                      ? 'border-[var(--sf-border-strong)] bg-sf-elevated text-sf-text shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]'
                      : 'border-transparent text-sf-muted hover:bg-sf-accent-soft hover:text-sf-text'
                  }`}
                >
                  {active ? (
                    <span
                      aria-hidden="true"
                      className="absolute left-0.5 top-1/2 h-4 w-[2.5px] -translate-y-1/2 rounded-full bg-sf-accent"
                    />
                  ) : null}
                  <CosmicIcon
                    glyph={folder.glyph}
                    size={16}
                    className={active ? 'text-sf-text' : 'text-sf-muted'}
                  />
                  <span className="text-[10px] font-medium leading-none">{folder.label}</span>

                  {unread > 0 || hasApproval ? (
                    <span
                      className={`pointer-events-none absolute right-1 top-1 flex h-4 min-w-[16px] items-center justify-center rounded-full px-1 text-[9px] font-semibold leading-none sf-tabular ${
                        hasApproval
                          ? 'bg-sf-amber text-[#0B0B0F]'
                          : active
                            ? 'bg-sf-accent text-sf-on-accent'
                            : 'border border-[var(--sf-border-strong)] bg-sf-elevated text-sf-text'
                      }`}
                    >
                      {unread > 99 ? '99+' : unread > 0 ? unread : '!'}
                    </span>
                  ) : null}
                </button>
              </li>
            );
          })}
        </ul>
      </div>

      {/* Bottom: Connection status indicator + Settings */}
      <div className="flex flex-col items-center gap-2">
        <div
          title={
            !enabled
              ? 'Agent IM 桥接已关闭'
              : connected
                ? `已连接本地引擎 (${status?.url ?? ''})${status?.activeRunsCount ? ` · ${status.activeRunsCount} 个运行中` : ''}`
                : status?.error || '未连接到 local-im-agent'
          }
          className="flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--sf-border-subtle)] bg-sf-surface"
        >
          <span className="relative flex h-2 w-2">
            {connected && (status?.activeRunsCount ?? 0) > 0 ? (
              <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-sf-emerald opacity-60" />
            ) : null}
            <span
              className={`relative inline-flex h-2 w-2 rounded-full ${
                !enabled
                  ? 'bg-sf-muted'
                  : connected
                    ? 'bg-sf-emerald'
                    : 'bg-sf-crimson'
              }`}
            />
          </span>
        </div>

        {onOpenSettings ? (
          <SpacefoldButton
            variant="ghost"
            size="xs"
            icon="astrolabe"
            aria-label="配置 Agent IM 引擎连接"
            title="前往设置配置 Agent IM"
            onClick={onOpenSettings}
          />
        ) : null}
      </div>
    </aside>
  );
});
