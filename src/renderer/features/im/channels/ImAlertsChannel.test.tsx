// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { LocalImChannelFeed } from '../../../../shared/local-im-types';
import { ImAlertsChannel } from './ImAlertsChannel';

type AlertsFeed = Extract<LocalImChannelFeed, { readonly kind: 'alerts' }>;

function makeFeed(alerts: AlertsFeed['alerts']): AlertsFeed {
  return {
    kind: 'alerts',
    channelId: 'channel:alerts',
    available: true,
    unackedCount: alerts.filter((a) => !a.acknowledgedAt).length,
    alerts,
    rules: [],
  };
}

describe('ImAlertsChannel aggregation & recovery', () => {
  it('groups repeated alerts by (ruleKey, scopeKey, ackState), shows occurrence badge, expands history, and dispatches ack_alert_group', () => {
    const onRunAction = vi.fn().mockResolvedValue(undefined);
    const onAskAssistant = vi.fn();

    const feed = makeFeed([
      {
        id: 84,
        ruleKey: 'channel_disconnected',
        scopeKey: 'feishu',
        severity: 'warn',
        title: 'Channel feishu disconnected',
        message: 'Channel feishu has been offline for 5066s.',
        delivered: true,
        occurrenceCount: 4,
        createdAt: '2026-12-28T09:00:00.000Z',
        createdAtMs: 1_798_448_400_000,
        lastSeenAt: '2026-12-28T10:00:00.000Z',
        lastSeenAtMs: 1_798_452_000_000,
      },
      {
        id: 82,
        ruleKey: 'channel_disconnected',
        scopeKey: 'feishu',
        severity: 'warn',
        title: 'Channel feishu disconnected',
        message: 'Channel feishu has been offline for 4022s.',
        delivered: true,
        occurrenceCount: 1,
        createdAt: '2026-12-28T08:40:00.000Z',
        createdAtMs: 1_798_447_200_000,
        lastSeenAt: '2026-12-28T08:40:00.000Z',
        lastSeenAtMs: 1_798_447_200_000,
      },
      {
        id: 83,
        ruleKey: 'channel_disconnected',
        scopeKey: 'slack',
        severity: 'warn',
        title: 'Channel slack disconnected',
        message: 'Channel slack has been offline for 4786s.',
        delivered: true,
        acknowledgedAt: '2026-12-28T10:10:00.000Z',
        resolvedAt: '2026-12-28T10:10:00.000Z',
        occurrenceCount: 3,
        createdAt: '2026-12-28T09:00:00.000Z',
        createdAtMs: 1_798_448_400_000,
        lastSeenAt: '2026-12-28T09:50:00.000Z',
        lastSeenAtMs: 1_798_451_400_000,
      },
    ]);

    render(
      <ImAlertsChannel
        data={feed}
        busyAction={null}
        disconnected={false}
        onRunAction={onRunAction}
        onAskAssistant={onAskAssistant}
      />,
    );

    // 3 raw alerts aggregate into 2 cards (1 open feishu group with ×5 次, 1 recovered slack card with ×3 次)
    expect(screen.getByRole('tab', { name: '告警记录 (2)' })).toBeInTheDocument();
    expect(screen.getByText('×5 次')).toBeInTheDocument();
    expect(screen.getByText('×3 次')).toBeInTheDocument();
    expect(screen.getByText('已恢复')).toBeInTheDocument();

    // Expand multi-row history reveals the older row
    expect(screen.queryByText('Channel feishu has been offline for 4022s.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '展开记录 (2) ▾' }));
    expect(screen.getByText('Channel feishu has been offline for 4022s.')).toBeInTheDocument();

    // Multi-row ack button calls ack_alert_group atomically
    fireEvent.click(screen.getByRole('button', { name: '确认整组 (2)' }));
    expect(onRunAction).toHaveBeenCalledWith('ack_group:channel_disconnected:feishu', {
      type: 'ack_alert_group',
      ruleKey: 'channel_disconnected',
      scopeKey: 'feishu',
    });

    // Assistant handoff includes occurrence count summary
    const askButtons = screen.getAllByRole('button', { name: '让主助手排查 →' });
    fireEvent.click(askButtons[0]!);
    expect(onAskAssistant).toHaveBeenCalledWith(expect.stringContaining('累计 5 次'));
  });
});
