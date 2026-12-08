import { memo, type FormEvent, type ReactElement, type RefObject } from 'react';
import { CosmicIcon, SpacefoldButton, SpacefoldOrb } from '../../components/ui';
import { SlackAvatar } from './SlackAvatar';
import type { ActiveMentionQuery, SlackMentionOption } from './slack-mentions';

export interface SlackLinkPopoverProps {
  readonly linkLabelInput: string;
  readonly linkUrlInput: string;
  readonly linkUrlError: string | null;
  readonly linkUrlInputRef: RefObject<HTMLInputElement | null>;
  readonly onChangeLabel: (value: string) => void;
  readonly onChangeUrl: (value: string) => void;
  readonly onCancel: () => void;
  readonly onSubmit: (event: FormEvent<HTMLFormElement>) => void;
}

export const SlackLinkPopover = memo(function SlackLinkPopover({
  linkLabelInput,
  linkUrlInput,
  linkUrlError,
  linkUrlInputRef,
  onChangeLabel,
  onChangeUrl,
  onCancel,
  onSubmit,
}: SlackLinkPopoverProps): ReactElement {
  return (
    <div
      role="dialog"
      aria-label="插入 Slack 链接"
      className="sf-popover absolute bottom-full left-0 z-30 mb-2 w-[360px] max-w-full rounded-2xl border border-[var(--sf-border-strong)] p-3 shadow-sf-glass"
    >
      <form onSubmit={onSubmit} className="space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <span className="text-[11px] font-semibold text-sf-text">插入 Slack 链接</span>
          <span className="font-mono text-[10px] text-sf-muted">&lt;url|文本&gt;</span>
        </div>
        <div className="space-y-1.5">
          <label className="block space-y-1">
            <span className="block text-[10.5px] text-sf-muted">显示文本（可选）</span>
            <input
              type="text"
              value={linkLabelInput}
              onChange={(e) => onChangeLabel(e.target.value)}
              aria-label="链接显示文本"
              placeholder="例如：PR #747"
              className="sf-input h-8 w-full rounded-xl px-2.5 text-xs"
            />
          </label>
          <label className="block space-y-1">
            <span className="block text-[10.5px] text-sf-muted">链接地址</span>
            <input
              ref={linkUrlInputRef}
              type="text"
              value={linkUrlInput}
              onChange={(e) => onChangeUrl(e.target.value)}
              aria-label="链接地址"
              placeholder="https://github.com/..."
              className="sf-input h-8 w-full rounded-xl px-2.5 font-mono text-xs"
            />
          </label>
          {linkUrlError ? <p className="text-[11px] text-sf-crimson">{linkUrlError}</p> : null}
        </div>
        <div className="flex items-center justify-end gap-1.5 pt-0.5">
          <SpacefoldButton type="button" variant="ghost" size="xs" onClick={onCancel}>
            取消
          </SpacefoldButton>
          <SpacefoldButton type="submit" variant="primary" size="xs">
            插入链接
          </SpacefoldButton>
        </div>
      </form>
    </div>
  );
});

export interface SlackMentionPopoverProps {
  readonly activeMention: ActiveMentionQuery | null;
  readonly mentionTargetsCount: number;
  readonly mentionDirectoryCounts: {
    readonly userCount: number;
    readonly groupCount: number;
  };
  readonly loadingMentionTargets: boolean;
  readonly visibleMentionOptions: readonly SlackMentionOption[];
  readonly safeMentionIndex: number;
  readonly mentionOptionRefs: RefObject<Record<number, HTMLButtonElement | null>>;
  readonly onHoverIndex: (index: number) => void;
  readonly onSelectOption: (option: SlackMentionOption) => void;
  readonly onRefreshTargets: () => void;
}

export const SlackMentionPopover = memo(function SlackMentionPopover({
  activeMention,
  mentionTargetsCount,
  mentionDirectoryCounts,
  loadingMentionTargets,
  visibleMentionOptions,
  safeMentionIndex,
  mentionOptionRefs,
  onHoverIndex,
  onSelectOption,
  onRefreshTargets,
}: SlackMentionPopoverProps): ReactElement {
  return (
    <div
      role="dialog"
      aria-label="提及成员或群组选择器"
      className="sf-popover absolute bottom-full left-0 z-30 mb-2 w-[380px] max-w-full rounded-2xl border border-[var(--sf-border-strong)] shadow-sf-glass"
    >
      <div className="flex items-center justify-between gap-2 border-b border-[var(--sf-border-subtle)] px-3 py-2">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-[11px] font-semibold text-sf-text">提及成员或群组</span>
          {mentionTargetsCount > 0 ? (
            <span className="truncate text-[10.5px] text-sf-muted sf-tabular">
              {mentionDirectoryCounts.userCount} 人 · {mentionDirectoryCounts.groupCount} 组
            </span>
          ) : null}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <span className="hidden text-[10px] text-sf-muted sm:inline">
            ↑↓ 选择 · Enter 插入
          </span>
          <button
            type="button"
            aria-label="刷新工作区成员与群组"
            title="从 Slack 重新同步工作区成员与群组列表"
            disabled={loadingMentionTargets}
            onMouseDown={(e) => e.preventDefault()}
            onClick={onRefreshTargets}
            className="inline-flex h-6 w-6 items-center justify-center rounded-lg border border-[var(--sf-border-subtle)] bg-sf-recessed text-sf-muted transition hover:border-[var(--sf-border)] hover:text-sf-text disabled:opacity-50"
          >
            {loadingMentionTargets ? (
              <SpacefoldOrb size={12} />
            ) : (
              <CosmicIcon glyph="orbitalSync" size={12} />
            )}
          </button>
        </div>
      </div>

      {visibleMentionOptions.length > 0 ? (
        <div
          role="listbox"
          aria-label="可提及的成员与群组"
          className="max-h-[248px] overflow-y-auto p-1.5 space-y-0.5"
        >
          {visibleMentionOptions.map((option, idx) => {
            const isActive = idx === safeMentionIndex;
            const secondaryText =
              option.kind === 'user'
                ? [
                    option.handle &&
                    option.handle.toLowerCase() !== option.displayName.toLowerCase()
                      ? `@${option.handle}`
                      : null,
                    option.subtitle,
                  ]
                    .filter(Boolean)
                    .join(' · ')
                : option.subtitle ?? '';
            const avatarGlyph =
              option.kind === 'usergroup'
                ? '@'
                : option.kind === 'broadcast'
                  ? '!'
                  : option.displayName.trim().charAt(0).toUpperCase() || '?';

            return (
              <button
                key={`${option.kind}:${option.id}`}
                ref={(el) => {
                  mentionOptionRefs.current[idx] = el;
                }}
                type="button"
                role="option"
                aria-selected={isActive}
                onMouseEnter={() => onHoverIndex(idx)}
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => onSelectOption(option)}
                className={`flex w-full items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-left transition-colors ${
                  isActive
                    ? 'bg-sf-accent-soft text-sf-text'
                    : 'text-sf-text hover:bg-sf-recessed'
                }`}
              >
                {option.kind === 'user' ? (
                  <SlackAvatar
                    name={option.displayName}
                    avatarUrl={option.avatarUrl}
                    sizeClass="h-7 w-7 text-[11px]"
                    radiusClass="rounded-lg"
                  />
                ) : (
                  <span
                    aria-hidden="true"
                    className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border text-[11px] font-semibold ${
                      option.kind === 'usergroup'
                        ? 'border-[var(--sf-border)] bg-sf-accent-soft font-mono text-sf-text'
                        : 'border-sf-amber/25 bg-[var(--sf-amber-soft)] font-mono text-sf-amber'
                    }`}
                  >
                    {avatarGlyph}
                  </span>
                )}

                <span className="min-w-0 flex-1">
                  <span className="block truncate text-xs font-medium text-sf-text">
                    {option.kind === 'user' ? option.displayName : `@${option.displayName}`}
                  </span>
                  {secondaryText ? (
                    <span className="block truncate text-[10.5px] text-sf-muted">
                      {secondaryText}
                    </span>
                  ) : null}
                </span>

                <span className="flex shrink-0 items-center gap-1">
                  {option.inCurrentContext ? (
                    <span className="rounded-md bg-sf-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-sf-text">
                      当前对话
                    </span>
                  ) : null}
                  {option.kind === 'usergroup' ? (
                    <span className="rounded-md border border-[var(--sf-border)] bg-sf-recessed px-1.5 py-0.5 text-[10px] text-sf-muted">
                      群组
                    </span>
                  ) : option.kind === 'broadcast' ? (
                    <span className="rounded-md border border-sf-amber/25 bg-[var(--sf-amber-soft)] px-1.5 py-0.5 text-[10px] text-sf-amber">
                      频道
                    </span>
                  ) : option.isBot ? (
                    <span className="rounded-md border border-[var(--sf-border-subtle)] bg-sf-recessed px-1.5 py-0.5 font-mono text-[10px] text-sf-muted">
                      Bot
                    </span>
                  ) : null}
                </span>
              </button>
            );
          })}
        </div>
      ) : (
        <div className="flex items-center justify-between gap-2 px-3 py-4 text-[11px] text-sf-muted">
          <span>
            {loadingMentionTargets
              ? '正在读取工作区成员与群组…'
              : activeMention && activeMention.query.length > 0
                ? `未找到匹配 “@${activeMention.query}” 的成员或群组`
                : '本地暂未缓存工作区成员或群组'}
          </span>
          {!loadingMentionTargets ? (
            <SpacefoldButton
              type="button"
              variant="secondary"
              size="xs"
              onMouseDown={(e) => e.preventDefault()}
              onClick={onRefreshTargets}
            >
              同步通讯录
            </SpacefoldButton>
          ) : null}
        </div>
      )}
    </div>
  );
});
