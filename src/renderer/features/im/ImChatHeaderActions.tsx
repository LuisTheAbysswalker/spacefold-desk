import { memo, type ReactElement } from 'react';
import type { LocalImChat } from '../../../shared/local-im-types';
import { SpacefoldButton } from '../../components/ui';
import { isChatMuted } from './im-ui-utils';

export interface ImChatHeaderActionsProps {
  readonly chat: Pick<LocalImChat, 'mutedUntil' | 'pinnedRank'>;
  readonly entityLabel?: '会话' | '频道';
  readonly onToggleMute: () => void;
  readonly onTogglePin: () => void;
}

export const ImChatHeaderActions = memo(function ImChatHeaderActions({
  chat,
  entityLabel = '会话',
  onToggleMute,
  onTogglePin,
}: ImChatHeaderActionsProps): ReactElement {
  const muted = isChatMuted(chat);
  const pinned = chat.pinnedRank > 0;

  return (
    <>
      <SpacefoldButton
        variant="ghost"
        size="xs"
        icon="snoozeClock"
        aria-label={muted ? '取消静音' : `静音${entityLabel}`}
        title={muted ? '取消静音' : '静音 24 小时'}
        onClick={onToggleMute}
        className={muted ? 'text-sf-amber' : ''}
      />
      <button
        type="button"
        onClick={onTogglePin}
        title={pinned ? '取消置顶' : `置顶${entityLabel}`}
        aria-label={pinned ? '取消置顶' : `置顶${entityLabel}`}
        className={`h-7 rounded-lg border px-2 text-[11px] font-medium transition-colors ${
          pinned
            ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text'
            : 'border-transparent text-sf-muted hover:bg-sf-accent-soft hover:text-sf-text'
        }`}
      >
        {pinned ? '已置顶' : '置顶'}
      </button>
    </>
  );
});
