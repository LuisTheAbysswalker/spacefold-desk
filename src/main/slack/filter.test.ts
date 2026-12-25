import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  formatDisplayHomePath,
  isValidAppToken,
  isValidUserToken,
  loadSlackEnv,
  parseDotEnv,
  redactSlackTokens,
  resolveSlackEnvFilePath,
} from './env';
import {
  evaluateSlackMessage,
  extractMyReplyWatermark,
  parseSlackTsToMicros,
  resolveCandidateReplyScopeKeys,
} from './filter';

describe('Slack env parsing and token redaction', () => {
  it('parses .env files with comments, export prefix, and quotes', () => {
    const parsed = parseDotEnv(`
      # comment
      export SLACK_APP_TOKEN="xapp-1-A001-0001-abc"
      SLACK_USER_TOKEN='xoxp-123-456-789'
      SLACK_INBOX_DB=/tmp/test.sqlite # inline comment
    `);
    expect(parsed.SLACK_APP_TOKEN).toBe('xapp-1-A001-0001-abc');
    expect(parsed.SLACK_USER_TOKEN).toBe('xoxp-123-456-789');
    expect(parsed.SLACK_INBOX_DB).toBe('/tmp/test.sqlite');
    expect(isValidAppToken(parsed.SLACK_APP_TOKEN)).toBe(true);
    expect(isValidUserToken(parsed.SLACK_USER_TOKEN)).toBe(true);
    expect(isValidUserToken('xoxe.xoxp-1-abc-def')).toBe(true);
    expect(isValidUserToken('xoxb-123-456')).toBe(false);
  });

  it('redacts all Slack token shapes and Bearer headers from logs/errors', () => {
    const raw =
      'Auth failed for xapp-1-A123-999-secret and xoxp-111-222-333 and xoxe.xoxp-9-aaa and Bearer abc.123';
    const scrubbed = redactSlackTokens(raw);
    expect(scrubbed).not.toContain('xapp-');
    expect(scrubbed).not.toContain('xoxp-');
    expect(scrubbed).not.toContain('secret');
    expect(scrubbed).not.toContain('abc.123');
    expect(scrubbed).toContain('[REDACTED_SLACK_TOKEN]');
  });

  it('defaults to ~/.config/slack-mcp/.env, expands custom ~/ paths, and fails closed on directories', () => {
    const fakeHome = '/tmp/spacefold-fake-home';
    expect(resolveSlackEnvFilePath('', fakeHome)).toBe(join(fakeHome, '.config', 'slack-mcp', '.env'));
    expect(resolveSlackEnvFilePath(undefined, fakeHome)).toBe(
      join(fakeHome, '.config', 'slack-mcp', '.env'),
    );
    expect(resolveSlackEnvFilePath('~/custom/.env', fakeHome)).toBe(
      join(fakeHome, 'custom', '.env'),
    );
    expect(formatDisplayHomePath(join(fakeHome, '.config', 'slack-mcp', '.env'), fakeHome)).toBe(
      '~/.config/slack-mcp/.env',
    );
    expect(() => resolveSlackEnvFilePath('~/bad\npath/.env', fakeHome)).toThrow();

    const tempDir = mkdtempSync(join(tmpdir(), 'spacefold-slack-env-'));
    try {
      const customFile = join(tempDir, 'slack.env');
      writeFileSync(
        customFile,
        'SLACK_APP_TOKEN=xapp-1-A123-0001-custom\nSLACK_USER_TOKEN=xoxp-111-222-custom\n',
        'utf8',
      );
      const loaded = loadSlackEnv({ envFilePath: customFile, processEnv: {} });
      expect(loaded.envFilePath).toBe(customFile);
      expect(loaded.envFileExists).toBe(true);
      expect(loaded.appTokenValid).toBe(true);
      expect(loaded.userTokenValid).toBe(true);

      // Pointing at a directory must fail closed (envFileExists: false)
      const dirResult = loadSlackEnv({ envFilePath: tempDir, processEnv: {} });
      expect(dirResult.envFileExists).toBe(false);
      expect(dirResult.appToken).toBeNull();
      expect(dirResult.userToken).toBeNull();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('evaluateSlackMessage filter', () => {
  const MY_UID = 'U0000TEST01';

  it('matches 1v1 DM (including D-prefix fallback) and direct @me mentions with strict boundary', () => {
    const dm = evaluateSlackMessage(
      {
        type: 'message',
        channel: 'D01234567',
        user: 'U99999999',
        text: 'hello direct message',
        ts: '1700000001.000100',
      },
      MY_UID,
    );
    expect(dm.matched).toBe(true);
    if (dm.matched) {
      expect(dm.source).toBe('dm');
      expect(dm.channelType).toBe('im');
      expect(dm.threadTs).toBeNull();
    }

    const mention = evaluateSlackMessage(
      {
        type: 'message',
        channel: 'C01234567',
        channel_type: 'channel',
        user: 'U99999999',
        text: `Hey <@${MY_UID}|lu> please review PR`,
        ts: '1700000002.000200',
        thread_ts: '1700000000.000100',
      },
      MY_UID,
    );
    expect(mention.matched).toBe(true);
    if (mention.matched) {
      expect(mention.source).toBe('mention');
      expect(mention.threadTs).toBe('1700000000.000100');
    }
  });

  it('normalizes root message thread_ts === ts to null and accepts file_share & thread_broadcast', () => {
    const rootFile = evaluateSlackMessage(
      {
        type: 'message',
        subtype: 'file_share',
        channel: 'C01234567',
        channel_type: 'channel',
        user: 'U888',
        text: `<@${MY_UID}> see screenshot`,
        ts: '1700000010.000100',
        thread_ts: '1700000010.000100',
        files: [{ id: 'F1' }],
      },
      MY_UID,
    );
    expect(rootFile.matched).toBe(true);
    if (rootFile.matched) {
      expect(rootFile.threadTs).toBeNull();
      expect(rootFile.hasFiles).toBe(true);
    }

    const broadcast = evaluateSlackMessage(
      {
        type: 'message',
        subtype: 'thread_broadcast',
        channel: 'G01234567',
        channel_type: 'group',
        user: 'U888',
        text: `<@${MY_UID}> broadcast`,
        ts: '1700000020.000200',
        thread_ts: '1700000010.000100',
      },
      MY_UID,
    );
    expect(broadcast.matched).toBe(true);
    if (broadcast.matched) {
      expect(broadcast.threadTs).toBe('1700000010.000100');
    }
  });

  it('rejects prefix collision mentions, <!here>/<!channel>, self, bots, hidden, and disallowed subtypes', () => {
    // Prefix collision: <@U0000TEST019> must NOT match U0000TEST01
    expect(
      evaluateSlackMessage(
        {
          type: 'message',
          channel: 'C1',
          channel_type: 'channel',
          user: 'U888',
          text: `hi <@${MY_UID}9> and <!here> and <!channel>`,
          ts: '1700000003.000100',
        },
        MY_UID,
      ),
    ).toEqual({ matched: false, reason: 'not_targeted' });

    // Self message in DM
    expect(
      evaluateSlackMessage(
        {
          type: 'message',
          channel: 'D1',
          channel_type: 'im',
          user: MY_UID,
          text: 'my own note',
          ts: '1700000004.000100',
        },
        MY_UID,
      ),
    ).toEqual({ matched: false, reason: 'self_message' });

    // Bot message rejected by default, accepted if allowlisted
    expect(
      evaluateSlackMessage(
        {
          type: 'message',
          channel: 'C1',
          channel_type: 'channel',
          user: 'U888',
          bot_id: 'B123',
          text: `<@${MY_UID}> alert`,
          ts: '1700000005.000100',
        },
        MY_UID,
      ),
    ).toEqual({ matched: false, reason: 'bot_message' });

    expect(
      evaluateSlackMessage(
        {
          type: 'message',
          channel: 'C1',
          channel_type: 'channel',
          user: 'U888',
          bot_id: 'B123',
          text: `<@${MY_UID}> alert`,
          ts: '1700000005.000100',
        },
        MY_UID,
        { allowedBotIds: new Set(['B123']) },
      ).matched,
    ).toBe(true);

    // Disallowed subtype & hidden
    expect(
      evaluateSlackMessage(
        {
          type: 'message',
          subtype: 'message_changed',
          channel: 'D1',
          channel_type: 'im',
          user: 'U888',
          text: 'edited',
          ts: '1700000006.000100',
        },
        MY_UID,
      ),
    ).toEqual({ matched: false, reason: 'disallowed_subtype' });

    expect(
      evaluateSlackMessage(
        {
          type: 'message',
          hidden: true,
          channel: 'D1',
          channel_type: 'im',
          user: 'U888',
          text: 'hidden',
          ts: '1700000007.000100',
        },
        MY_UID,
      ),
    ).toEqual({ matched: false, reason: 'hidden' });

    // MPIM requires explicit @me
    expect(
      evaluateSlackMessage(
        {
          type: 'message',
          channel: 'G999',
          channel_type: 'mpim',
          user: 'U888',
          text: 'group chat without mention',
          ts: '1700000008.000100',
        },
        MY_UID,
      ),
    ).toEqual({ matched: false, reason: 'not_targeted' });

    // Muted channel rejected even when directly mentioned
    expect(
      evaluateSlackMessage(
        {
          type: 'message',
          channel: 'C_MUTED',
          channel_type: 'channel',
          user: 'U888',
          text: `<@${MY_UID}> noisy alert`,
          ts: '1700000009.000100',
        },
        MY_UID,
        { mutedChannelIds: new Set(['C_MUTED']) },
      ),
    ).toEqual({ matched: false, reason: 'muted_channel' });

    // Muted bot rejected even if also present in allowedBotIds
    expect(
      evaluateSlackMessage(
        {
          type: 'message',
          channel: 'C1',
          channel_type: 'channel',
          user: 'U888',
          bot_id: 'B_NOISY',
          text: `<@${MY_UID}> noisy bot`,
          ts: '1700000010.000100',
        },
        MY_UID,
        { allowedBotIds: new Set(['B_NOISY']), mutedBotIds: new Set(['B_NOISY']) },
      ),
    ).toEqual({ matched: false, reason: 'muted_bot' });

    // Allowed bot carries botId and extracted files
    const matchedBotWithFile = evaluateSlackMessage(
      {
        type: 'message',
        channel: 'C1',
        channel_type: 'channel',
        user: 'U888',
        bot_id: 'B_GOOD',
        text: `<@${MY_UID}> deploy report`,
        ts: '1700000011.000100',
        files: [
          {
            id: 'F_RPT',
            name: 'graph.png',
            mimetype: 'image/png',
            size: 2048,
            thumb_720: 'https://files.slack.com/files-tmb/T1-F_RPT/graph_720.png',
            url_private: 'https://files.slack.com/files-pri/T1-F_RPT/graph.png',
          },
        ],
      },
      MY_UID,
      { allowedBotIds: new Set(['B_GOOD']) },
    );
    expect(matchedBotWithFile.matched).toBe(true);
    if (matchedBotWithFile.matched) {
      expect(matchedBotWithFile.botId).toBe('B_GOOD');
      expect(matchedBotWithFile.files).toHaveLength(1);
      expect(matchedBotWithFile.files[0]).toMatchObject({
        id: 'F_RPT',
        isImage: true,
        thumbUrl: 'https://files.slack.com/files-tmb/T1-F_RPT/graph_720.png',
      });
    }
  });

  it('parses Slack timestamps to exact integer microseconds and extracts exact DM/thread reply watermarks', () => {
    const t1 = parseSlackTsToMicros('1733300500.000200');
    const t2 = parseSlackTsToMicros('1733300500.000201');
    expect(t2 - t1).toBe(1);
    expect(parseSlackTsToMicros('invalid')).toBe(0);

    // Own 1v1 DM reply -> dm scope
    const dmReply = extractMyReplyWatermark(
      {
        type: 'message',
        channel: 'D100',
        channel_type: 'im',
        user: MY_UID,
        text: 'on it',
        ts: '1733300500.000200',
      },
      MY_UID,
    );
    expect(dmReply).toMatchObject({
      scopeKind: 'dm',
      scopeKey: 'dm:D100',
      channelId: 'D100',
      threadTs: null,
      replyMicros: t1,
    });

    // Own thread reply inside a public channel -> thread scope
    const threadReply = extractMyReplyWatermark(
      {
        type: 'message',
        channel: 'C200',
        channel_type: 'channel',
        user: MY_UID,
        text: 'merged!',
        ts: '1733300600.000100',
        thread_ts: '1733300500.000001',
      },
      MY_UID,
    );
    expect(threadReply).toMatchObject({
      scopeKind: 'thread',
      scopeKey: 'thread:C200:1733300500.000001',
      threadTs: '1733300500.000001',
    });

    // Own top-level channel chatter MUST NOT create a reply watermark
    expect(
      extractMyReplyWatermark(
        {
          type: 'message',
          channel: 'C200',
          channel_type: 'channel',
          user: MY_UID,
          text: 'unrelated channel update',
          ts: '1733300600.000200',
        },
        MY_UID,
      ),
    ).toBeNull();

    // Candidate scope resolution matches exact rules
    expect(
      resolveCandidateReplyScopeKeys({
        channelId: 'D100',
        channelType: 'im',
        messageTs: '1733300500.000100',
        threadTs: null,
      }),
    ).toEqual(['dm:D100', 'thread:D100:1733300500.000100']);
    expect(
      resolveCandidateReplyScopeKeys({
        channelId: 'C200',
        channelType: 'channel',
        messageTs: '1733300500.000200',
        threadTs: null,
      }),
    ).toEqual(['thread:C200:1733300500.000200']);
  });

  it('extracts Block Kit & attachment text when event.text is empty and matches direct mentions inside blocks', () => {
    // Channel message with empty `text` but direct user mention inside a `rich_text` block
    const blockMention = evaluateSlackMessage(
      {
        type: 'message',
        channel: 'C0000TEST01',
        channel_type: 'channel',
        user: 'U0000BOT01',
        bot_id: 'B0000BRIEF1',
        text: '',
        ts: '1700000500.000100',
        blocks: [
          {
            type: 'container',
            title: { type: 'plain_text', text: 'Daily Brief' },
            child_blocks: [
              {
                type: 'rich_text',
                elements: [
                  {
                    type: 'rich_text_section',
                    elements: [
                      { type: 'user', user_id: MY_UID },
                      { type: 'text', text: ' 2 items need attention' },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
      MY_UID,
      { allowedBotIds: new Set(['B0000BRIEF1']) },
    );
    expect(blockMention.matched).toBe(true);
    if (blockMention.matched) {
      expect(blockMention.source).toBe('mention');
      expect(blockMention.text).toBe(`*Daily Brief*\n\n<@${MY_UID}> 2 items need attention`);
    }

    // DM message with empty `text` and legacy attachment content
    const attDm = evaluateSlackMessage(
      {
        type: 'message',
        channel: 'D0000TEST01',
        channel_type: 'im',
        user: 'U0000USER02',
        text: '',
        ts: '1700000501.000100',
        attachments: [
          {
            title: 'Incident Summary',
            text: 'All checks green',
          },
        ],
      },
      MY_UID,
    );
    expect(attDm.matched).toBe(true);
    if (attDm.matched) {
      expect(attDm.source).toBe('dm');
      expect(attDm.text).toBe('*Incident Summary*\nAll checks green');
    }
  });
});
