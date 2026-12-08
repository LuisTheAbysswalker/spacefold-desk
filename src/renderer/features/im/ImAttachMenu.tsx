import { memo, type ReactElement, type RefObject } from 'react';
import { CosmicIcon } from '../../components/ui';

export interface ImAttachMenuProps {
  readonly open: boolean;
  readonly disabled: boolean;
  readonly menuRef: RefObject<HTMLDivElement | null>;
  readonly onToggleOpen: () => void;
  readonly onPickFiles: () => void;
  readonly onToggleSlashPalette: () => void;
  readonly onInsertQuickCommand: (cmd: string) => void;
}

export const ImAttachMenu = memo(function ImAttachMenu({
  open,
  disabled,
  menuRef,
  onToggleOpen,
  onPickFiles,
  onToggleSlashPalette,
  onInsertQuickCommand,
}: ImAttachMenuProps): ReactElement {
  return (
    <div ref={menuRef} className="relative shrink-0">
      <button
        type="button"
        disabled={disabled}
        aria-label="添加图片或文件附件"
        aria-expanded={open}
        aria-haspopup="menu"
        title="附件与快捷操作（也可直接 ⌘V 粘贴或拖拽文件）"
        onClick={onToggleOpen}
        className={`flex h-9 w-9 items-center justify-center rounded-full transition-colors disabled:pointer-events-none disabled:opacity-45 ${
          open
            ? 'bg-sf-accent-soft text-sf-text'
            : 'text-sf-muted hover:bg-sf-accent-soft hover:text-sf-text'
        }`}
      >
        <svg
          width="19"
          height="19"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48" />
        </svg>
      </button>

      {open ? (
        <div
          role="menu"
          aria-label="附件与快捷操作菜单"
          className="sf-popover absolute bottom-full left-0 z-30 mb-2.5 w-[204px] rounded-2xl border border-[var(--sf-border-strong)] p-1.5 shadow-sf-glass"
        >
          <button
            type="button"
            role="menuitem"
            onClick={onPickFiles}
            className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-[13px] font-medium text-sf-text transition-colors hover:bg-sf-accent-soft"
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="shrink-0 text-sf-muted"
              aria-hidden="true"
            >
              <rect x="3" y="3" width="18" height="18" rx="3" />
              <circle cx="8.5" cy="8.5" r="1.5" />
              <path d="M21 15l-5-5L5 21" />
            </svg>
            <span>图片或文件</span>
          </button>

          <button
            type="button"
            role="menuitem"
            onClick={onToggleSlashPalette}
            className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-[13px] font-medium text-sf-text transition-colors hover:bg-sf-accent-soft"
          >
            <svg
              width="16"
              height="16"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.75"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="shrink-0 text-sf-muted"
              aria-hidden="true"
            >
              <path d="M7 20l10-16" />
            </svg>
            <span>斜杠指令面板</span>
          </button>

          <div className="my-1 h-px bg-[var(--sf-border-subtle)]" />

          <button
            type="button"
            role="menuitem"
            onClick={() => onInsertQuickCommand('/m')}
            className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-[13px] font-medium text-sf-text transition-colors hover:bg-sf-accent-soft"
          >
            <CosmicIcon glyph="sparkle" size={15} className="shrink-0 text-sf-muted" />
            <span>切换模型 (/m)</span>
          </button>

          <button
            type="button"
            role="menuitem"
            onClick={() => onInsertQuickCommand('/status')}
            className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-[13px] font-medium text-sf-text transition-colors hover:bg-sf-accent-soft"
          >
            <CosmicIcon glyph="pulsarOps" size={15} className="shrink-0 text-sf-muted" />
            <span>会话状态 (/status)</span>
          </button>

          <button
            type="button"
            role="menuitem"
            onClick={() => onInsertQuickCommand('/compact')}
            className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-[13px] font-medium text-sf-text transition-colors hover:bg-sf-accent-soft"
          >
            <CosmicIcon glyph="stellarVault" size={15} className="shrink-0 text-sf-muted" />
            <span>压缩上下文 (/compact)</span>
          </button>
        </div>
      ) : null}
    </div>
  );
});
