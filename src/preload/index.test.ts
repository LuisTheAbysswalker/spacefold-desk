import { beforeEach, describe, expect, it, vi } from 'vitest';
import { IPC_CHANNELS } from '../shared/ipc-channels';
import type {
  SlackPushEvent,
  SpacefoldDeskApi,
  SshSessionEvent,
  VaultPushEvent,
} from '../shared/types';

type RegisteredListener = (_event: unknown, payload: unknown) => void;

const listenersByChannel = new Map<string, Set<RegisteredListener>>();
let exposedName: string | null = null;
let exposedApi: SpacefoldDeskApi | null = null;

const invokeMock = vi.fn<(...args: unknown[]) => Promise<unknown>>();
const onMock = vi.fn((channel: string, listener: RegisteredListener) => {
  let set = listenersByChannel.get(channel);
  if (!set) {
    set = new Set();
    listenersByChannel.set(channel, set);
  }
  set.add(listener);
});
const removeListenerMock = vi.fn((channel: string, listener: RegisteredListener) => {
  listenersByChannel.get(channel)?.delete(listener);
});
const exposeInMainWorldMock = vi.fn((name: string, api: SpacefoldDeskApi) => {
  exposedName = name;
  exposedApi = api;
});

vi.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: exposeInMainWorldMock,
  },
  ipcRenderer: {
    invoke: invokeMock,
    on: onMock,
    removeListener: removeListenerMock,
  },
}));

function emitChannel(channel: string, payload: unknown): void {
  const listeners = listenersByChannel.get(channel);
  if (!listeners) return;
  for (const listener of Array.from(listeners)) {
    listener({}, payload);
  }
}

describe('preload bridge (window.spacefoldDesk)', () => {
  beforeEach(async () => {
    vi.resetModules();
    listenersByChannel.clear();
    exposedName = null;
    exposedApi = null;
    invokeMock.mockReset();
    onMock.mockClear();
    removeListenerMock.mockClear();
    exposeInMainWorldMock.mockClear();
    await import('./index');
  });

  it('exposes spacefoldDesk API and routes invoke calls to shared IPC_CHANNELS', async () => {
    expect(exposedName).toBe('spacefoldDesk');
    expect(exposedApi).not.toBeNull();
    if (!exposedApi) throw new Error('expected exposedApi');

    invokeMock.mockResolvedValue({ ok: true });
    await exposedApi.getTailscaleStatus();
    await exposedApi.listSlackTodos('pending');
    await exposedApi.replySlackTodo({
      todoId: 7,
      text: 'ack',
      sendToMainChannel: false,
      confirmed: true,
    });

    expect(invokeMock).toHaveBeenNthCalledWith(1, IPC_CHANNELS.TAILSCALE_GET_STATUS);
    expect(invokeMock).toHaveBeenNthCalledWith(2, IPC_CHANNELS.SLACK_LIST_TODOS, 'pending');
    expect(invokeMock).toHaveBeenNthCalledWith(3, IPC_CHANNELS.SLACK_REPLY, {
      todoId: 7,
      text: 'ack',
      sendToMainChannel: false,
      confirmed: true,
    });
  });

  it('routes new Slack power-upgrade and preference bridge methods to exact IPC channels', async () => {
    if (!exposedApi) throw new Error('expected exposedApi');

    invokeMock.mockResolvedValue({ ok: true });
    await exposedApi.fetchSlackFilePreview({ todoId: 5, fileId: 'F123' });
    await exposedApi.batchUpdateSlackTodoStatus({ todoIds: [1, 2], status: 'done' });
    await exposedApi.listSlackDrafts();
    await exposedApi.saveSlackDraft({
      todoId: 5,
      draftText: 'Working on it',
      pickedMentions: [{ displayName: 'Alice', token: '<@U_ALICE>' }],
    });
    await exposedApi.updateSlackSettings({
      slackAgyStylePrompt: '简短直接',
      slackNotifyDmOnly: true,
      slackDndStart: '22:00',
      slackDndEnd: '08:30',
    });

    expect(invokeMock).toHaveBeenNthCalledWith(1, IPC_CHANNELS.SLACK_FETCH_FILE_PREVIEW, {
      todoId: 5,
      fileId: 'F123',
    });
    expect(invokeMock).toHaveBeenNthCalledWith(2, IPC_CHANNELS.SLACK_BATCH_UPDATE_STATUS, {
      todoIds: [1, 2],
      status: 'done',
    });
    expect(invokeMock).toHaveBeenNthCalledWith(3, IPC_CHANNELS.SLACK_LIST_DRAFTS);
    expect(invokeMock).toHaveBeenNthCalledWith(4, IPC_CHANNELS.SLACK_SAVE_DRAFT, {
      todoId: 5,
      draftText: 'Working on it',
      pickedMentions: [{ displayName: 'Alice', token: '<@U_ALICE>' }],
    });
    expect(invokeMock).toHaveBeenNthCalledWith(5, IPC_CHANNELS.PREFS_UPDATE_SLACK_SETTINGS, {
      slackAgyStylePrompt: '简短直接',
      slackNotifyDmOnly: true,
      slackDndStart: '22:00',
      slackDndEnd: '08:30',
    });
  });

  it('routes mobile companion bridge methods to MOBILE_COMPANION_* IPC channels', async () => {
    if (!exposedApi) throw new Error('expected exposedApi');

    invokeMock.mockResolvedValue({ ok: true });
    await exposedApi.getMobileCompanionStatus();
    await exposedApi.setMobileCompanionEnabled(true);
    await exposedApi.createMobilePairingSession();
    await exposedApi.revokeMobileDevice('dev-123');
    await exposedApi.revokeAllMobileDevices();

    expect(invokeMock).toHaveBeenNthCalledWith(1, IPC_CHANNELS.MOBILE_COMPANION_GET_STATUS);
    expect(invokeMock).toHaveBeenNthCalledWith(2, IPC_CHANNELS.MOBILE_COMPANION_SET_ENABLED, true);
    expect(invokeMock).toHaveBeenNthCalledWith(3, IPC_CHANNELS.MOBILE_COMPANION_CREATE_PAIRING);
    expect(invokeMock).toHaveBeenNthCalledWith(
      4,
      IPC_CHANNELS.MOBILE_COMPANION_REVOKE_DEVICE,
      'dev-123',
    );
    expect(invokeMock).toHaveBeenNthCalledWith(5, IPC_CHANNELS.MOBILE_COMPANION_REVOKE_ALL);
  });

  it('filters malformed payloads on onSshEvent via Zod and cleans up listener on unsubscribe', () => {
    if (!exposedApi) throw new Error('expected exposedApi');

    const received: SshSessionEvent[] = [];
    const unsubscribe = exposedApi.onSshEvent((event) => {
      received.push(event);
    });

    expect(onMock).toHaveBeenCalledWith(IPC_CHANNELS.SSH_EVENT, expect.any(Function));

    // Malformed / unexpected payloads must be silently dropped
    emitChannel(IPC_CHANNELS.SSH_EVENT, null);
    emitChannel(IPC_CHANNELS.SSH_EVENT, { type: 'unknown', sessionId: 's1' });
    emitChannel(IPC_CHANNELS.SSH_EVENT, { type: 'data', sessionId: 123, data: 'hi' });
    expect(received).toHaveLength(0);

    // Valid events pass through intact
    const validData: SshSessionEvent = { type: 'data', sessionId: 's1', data: 'hello\r\n' };
    const validExit: SshSessionEvent = { type: 'exit', sessionId: 's1', code: 0 };
    emitChannel(IPC_CHANNELS.SSH_EVENT, validData);
    emitChannel(IPC_CHANNELS.SSH_EVENT, validExit);
    expect(received).toEqual([validData, validExit]);

    // Unsubscribe removes the exact handler so subsequent events are not delivered
    unsubscribe();
    expect(removeListenerMock).toHaveBeenCalledWith(IPC_CHANNELS.SSH_EVENT, expect.any(Function));
    expect(listenersByChannel.get(IPC_CHANNELS.SSH_EVENT)?.size ?? 0).toBe(0);

    emitChannel(IPC_CHANNELS.SSH_EVENT, { type: 'error', sessionId: 's1', message: 'after off' });
    expect(received).toHaveLength(2);
  });

  it('filters malformed payloads on onSlackEvent via Zod and cleans up listener on unsubscribe', () => {
    if (!exposedApi) throw new Error('expected exposedApi');

    const received: SlackPushEvent[] = [];
    const unsubscribe = exposedApi.onSlackEvent((event) => {
      received.push(event);
    });

    expect(onMock).toHaveBeenCalledWith(IPC_CHANNELS.SLACK_EVENT, expect.any(Function));

    // Malformed payloads are ignored
    emitChannel(IPC_CHANNELS.SLACK_EVENT, 'not-an-object');
    emitChannel(IPC_CHANNELS.SLACK_EVENT, { type: 'todos_updated', counts: { pending: -1 } });
    emitChannel(IPC_CHANNELS.SLACK_EVENT, { type: 'listener_state', state: { status: 'bogus' } });
    expect(received).toHaveLength(0);

    // Valid events pass through intact
    const validCountsEvent: SlackPushEvent = {
      type: 'todos_updated',
      counts: { pending: 2, snoozed: 1, replied: 0, done: 3, ignored: 0, total: 6 },
      focusTodoId: 42,
    };
    const validListenerEvent: SlackPushEvent = {
      type: 'listener_state',
      state: { status: 'connecting', attempt: 1 },
    };
    const validAssistStreamEvent: SlackPushEvent = {
      type: 'assist_stream',
      todoId: 42,
      action: 'summarize',
      requestId: 'req-1',
      delta: '• 争论点',
      fullText: '• 争论点',
      done: false,
    };
    const validDraftEvent: SlackPushEvent = {
      type: 'draft_updated',
      todoId: 42,
      draft: {
        todoId: 42,
        draftText: 'hello',
        pickedMentions: [],
        updatedAt: 1700000100000,
      },
    };
    emitChannel(IPC_CHANNELS.SLACK_EVENT, validCountsEvent);
    emitChannel(IPC_CHANNELS.SLACK_EVENT, validListenerEvent);
    emitChannel(IPC_CHANNELS.SLACK_EVENT, validAssistStreamEvent);
    emitChannel(IPC_CHANNELS.SLACK_EVENT, validDraftEvent);
    expect(received).toEqual([
      validCountsEvent,
      validListenerEvent,
      validAssistStreamEvent,
      validDraftEvent,
    ]);

    // Unsubscribe detaches listener cleanly
    unsubscribe();
    expect(removeListenerMock).toHaveBeenCalledWith(IPC_CHANNELS.SLACK_EVENT, expect.any(Function));
    expect(listenersByChannel.get(IPC_CHANNELS.SLACK_EVENT)?.size ?? 0).toBe(0);

    emitChannel(IPC_CHANNELS.SLACK_EVENT, validCountsEvent);
    expect(received).toHaveLength(4);
  });

  it('uses a singleton ipcRenderer listener for onSshEvent across K subscribers and parses each event once', async () => {
    if (!exposedApi) throw new Error('expected exposedApi');

    const typesMod = await import('../shared/types');
    const safeParseSpy = vi.spyOn(typesMod.SshSessionEventSchema, 'safeParse');

    const tab1: SshSessionEvent[] = [];
    const tab2: SshSessionEvent[] = [];
    const tab3: SshSessionEvent[] = [];

    const off1 = exposedApi.onSshEvent((ev) => tab1.push(ev));
    const off2 = exposedApi.onSshEvent((ev) => tab2.push(ev));
    const off3 = exposedApi.onSshEvent((ev) => tab3.push(ev));

    // Only 1 ipcRenderer.on registration regardless of subscriber count
    expect(onMock).toHaveBeenCalledTimes(1);
    expect(listenersByChannel.get(IPC_CHANNELS.SSH_EVENT)?.size).toBe(1);

    const payload: SshSessionEvent = { type: 'data', sessionId: 'tab-2', data: 'ping' };
    emitChannel(IPC_CHANNELS.SSH_EVENT, payload);

    // Zod schema safeParse executes only once for all 3 subscribers
    expect(safeParseSpy).toHaveBeenCalledTimes(1);
    expect(tab1).toEqual([payload]);
    expect(tab2).toEqual([payload]);
    expect(tab3).toEqual([payload]);

    // Removing 2 of 3 subscribers keeps the singleton listener attached
    off1();
    off1(); // Idempotent double-unsubscribe
    off2();
    expect(removeListenerMock).not.toHaveBeenCalled();
    expect(listenersByChannel.get(IPC_CHANNELS.SSH_EVENT)?.size).toBe(1);

    const payload2: SshSessionEvent = { type: 'exit', sessionId: 'tab-2', code: 0 };
    emitChannel(IPC_CHANNELS.SSH_EVENT, payload2);
    expect(tab1).toHaveLength(1);
    expect(tab2).toHaveLength(1);
    expect(tab3).toEqual([payload, payload2]);

    // Removing the last subscriber detaches the singleton ipcRenderer listener cleanly
    off3();
    expect(removeListenerMock).toHaveBeenCalledTimes(1);
    expect(listenersByChannel.get(IPC_CHANNELS.SSH_EVENT)?.size ?? 0).toBe(0);

    // Re-subscribing re-attaches cleanly
    const tab4: SshSessionEvent[] = [];
    const off4 = exposedApi.onSshEvent((ev) => tab4.push(ev));
    expect(onMock).toHaveBeenCalledTimes(2);
    emitChannel(IPC_CHANNELS.SSH_EVENT, payload);
    expect(tab4).toEqual([payload]);
    off4();
    expect(removeListenerMock).toHaveBeenCalledTimes(2);
    safeParseSpy.mockRestore();
  });

  it('registers global dragover and drop preventDefault guards when window is present', async () => {
    const windowListeners = new Map<string, (ev: Event) => void>();
    const fakeWindow = {
      addEventListener: vi.fn((type: string, fn: (ev: Event) => void) => {
        windowListeners.set(type, fn);
      }),
    };
    const originalWindow = globalThis.window;
    vi.stubGlobal('window', fakeWindow);
    try {
      vi.resetModules();
      await import('./index');
      expect(windowListeners.has('dragover')).toBe(true);
      expect(windowListeners.has('drop')).toBe(true);

      const dragEvent = { preventDefault: vi.fn() } as unknown as Event;
      const dropEvent = { preventDefault: vi.fn() } as unknown as Event;
      windowListeners.get('dragover')?.(dragEvent);
      windowListeners.get('drop')?.(dropEvent);
      expect(dragEvent.preventDefault).toHaveBeenCalledTimes(1);
      expect(dropEvent.preventDefault).toHaveBeenCalledTimes(1);
    } finally {
      if (originalWindow === undefined) {
        vi.unstubAllGlobals();
      } else {
        vi.stubGlobal('window', originalWindow);
      }
    }
  });

  it('routes vault namespace invoke calls and multiplexes Zod-validated vault push events', async () => {
    if (!exposedApi) throw new Error('expected exposedApi');

    invokeMock.mockResolvedValue({ ok: true });
    await exposedApi.vault.getStatus();
    await exposedApi.vault.unlockWithPassword('Master-1234!');
    await exposedApi.vault.setTouchIdEnabled(true);
    await exposedApi.vault.deleteEntry('entry-1');
    await exposedApi.vault.pickBackupDir();
    await exposedApi.vault.updateBackupConfig({ enabled: true, dirPath: '/tmp/backup', maxSnapshots: 5 });
    await exposedApi.vault.runBackupNow();
    await exposedApi.vault.getGitSyncStatus();
    await exposedApi.vault.updateGitSyncConfig({
      enabled: true,
      remoteUrl: 'git@example.com:your-name/my-private-vault.git',
      branch: 'main',
    });
    await exposedApi.vault.testGitSyncRemote({
      remoteUrl: 'git@example.com:your-name/my-private-vault.git',
      branch: 'main',
    });
    await exposedApi.vault.runGitSyncNow({ mode: 'sync' });
    await exposedApi.vault.hideQuickAccess();
    await exposedApi.vault.openMainFromQuickAccess();
    await exposedApi.vault.generateRecoveryKey();
    await exposedApi.vault.revokeRecoveryKey();
    await exposedApi.vault.resetMasterPasswordWithRecoveryKey({
      recoveryKey: 'SFVK-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA',
      newPassword: 'New-Master-Password-2026!',
    });
    await exposedApi.vault.beginRecoveryTotpSetup();
    await exposedApi.vault.confirmRecoveryTotpSetup({ code: '123456' });
    await exposedApi.vault.disableRecoveryTotp({ code: '654321' });
    await exposedApi.vault.resetMasterPasswordWithTouchId({
      newPassword: 'TouchId-Reset-Password-2026!',
      totpCode: '112233',
      generateNewRecoveryKey: true,
    });
    await exposedApi.vault.openMacPasswordsApp();
    await exposedApi.vault.openMacPasswordsApp({
      otpauthUri: 'otpauth://totp/Spacefold%20Desk:Vault?secret=JBSWY3DPEHPK3PXP&issuer=Spacefold',
    });
    await exposedApi.vault.createUnlockHandoff({ ttlMs: 60_000 });
    await exposedApi.vault.cancelUnlockHandoff({
      sessionId: '0123456789abcdef0123456789abcdef',
    });

    expect(invokeMock).toHaveBeenNthCalledWith(1, IPC_CHANNELS.VAULT_GET_STATUS);
    expect(invokeMock).toHaveBeenNthCalledWith(2, IPC_CHANNELS.VAULT_UNLOCK_PASSWORD, {
      masterPassword: 'Master-1234!',
    });
    expect(invokeMock).toHaveBeenNthCalledWith(3, IPC_CHANNELS.VAULT_SET_TOUCH_ID_ENABLED, {
      enabled: true,
    });
    expect(invokeMock).toHaveBeenNthCalledWith(4, IPC_CHANNELS.VAULT_DELETE_ENTRY, 'entry-1');
    expect(invokeMock).toHaveBeenNthCalledWith(5, IPC_CHANNELS.VAULT_PICK_BACKUP_DIR);
    expect(invokeMock).toHaveBeenNthCalledWith(6, IPC_CHANNELS.VAULT_UPDATE_BACKUP_CONFIG, {
      enabled: true,
      dirPath: '/tmp/backup',
      maxSnapshots: 5,
    });
    expect(invokeMock).toHaveBeenNthCalledWith(7, IPC_CHANNELS.VAULT_RUN_BACKUP_NOW);
    expect(invokeMock).toHaveBeenNthCalledWith(8, IPC_CHANNELS.VAULT_GET_GIT_SYNC_STATUS);
    expect(invokeMock).toHaveBeenNthCalledWith(9, IPC_CHANNELS.VAULT_UPDATE_GIT_SYNC_CONFIG, {
      enabled: true,
      remoteUrl: 'git@example.com:your-name/my-private-vault.git',
      branch: 'main',
    });
    expect(invokeMock).toHaveBeenNthCalledWith(10, IPC_CHANNELS.VAULT_TEST_GIT_SYNC_REMOTE, {
      remoteUrl: 'git@example.com:your-name/my-private-vault.git',
      branch: 'main',
    });
    expect(invokeMock).toHaveBeenNthCalledWith(11, IPC_CHANNELS.VAULT_RUN_GIT_SYNC_NOW, {
      mode: 'sync',
    });
    expect(invokeMock).toHaveBeenNthCalledWith(12, IPC_CHANNELS.VAULT_HIDE_QUICK_ACCESS);
    expect(invokeMock).toHaveBeenNthCalledWith(13, IPC_CHANNELS.VAULT_OPEN_MAIN_FROM_QUICK_ACCESS);
    expect(invokeMock).toHaveBeenNthCalledWith(14, IPC_CHANNELS.VAULT_GENERATE_RECOVERY_KEY);
    expect(invokeMock).toHaveBeenNthCalledWith(15, IPC_CHANNELS.VAULT_REVOKE_RECOVERY_KEY);
    expect(invokeMock).toHaveBeenNthCalledWith(16, IPC_CHANNELS.VAULT_RESET_WITH_RECOVERY_KEY, {
      recoveryKey: 'SFVK-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA',
      newPassword: 'New-Master-Password-2026!',
    });
    expect(invokeMock).toHaveBeenNthCalledWith(17, IPC_CHANNELS.VAULT_BEGIN_RECOVERY_TOTP);
    expect(invokeMock).toHaveBeenNthCalledWith(18, IPC_CHANNELS.VAULT_CONFIRM_RECOVERY_TOTP, {
      code: '123456',
    });
    expect(invokeMock).toHaveBeenNthCalledWith(19, IPC_CHANNELS.VAULT_DISABLE_RECOVERY_TOTP, {
      code: '654321',
    });
    expect(invokeMock).toHaveBeenNthCalledWith(20, IPC_CHANNELS.VAULT_RESET_WITH_TOUCH_ID, {
      newPassword: 'TouchId-Reset-Password-2026!',
      totpCode: '112233',
      generateNewRecoveryKey: true,
    });
    expect(invokeMock).toHaveBeenNthCalledWith(21, IPC_CHANNELS.VAULT_OPEN_MAC_PASSWORDS, undefined);
    expect(invokeMock).toHaveBeenNthCalledWith(22, IPC_CHANNELS.VAULT_OPEN_MAC_PASSWORDS, {
      otpauthUri: 'otpauth://totp/Spacefold%20Desk:Vault?secret=JBSWY3DPEHPK3PXP&issuer=Spacefold',
    });
    expect(invokeMock).toHaveBeenNthCalledWith(23, IPC_CHANNELS.VAULT_CREATE_UNLOCK_HANDOFF, {
      ttlMs: 60_000,
    });
    expect(invokeMock).toHaveBeenNthCalledWith(24, IPC_CHANNELS.VAULT_CANCEL_UNLOCK_HANDOFF, {
      sessionId: '0123456789abcdef0123456789abcdef',
    });

    const received: VaultPushEvent[] = [];
    const unsubscribe = exposedApi.vault.onEvent((event) => {
      received.push(event);
    });

    // Malformed payloads are dropped
    emitChannel(IPC_CHANNELS.VAULT_EVENT, null);
    emitChannel(IPC_CHANNELS.VAULT_EVENT, { type: 'bogus' });
    expect(received).toHaveLength(0);

    const validStatusEvent: VaultPushEvent = {
      type: 'vault_status_changed',
      status: {
        initialized: true,
        unlocked: false,
        vaultId: 'vault-1',
        keyEpoch: 1,
        revision: 2,
        entryCount: 3,
        updatedAt: 1_700_000_000_000,
        autoLockSeconds: 300,
        lockAt: null,
        touchIdAvailable: true,
        touchIdEnabled: true,
        biometricSealed: true,
        hasRecoveryKey: false,
        recoveryKeyCreatedAt: null,
        recoveryTotpBound: false,
        autoBackup: {
          enabled: false,
          dirPath: null,
          maxSnapshots: 10,
          lastBackupAt: null,
          lastBackupError: null,
        },
      },
    };
    const validGitSyncEvent: VaultPushEvent = {
      type: 'vault_git_sync_changed',
      gitSync: {
        enabled: true,
        remoteUrl: 'git@example.com:your-name/my-private-vault.git',
        branch: 'main',
        fileName: 'spacefold-vault.sfvault',
        autoSync: true,
        pollIntervalMinutes: 15,
        lastSyncAt: 1_700_000_050_000,
        lastPushCommit: 'abc1234def56789012345678901234567890abcd',
        lastSyncState: 'synced',
        lastSyncError: null,
        conflictKind: null,
        conflictRemoteVaultId: null,
        conflictRemoteKeyEpoch: null,
      },
    };
    const validHandoffConsumedEvent: VaultPushEvent = {
      type: 'vault_handoff_consumed',
      sessionId: '0123456789abcdef0123456789abcdef',
    };
    emitChannel(IPC_CHANNELS.VAULT_EVENT, validStatusEvent);
    emitChannel(IPC_CHANNELS.VAULT_EVENT, validGitSyncEvent);
    emitChannel(IPC_CHANNELS.VAULT_EVENT, validHandoffConsumedEvent);
    expect(received).toEqual([
      validStatusEvent,
      validGitSyncEvent,
      validHandoffConsumedEvent,
    ]);

    unsubscribe();
    expect(listenersByChannel.get(IPC_CHANNELS.VAULT_EVENT)?.size ?? 0).toBe(0);
  });

  it('routes im Slack handoff & managed-channels IPC calls and forwards im_slack_bridge push events', async () => {
    if (!exposedApi) throw new Error('expected exposedApi');

    invokeMock.mockResolvedValue({ ok: true });
    await exposedApi.im.handoffSlackTodo({
      target: 'engineering',
      channelId: 'C_ENG_1',
      channelName: 'eng-reviews',
      messageTs: '1700000100.000200',
      senderName: 'Alice',
      text: 'Please check PR #12',
    });
    await exposedApi.im.getManagedSlackChannels();

    expect(invokeMock).toHaveBeenNthCalledWith(1, IPC_CHANNELS.LOCAL_IM_SLACK_HANDOFF, {
      target: 'engineering',
      channelId: 'C_ENG_1',
      channelName: 'eng-reviews',
      messageTs: '1700000100.000200',
      senderName: 'Alice',
      text: 'Please check PR #12',
    });
    expect(invokeMock).toHaveBeenNthCalledWith(2, IPC_CHANNELS.LOCAL_IM_SLACK_MANAGED_CHANNELS);

    const received: unknown[] = [];
    const off = exposedApi.im.onEvent((event) => received.push(event));
    const bridgeEvent = {
      type: 'im_slack_bridge' as const,
      event: {
        type: 'slack_reply_executed' as const,
        approvalId: 'apr_1',
        source: 'engineering_handoff',
        channelId: 'C_ENG_1',
        threadTs: '1700000100.000200',
        messageTs: '1700000100.000900',
        executedAt: '2026-12-25T08:00:00.000Z',
      },
    };
    emitChannel(IPC_CHANNELS.IM_EVENT, bridgeEvent);
    expect(received).toEqual([bridgeEvent]);
    off();
  });
});
