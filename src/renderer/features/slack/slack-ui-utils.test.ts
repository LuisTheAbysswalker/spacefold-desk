import { describe, expect, it } from 'vitest';
import type { SlackTodoItem } from '../../../shared/types';
import {
  aggregateTodosByConversation,
  buildSlackContextMessagePermalink,
  groupClustersByChannel,
  groupTodosByChannel,
  isCompletedAggregateFilter,
  resolveConversationAggregateKey,
  resolveFallbackSelectedTodoId,
  shouldAggregateSlackFilter,
  type SelectableSlackEntry,
} from './slack-ui-utils';

function makeTodo(overrides: Partial<SlackTodoItem> & { readonly id: number }): SlackTodoItem {
  const createdAt = overrides.messageCreatedAt ?? 1_733_300_000_000 + overrides.id * 1_000;
  return {
    source: 'mention',
    channelId: 'C_ENG',
    channelName: 'engineering',
    channelType: 'channel',
    messageTs: `${Math.floor(createdAt / 1000)}.000100`,
    threadTs: null,
    senderId: 'U_ALICE',
    senderName: 'Alice',
    displayText: `Message #${overrides.id}`,
    permalink: null,
    hasFiles: false,
    status: 'done',
    snoozedUntil: null,
    replyTs: null,
    replyText: null,
    note: null,
    messageCreatedAt: createdAt,
    updatedAt: createdAt,
    ...overrides,
  };
}

describe('slack-ui-utils conversation aggregation', () => {
  it('enables thread/conversation aggregation across all Slack todo statuses', () => {
    expect(shouldAggregateSlackFilter('pending')).toBe(true);
    expect(shouldAggregateSlackFilter('snoozed')).toBe(true);
    expect(shouldAggregateSlackFilter('done')).toBe(true);
    expect(shouldAggregateSlackFilter('replied')).toBe(true);
    expect(shouldAggregateSlackFilter('ignored')).toBe(true);
    expect(isCompletedAggregateFilter('done')).toBe(true);
    expect(isCompletedAggregateFilter('replied')).toBe(true);
    expect(isCompletedAggregateFilter('ignored')).toBe(true);
    expect(isCompletedAggregateFilter('pending')).toBe(false);
    expect(isCompletedAggregateFilter('snoozed')).toBe(false);
  });

  it('resolves DM thread keys distinctly by threadTs, top-level DMs by channelId, and channel keys by threadTs || messageTs', () => {
    const dmTopLevel = makeTodo({
      id: 1,
      source: 'dm',
      channelId: 'D_BOB',
      channelName: 'Bob',
      channelType: 'im',
      messageTs: '1733300100.000100',
      threadTs: null,
    });
    const dmThreaded = makeTodo({
      id: 5,
      source: 'dm',
      channelId: 'D_BOB',
      channelName: 'Bob',
      channelType: 'im',
      messageTs: '1733300105.000100',
      threadTs: '1733300050.000100',
    });
    const threadReply = makeTodo({
      id: 2,
      channelId: 'C_OPS',
      messageTs: '1733300200.000200',
      threadTs: '1733300000.000100',
    });
    const blankThreadTs = makeTodo({
      id: 3,
      channelId: 'C_OPS',
      messageTs: '1733300300.000300',
      threadTs: '   ',
    });
    const rootMessage = makeTodo({
      id: 4,
      channelId: 'C_OPS',
      messageTs: '1733300000.000100',
      threadTs: null,
    });

    expect(resolveConversationAggregateKey(dmTopLevel)).toBe('dm:D_BOB');
    expect(resolveConversationAggregateKey(dmThreaded)).toBe('thread:D_BOB:1733300050.000100');
    expect(resolveConversationAggregateKey(threadReply)).toBe('thread:C_OPS:1733300000.000100');
    expect(resolveConversationAggregateKey(rootMessage)).toBe('thread:C_OPS:1733300000.000100');
    expect(resolveConversationAggregateKey(blankThreadTs)).toBe('thread:C_OPS:1733300300.000300');
  });

  it('isolates separate DM threads while grouping a DM root with its thread replies', () => {
    const prARoot = makeTodo({
      id: 50,
      source: 'dm',
      channelId: 'D_BOT',
      channelName: 'Bot',
      channelType: 'im',
      messageTs: '1733300010.000100',
      threadTs: null,
      status: 'pending',
      messageCreatedAt: 1_000,
    });
    const prAReply = makeTodo({
      id: 51,
      source: 'dm',
      channelId: 'D_BOT',
      channelName: 'Bot',
      channelType: 'im',
      messageTs: '1733300015.000100',
      threadTs: '1733300010.000100',
      status: 'pending',
      messageCreatedAt: 2_000,
    });
    const prBReply = makeTodo({
      id: 52,
      source: 'dm',
      channelId: 'D_BOT',
      channelName: 'Bot',
      channelType: 'im',
      messageTs: '1733300025.000100',
      threadTs: '1733300020.000100',
      status: 'pending',
      messageCreatedAt: 3_000,
    });

    const clusters = aggregateTodosByConversation([prARoot, prAReply, prBReply]);
    expect(clusters).toHaveLength(2);
    expect(clusters[0]?.key).toBe('thread:D_BOT:1733300020.000100');
    expect(clusters[0]?.isThreadCluster).toBe(true);
    expect(clusters[0]?.items.map((item) => item.id)).toEqual([52]);
    expect(clusters[1]?.key).toBe('thread:D_BOT:1733300010.000100');
    expect(clusters[1]?.isThreadCluster).toBe(true);
    expect(clusters[1]?.items.map((item) => item.id)).toEqual([50, 51]);
  });

  it('aggregates DMs by channelId even across bot renames and keeps items oldest -> newest', () => {
    const oldest = makeTodo({
      id: 10,
      source: 'dm',
      channelId: 'D_DEPLOY_BOT',
      channelName: 'Deploy Bot Legacy',
      channelType: 'im',
      senderId: 'B_DEPLOY',
      senderName: 'Deploy Bot v1',
      messageTs: '1733300100.000100',
      messageCreatedAt: 1_000,
    });
    const newest = makeTodo({
      id: 12,
      source: 'dm',
      channelId: 'D_DEPLOY_BOT',
      channelName: 'Deploy Bot',
      channelType: 'im',
      senderId: 'B_DEPLOY',
      senderName: 'Deploy Bot v2',
      messageTs: '1733300300.000300',
      messageCreatedAt: 3_000,
    });
    const middle = makeTodo({
      id: 11,
      source: 'dm',
      channelId: 'D_DEPLOY_BOT',
      channelName: 'Deploy Bot',
      channelType: 'im',
      senderId: 'B_DEPLOY',
      senderName: 'Deploy Bot v2',
      messageTs: '1733300200.000200',
      messageCreatedAt: 2_000,
    });

    const clusters = aggregateTodosByConversation([middle, oldest, newest]);
    expect(clusters).toHaveLength(1);
    const cluster = clusters[0]!;
    expect(cluster.key).toBe('dm:D_DEPLOY_BOT');
    expect(cluster.isDm).toBe(true);
    expect(cluster.representative.id).toBe(12);
    expect(cluster.latestCreatedAt).toBe(3_000);
    expect(cluster.items.map((item) => item.id)).toEqual([10, 11, 12]);
    expect(cluster.participantNames).toEqual(['Deploy Bot v2', 'Deploy Bot v1']);
  });

  it('aggregates channel messages by threadTs || messageTs, deduplicates participants newest-first, and sorts clusters newest-first', () => {
    const threadRoot = makeTodo({
      id: 21,
      channelId: 'C_ENG',
      channelName: 'engineering',
      senderName: 'Alice',
      messageTs: '1733300000.000100',
      threadTs: null,
      messageCreatedAt: 1_000,
    });
    const threadReply1 = makeTodo({
      id: 22,
      channelId: 'C_ENG',
      channelName: 'engineering',
      senderName: 'Bob',
      messageTs: '1733300100.000200',
      threadTs: '1733300000.000100',
      messageCreatedAt: 2_000,
    });
    const threadReply2 = makeTodo({
      id: 23,
      channelId: 'C_ENG',
      channelName: 'engineering',
      senderName: 'Alice',
      messageTs: '1733300200.000300',
      threadTs: '1733300000.000100',
      messageCreatedAt: 4_000,
    });
    const otherThreadSameTimeHigherId = makeTodo({
      id: 30,
      channelId: 'C_ENG',
      channelName: 'engineering',
      senderName: 'Carol',
      messageTs: '1733300200.000900',
      threadTs: '1733300200.000900',
      messageCreatedAt: 4_000,
    });
    const olderThread = makeTodo({
      id: 25,
      channelId: 'C_OPS',
      channelName: 'ops',
      senderName: 'Dave',
      messageTs: '1733300050.000100',
      threadTs: null,
      messageCreatedAt: 1_500,
    });

    const clusters = aggregateTodosByConversation([
      threadReply1,
      olderThread,
      threadRoot,
      threadReply2,
      otherThreadSameTimeHigherId,
    ]);

    expect(clusters.map((c) => c.key)).toEqual([
      'thread:C_ENG:1733300200.000900',
      'thread:C_ENG:1733300000.000100',
      'thread:C_OPS:1733300050.000100',
    ]);

    const mainThread = clusters[1]!;
    expect(mainThread.isDm).toBe(false);
    expect(mainThread.representative.id).toBe(23);
    expect(mainThread.items.map((item) => item.id)).toEqual([21, 22, 23]);
    expect(mainThread.participantNames).toEqual(['Alice', 'Bob']);
  });

  it('groups conversation clusters by channel with DM bucket and totalMessageCount while preserving groupTodosByChannel', () => {
    const items: readonly SlackTodoItem[] = [
      makeTodo({
        id: 1,
        source: 'dm',
        channelId: 'D_ALICE',
        channelName: 'Alice',
        channelType: 'im',
        senderName: 'Alice',
        messageCreatedAt: 1_000,
      }),
      makeTodo({
        id: 2,
        source: 'dm',
        channelId: 'D_ALICE',
        channelName: 'Alice',
        channelType: 'im',
        senderName: 'Alice',
        messageCreatedAt: 5_000,
      }),
      makeTodo({
        id: 3,
        source: 'dm',
        channelId: 'D_BOB',
        channelName: 'Bob',
        channelType: 'im',
        senderName: 'Bob',
        messageCreatedAt: 3_000,
      }),
      makeTodo({
        id: 4,
        channelId: 'C_ENG',
        channelName: 'eng-old',
        senderName: 'Carol',
        messageTs: '1733300000.000100',
        threadTs: '1733300000.000100',
        messageCreatedAt: 2_000,
      }),
      makeTodo({
        id: 5,
        channelId: 'C_ENG',
        channelName: 'eng-renamed',
        senderName: 'Dave',
        messageTs: '1733300100.000200',
        threadTs: '1733300000.000100',
        messageCreatedAt: 4_000,
      }),
    ];

    const clusters = aggregateTodosByConversation(items);
    const clusterGroups = groupClustersByChannel(clusters);

    expect(clusterGroups).toHaveLength(2);
    expect(clusterGroups[0]).toMatchObject({
      key: '__dm__',
      label: '私信 DM',
      isDmGroup: true,
      latestCreatedAt: 5_000,
      totalMessageCount: 3,
    });
    expect(clusterGroups[0]!.clusters.map((c) => c.key)).toEqual(['dm:D_ALICE', 'dm:D_BOB']);

    expect(clusterGroups[1]).toMatchObject({
      key: 'C_ENG',
      label: '#eng-renamed',
      isDmGroup: false,
      latestCreatedAt: 4_000,
      totalMessageCount: 2,
    });
    expect(clusterGroups[1]!.clusters).toHaveLength(1);

    // Existing groupTodosByChannel remains intact and un-collapsed
    const flatGroups = groupTodosByChannel(items);
    expect(flatGroups[0]!.items).toHaveLength(3);
    expect(flatGroups[1]!.items).toHaveLength(2);
  });

  it('builds verified per-message Slack permalinks and fails closed on non-Slack origins', () => {
    expect(
      buildSlackContextMessagePermalink(
        'https://acme.slack.com/archives/C123/p1700000001000100',
        'C123',
        '1700000015.000200',
        '1700000001.000100',
      ),
    ).toBe(
      'https://acme.slack.com/archives/C123/p1700000015000200?thread_ts=1700000001.000100&cid=C123',
    );
    expect(
      buildSlackContextMessagePermalink(
        'https://acme.slack.com/archives/D99/p1700000001000100',
        'D99',
        '1700000015.000200',
        null,
      ),
    ).toBe('https://acme.slack.com/archives/D99/p1700000015000200');
    expect(
      buildSlackContextMessagePermalink(
        'https://evil.example.com/archives/C123/p1',
        'C123',
        '1700000015.000200',
      ),
    ).toBeNull();
    expect(
      buildSlackContextMessagePermalink(
        'https://acme.slack.com/archives/C123/p1',
        'C123',
        'not-a-ts',
      ),
    ).toBeNull();
  });

  it('resolveFallbackSelectedTodoId keeps cursor locality instead of jumping to first item', () => {
    const entry = (id: number, itemIds: readonly number[] = [id]): SelectableSlackEntry => ({
      representativeId: id,
      itemIds,
    });

    // 1. Completing the bottommost item selects the previous item directly above (not index 0)
    expect(
      resolveFallbackSelectedTodoId(
        [entry(10), entry(20), entry(30), entry(40)],
        40,
        [entry(10), entry(20), entry(30)],
      ),
    ).toBe(30);

    // 2. Completing a middle item keeps the cursor in the same slot (selects next surviving below)
    expect(
      resolveFallbackSelectedTodoId(
        [entry(10), entry(20), entry(30), entry(40)],
        20,
        [entry(10), entry(30), entry(40)],
      ),
    ).toBe(30);

    // 3. Completing the top item selects the new top item (next surviving below)
    expect(
      resolveFallbackSelectedTodoId(
        [entry(10), entry(20), entry(30)],
        10,
        [entry(20), entry(30)],
      ),
    ).toBe(20);

    // 4. Batch-completing the bottom channel group walks up past all removed entries
    expect(
      resolveFallbackSelectedTodoId(
        [entry(10), entry(20), entry(30), entry(40)],
        30,
        [entry(10), entry(20)],
      ),
    ).toBe(20);

    // 5. Partial cluster resolution keeps the user in the same thread cluster on the surviving message
    expect(
      resolveFallbackSelectedTodoId(
        [entry(10), entry(22, [22, 21]), entry(30)],
        22,
        [entry(10), entry(21, [21]), entry(30)],
      ),
    ).toBe(21);

    // 6. Existing selected item stays selected; empty list returns null; initial load returns first
    expect(
      resolveFallbackSelectedTodoId(
        [entry(10), entry(20)],
        20,
        [entry(5), entry(10), entry(20)],
      ),
    ).toBe(20);
    expect(resolveFallbackSelectedTodoId([entry(10)], 10, [])).toBeNull();
    expect(resolveFallbackSelectedTodoId([], null, [entry(10), entry(20)])).toBe(10);
  });
});
