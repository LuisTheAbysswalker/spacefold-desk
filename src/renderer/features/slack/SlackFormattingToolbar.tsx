import type { ReactElement } from 'react';
import type { SlackFormatCommand } from '../../../shared/slack-rich-text';

export interface SlackFormattingToolbarProps {
  readonly previewMode: boolean;
  readonly disabled: boolean;
  readonly linkPopoverOpen: boolean;
  readonly hasDraftText: boolean;
  readonly onFormat: (command: SlackFormatCommand) => void;
  readonly onToggleLinkPopover: () => void;
  readonly onTogglePreview: () => void;
}

interface FormatButtonSpec {
  readonly command: SlackFormatCommand;
  readonly label: string;
  readonly shortcut: string;
  readonly renderIcon: () => ReactElement;
}

const INLINE_STYLE_BUTTONS: readonly FormatButtonSpec[] = [
  {
    command: 'bold',
    label: '加粗',
    shortcut: '⌘B',
    renderIcon: () => <span className="font-serif text-[13px] font-bold leading-none">B</span>,
  },
  {
    command: 'italic',
    label: '斜体',
    shortcut: '⌘I',
    renderIcon: () => <span className="font-serif text-[13px] italic leading-none">I</span>,
  },
  {
    command: 'strike',
    label: '删除线',
    shortcut: '⌘⇧X',
    renderIcon: () => (
      <span className="font-serif text-[13px] line-through leading-none">S</span>
    ),
  },
];

const LIST_BUTTONS: readonly FormatButtonSpec[] = [
  {
    command: 'ordered',
    label: '有序列表',
    shortcut: '⌘⇧7',
    renderIcon: () => (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
          d="M2.5 3.8H3.8V6.2M2.4 6.2H4.3M2.4 10.1C2.4 9.5 2.9 9.2 3.4 9.2C3.9 9.2 4.3 9.5 4.3 10C4.3 10.6 3.7 10.9 2.4 12.1H4.4"
          stroke="currentColor"
          strokeWidth="1.25"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
        <path
          d="M7 4.8H13.5M7 8.2H13.5M7 11.6H13.5"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
        />
      </svg>
    ),
  },
  {
    command: 'bullet',
    label: '无序列表',
    shortcut: '⌘⇧8',
    renderIcon: () => (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <circle cx="3.3" cy="4.6" r="1.15" fill="currentColor" />
        <circle cx="3.3" cy="8.1" r="1.15" fill="currentColor" />
        <circle cx="3.3" cy="11.6" r="1.15" fill="currentColor" />
        <path
          d="M6.8 4.6H13.5M6.8 8.1H13.5M6.8 11.6H13.5"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
        />
      </svg>
    ),
  },
];

const BLOCK_AND_CODE_BUTTONS: readonly FormatButtonSpec[] = [
  {
    command: 'quote',
    label: '引用',
    shortcut: '⌘⇧9',
    renderIcon: () => (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
          d="M3.2 3.5V12.5"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
        />
        <path
          d="M6.5 5.2H13.2M6.5 8.2H12.2M6.5 11.2H10.8"
          stroke="currentColor"
          strokeWidth="1.4"
          strokeLinecap="round"
        />
      </svg>
    ),
  },
  {
    command: 'code',
    label: '行内代码',
    shortcut: '⌘E',
    renderIcon: () => (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <path
          d="M5.5 4.8L2.4 8L5.5 11.2M10.5 4.8L13.6 8L10.5 11.2M8.9 3.8L7.1 12.2"
          stroke="currentColor"
          strokeWidth="1.35"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    ),
  },
  {
    command: 'codeblock',
    label: '代码块',
    shortcut: '⌘⇧C',
    renderIcon: () => (
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
        <rect
          x="2.1"
          y="2.6"
          width="11.8"
          height="10.8"
          rx="2.1"
          stroke="currentColor"
          strokeWidth="1.25"
        />
        <path
          d="M6.2 6.1L4.4 8L6.2 9.9M9.8 6.1L11.6 8L9.8 9.9"
          stroke="currentColor"
          strokeWidth="1.3"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    ),
  },
];

export function SlackFormattingToolbar({
  previewMode,
  disabled,
  linkPopoverOpen,
  hasDraftText,
  onFormat,
  onToggleLinkPopover,
  onTogglePreview,
}: SlackFormattingToolbarProps): ReactElement {
  const buttonsDisabled = disabled || previewMode;

  const renderFormatButton = (spec: FormatButtonSpec): ReactElement => (
    <button
      key={spec.command}
      type="button"
      aria-label={spec.label}
      title={`${spec.label} (${spec.shortcut})`}
      disabled={buttonsDisabled}
      onMouseDown={(e) => e.preventDefault()}
      onClick={() => onFormat(spec.command)}
      className="inline-flex h-6 w-6 items-center justify-center rounded-md text-sf-muted transition-colors hover:bg-sf-recessed hover:text-sf-text disabled:cursor-not-allowed disabled:opacity-40"
    >
      {spec.renderIcon()}
    </button>
  );

  return (
    <div
      role="toolbar"
      aria-label="Slack 富文本格式工具栏"
      className="flex flex-wrap items-center justify-between gap-2 rounded-t-2xl border-b border-[var(--sf-border-subtle)] bg-sf-surface px-2.5 py-1"
    >
      <div className="flex flex-wrap items-center gap-0.5">
        {INLINE_STYLE_BUTTONS.map(renderFormatButton)}

        <span aria-hidden="true" className="mx-1 h-3.5 w-px bg-[var(--sf-border-subtle)]" />

        <button
          type="button"
          aria-label="插入链接"
          aria-expanded={linkPopoverOpen}
          aria-haspopup="dialog"
          title="插入链接 (⌘K · 或选中文本直接粘贴链接)"
          disabled={buttonsDisabled}
          onMouseDown={(e) => e.preventDefault()}
          onClick={onToggleLinkPopover}
          className={`inline-flex h-6 w-6 items-center justify-center rounded-md transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
            linkPopoverOpen
              ? 'bg-sf-accent-soft text-sf-text'
              : 'text-sf-muted hover:bg-sf-recessed hover:text-sf-text'
          }`}
        >
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true">
            <path
              d="M6.7 9.3L9.3 6.7M7.4 4.8L8.8 3.4C9.8 2.4 11.4 2.4 12.4 3.4C13.4 4.4 13.4 6 12.4 7L11 8.4M8.6 11.2L7.2 12.6C6.2 13.6 4.6 13.6 3.6 12.6C2.6 11.6 2.6 10 3.6 9L5 7.6"
              stroke="currentColor"
              strokeWidth="1.35"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </button>

        <span aria-hidden="true" className="mx-1 h-3.5 w-px bg-[var(--sf-border-subtle)]" />

        {LIST_BUTTONS.map(renderFormatButton)}

        <span aria-hidden="true" className="mx-1 h-3.5 w-px bg-[var(--sf-border-subtle)]" />

        {BLOCK_AND_CODE_BUTTONS.map(renderFormatButton)}
      </div>

      <button
        type="button"
        aria-pressed={previewMode}
        aria-label={previewMode ? '返回编辑回复' : '预览 Slack 富文本效果'}
        disabled={disabled || (!previewMode && !hasDraftText)}
        onMouseDown={(e) => e.preventDefault()}
        onClick={onTogglePreview}
        title="切换实时 Slack 富文本预览（支持 *加粗* _斜体_ ~删除线~ 列表、引用、代码块、链接与 @提及）"
        className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition disabled:cursor-not-allowed disabled:opacity-40 ${
          previewMode
            ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text'
            : 'border-transparent text-sf-muted hover:border-[var(--sf-border-subtle)] hover:bg-sf-recessed hover:text-sf-text'
        }`}
      >
        <span>{previewMode ? '返回编辑' : '预览'}</span>
      </button>
    </div>
  );
}
