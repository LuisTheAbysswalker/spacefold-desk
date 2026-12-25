// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createDefaultVaultAutoBackupConfig,
  createDefaultVaultGitSyncConfig,
  generateTotpCode,
  type VaultEntryPayload,
  type VaultGitSyncConfig,
  type VaultStatusSnapshot,
} from '../../shared/types';
import { VaultQuickAccessView } from '../features/vault/VaultQuickAccessApp';
import { VaultView } from '../features/vault/VaultView';
import { createMockDeskApi, SAMPLE_PEERS, SAMPLE_SELF_PEER } from './mockApi';

afterEach(() => {
  cleanup();
});

const SAMPLE_PEER = SAMPLE_PEERS[0]!;
const RFC6238_SHA1_SECRET = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';

function makeStatus(overrides: Partial<VaultStatusSnapshot> = {}): VaultStatusSnapshot {
  return {
    initialized: false,
    unlocked: false,
    vaultId: null,
    keyEpoch: 0,
    revision: 0,
    entryCount: 0,
    updatedAt: null,
    autoLockSeconds: 300,
    lockAt: null,
    touchIdAvailable: true,
    touchIdEnabled: false,
    biometricSealed: false,
    hasRecoveryKey: false,
    recoveryKeyCreatedAt: null,
    recoveryTotpBound: false,
    autoBackup: createDefaultVaultAutoBackupConfig(),
    ...overrides,
  };
}

function makeEntry(overrides: Partial<VaultEntryPayload> = {}): VaultEntryPayload {
  return {
    id: 'entry-1',
    title: 'Mac Studio 锁屏密码',
    category: 'system_login',
    username: 'lu',
    password: 'My-Super-Secret-Password!',
    peerIds: [SAMPLE_SELF_PEER.id],
    peerHosts: [SAMPLE_SELF_PEER.hostName, SAMPLE_SELF_PEER.ip],
    urls: [],
    appPackages: [],
    totp: null,
    customFields: [],
    tags: [],
    favorite: false,
    notes: '主机登录密码',
    autoSubmit: true,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_010_000,
    ...overrides,
  };
}

describe('VaultView — Uninitialized, Locked, Unlocked CRUD & Error states', () => {
  it('renders uninitialized setup form, validates mismatch, and initializes vault', async () => {
    const notify = vi.fn();
    const unlockedStatus = makeStatus({
      initialized: true,
      unlocked: true,
      vaultId: 'vault-new-1',
      keyEpoch: 1,
      revision: 1,
      entryCount: 0,
      updatedAt: Date.now(),
      lockAt: Date.now() + 300_000,
      touchIdEnabled: true,
      biometricSealed: true,
    });

    const harness = createMockDeskApi();
    harness.api.vault.getStatus = vi.fn(async () => makeStatus());
    harness.api.vault.createVault = vi.fn(async () => ({
      ok: true as const,
      status: unlockedStatus,
    }));

    render(
      <VaultView
        api={harness.api}
        peers={[SAMPLE_SELF_PEER, SAMPLE_PEER]}
        peerConfigs={{}}
        onNotify={notify}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('初始化统一加密密码库')).toBeInTheDocument();
    });

    // Mismatched passwords show inline error without calling IPC
    fireEvent.change(screen.getByLabelText(/主密码（至少/), {
      target: { value: 'Strong-Master-2026!' },
    });
    fireEvent.change(screen.getByLabelText('确认主密码'), {
      target: { value: 'Different-Password!' },
    });
    fireEvent.click(screen.getByRole('button', { name: '创建加密密码库' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('两次输入的主密码不一致');
    expect(harness.api.vault.createVault).not.toHaveBeenCalled();

    // Matching passwords initialize vault and transition to unlocked empty state
    fireEvent.change(screen.getByLabelText('确认主密码'), {
      target: { value: 'Strong-Master-2026!' },
    });
    fireEvent.click(screen.getByRole('button', { name: '创建加密密码库' }));

    await waitFor(() => {
      expect(harness.api.vault.createVault).toHaveBeenCalledWith({
        masterPassword: 'Strong-Master-2026!',
        enableTouchId: true,
      });
      expect(screen.getByText('密码库尚无凭据条目')).toBeInTheDocument();
    });
  });

  it('generates a strong master password on setup and hands it off to Mac Passwords app with 60s auto-clear', async () => {
    const notify = vi.fn();
    const harness = createMockDeskApi();
    harness.api.vault.getStatus = vi.fn(async () => makeStatus());

    render(
      <VaultView
        api={harness.api}
        peers={[SAMPLE_SELF_PEER, SAMPLE_PEER]}
        peerConfigs={{}}
        onNotify={notify}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('初始化统一加密密码库')).toBeInTheDocument();
    });

    const saveMacBtn = screen.getByTestId('vault-setup-save-mac-passwords-btn');
    expect(saveMacBtn).toBeDisabled();

    // Generate strong 20-char master password — fills both inputs and reveals plaintext for review
    fireEvent.click(screen.getByTestId('vault-setup-generate-btn'));

    const passwordInput = screen.getByLabelText(/主密码（至少/) as HTMLInputElement;
    const confirmInput = screen.getByLabelText('确认主密码') as HTMLInputElement;
    expect(passwordInput.value).toHaveLength(20);
    expect(confirmInput.value).toBe(passwordInput.value);
    expect(passwordInput.type).toBe('text');
    expect(confirmInput.type).toBe('text');
    expect(saveMacBtn).toBeEnabled();

    // Save to Mac Passwords copies with 60s TTL and opens Apple Passwords app
    fireEvent.click(saveMacBtn);
    await waitFor(() => {
      expect(harness.api.vault.copySecret).toHaveBeenCalledWith({
        text: passwordInput.value,
        ttlMs: 60_000,
      });
      expect(harness.api.vault.openMacPasswordsApp).toHaveBeenCalledTimes(1);
      expect(notify).toHaveBeenCalledWith(
        expect.stringContaining('60s 后自动清空'),
        'emerald',
      );
    });

    // Toggle hide masks both password fields again
    fireEvent.click(screen.getByRole('button', { name: '隐藏主密码' }));
    expect(passwordInput.type).toBe('password');
    expect(confirmInput.type).toBe('password');

    // Memorable passphrase mode fills 5 words + 2-digit suffix and reveals plaintext
    fireEvent.click(screen.getByTestId('vault-setup-passphrase-btn'));
    expect(passwordInput.value).toMatch(/^[A-Z][a-z]+(-[a-z]+){4}-\d{2}$/);
    expect(confirmInput.value).toBe(passwordInput.value);
    expect(passwordInput.type).toBe('text');

    // When opening Passwords.app fails, still surfaces warning while keeping copied state
    harness.api.vault.openMacPasswordsApp = vi.fn(async () => ({
      ok: false as const,
      message: '打开 Mac「密码」App 失败',
    }));
    fireEvent.click(saveMacBtn);
    await waitFor(() => {
      expect(notify).toHaveBeenCalledWith(
        expect.stringContaining('打开 Mac「密码」App 失败'),
        'amber',
      );
    });
  });

  it('renders locked state with Touch ID button, surfaces wrong password error, and unlocks cleanly', async () => {
    const notify = vi.fn();
    const lockedStatus = makeStatus({
      initialized: true,
      unlocked: false,
      vaultId: 'vault-locked-1',
      keyEpoch: 1,
      revision: 3,
      entryCount: 1,
      updatedAt: 1_700_000_010_000,
      touchIdAvailable: true,
      touchIdEnabled: true,
      biometricSealed: true,
    });
    const unlockedStatus: VaultStatusSnapshot = {
      ...lockedStatus,
      unlocked: true,
      lockAt: Date.now() + 300_000,
    };
    const sample = makeEntry();

    const harness = createMockDeskApi();
    harness.api.vault.getStatus = vi.fn(async () => lockedStatus);
    harness.api.vault.unlockWithPassword = vi.fn(async () => ({
      ok: false as const,
      message: '主密码错误或密码库完整性校验失败',
      status: lockedStatus,
    }));
    harness.api.vault.unlockWithTouchId = vi.fn(async () => ({
      ok: true as const,
      status: unlockedStatus,
    }));
    harness.api.vault.listEntries = vi.fn(async () => ({
      ok: true as const,
      entries: [sample],
      status: unlockedStatus,
    }));

    render(
      <VaultView
        api={harness.api}
        peers={[SAMPLE_SELF_PEER, SAMPLE_PEER]}
        peerConfigs={{}}
        onNotify={notify}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('解锁 Spacefold 密码库')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '使用 Touch ID 解锁' })).toBeInTheDocument();
    });

    // Wrong password displays error banner
    fireEvent.change(screen.getByLabelText('主密码解锁'), { target: { value: 'wrong-pass' } });
    fireEvent.click(screen.getByRole('button', { name: '主密码解锁' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('主密码错误');

    // Touch ID unlocks and loads entries with masked password
    fireEvent.click(screen.getByRole('button', { name: '使用 Touch ID 解锁' }));
    await waitFor(() => {
      expect(screen.getByText('Mac Studio 锁屏密码')).toBeInTheDocument();
    });
    expect(screen.getByTestId('vault-password-value-entry-1')).toHaveTextContent('••••••••••••');
    expect(screen.queryByText('My-Super-Secret-Password!')).not.toBeInTheDocument();
  });

  it('supports reveal toggle, copy auto-clear toast, CRUD modals, and wipes secrets on lock push event', async () => {
    const notify = vi.fn();
    const unlockedStatus = makeStatus({
      initialized: true,
      unlocked: true,
      vaultId: 'vault-open-1',
      keyEpoch: 1,
      revision: 2,
      entryCount: 1,
      updatedAt: 1_700_000_010_000,
      lockAt: Date.now() + 300_000,
    });
    const entry1 = makeEntry();
    const createdEntry = makeEntry({
      id: 'entry-2',
      title: 'dev-box SSH Root',
      category: 'ssh',
      username: 'root',
      password: 'Generated-Strong-Password!99',
      peerIds: [SAMPLE_PEER.id],
      peerHosts: [SAMPLE_PEER.hostName, SAMPLE_PEER.ip],
      updatedAt: 1_700_000_020_000,
    });

    const harness = createMockDeskApi();
    harness.api.vault.getStatus = vi.fn(async () => unlockedStatus);
    harness.api.vault.listEntries = vi.fn(async () => ({
      ok: true as const,
      entries: [entry1],
      status: unlockedStatus,
    }));
    harness.api.vault.upsertEntry = vi.fn(async () => ({
      ok: true as const,
      entry: createdEntry,
      status: { ...unlockedStatus, entryCount: 2, revision: 3 },
    }));
    harness.api.vault.deleteEntry = vi.fn(async (id: string) => ({
      ok: true as const,
      id,
      status: { ...unlockedStatus, entryCount: 1, revision: 4 },
    }));

    render(
      <VaultView
        api={harness.api}
        peers={[SAMPLE_SELF_PEER, SAMPLE_PEER]}
        peerConfigs={{}}
        onNotify={notify}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('Mac Studio 锁屏密码')).toBeInTheDocument();
    });

    // Eye reveal toggle reveals and re-masks password
    fireEvent.click(screen.getByRole('button', { name: '显示 Mac Studio 锁屏密码 密码' }));
    expect(screen.getByTestId('vault-password-value-entry-1')).toHaveTextContent(
      'My-Super-Secret-Password!',
    );
    fireEvent.click(screen.getByRole('button', { name: '隐藏 Mac Studio 锁屏密码 密码' }));
    expect(screen.getByTestId('vault-password-value-entry-1')).toHaveTextContent('••••••••••••');

    // Copy password uses copySecret and notifies with 30s auto-clear message
    fireEvent.click(screen.getByRole('button', { name: '复制 Mac Studio 锁屏密码 密码' }));
    await waitFor(() => {
      expect(harness.api.vault.copySecret).toHaveBeenCalledWith({
        text: 'My-Super-Secret-Password!',
      });
      expect(notify).toHaveBeenCalledWith(expect.stringContaining('30 秒后自动清空剪贴板'), 'emerald');
    });

    // Open Add Entry modal: defaults to system_login with peer picker front-and-center
    // and hides irrelevant fields (2FA, URLs, Android packages, tags) behind "更多选项"
    fireEvent.click(screen.getByRole('button', { name: '新增凭据' }));
    expect(await screen.findByRole('dialog', { name: '新增加密凭据' })).toBeInTheDocument();
    expect(screen.getByTestId('vault-entry-peer-section')).toBeInTheDocument();
    expect(screen.queryByLabelText(/2FA 动态验证码/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Android App 包名/)).not.toBeInTheDocument();

    // Expanding "更多选项" reveals advanced fields cleanly
    fireEvent.click(screen.getByTestId('vault-entry-more-options-btn'));
    expect(screen.getByLabelText(/Android App 包名/)).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('vault-entry-more-options-btn'));

    fireEvent.change(screen.getByLabelText('标题'), { target: { value: 'dev-box SSH Root' } });
    fireEvent.click(screen.getByRole('radio', { name: 'SSH' }));
    fireEvent.change(screen.getByLabelText('用户名（可选）'), { target: { value: 'root' } });
    fireEvent.change(screen.getByLabelText('密码'), {
      target: { value: 'Generated-Strong-Password!99' },
    });
    fireEvent.click(screen.getByRole('button', { name: '加密保存' }));

    await waitFor(() => {
      expect(screen.getByText('dev-box SSH Root')).toBeInTheDocument();
    });

    // Delete entry flow via confirmation modal
    fireEvent.click(screen.getByRole('button', { name: '删除 dev-box SSH Root' }));
    expect(await screen.findByRole('dialog', { name: '删除加密凭据' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '确认彻底擦除' }));
    await waitFor(() => {
      expect(harness.api.vault.deleteEntry).toHaveBeenCalledWith('entry-2');
      expect(screen.queryByText('dev-box SSH Root')).not.toBeInTheDocument();
    });

    // Push lock event immediately wipes plaintext entries from DOM
    act(() => {
      harness.emitVaultEvent({
        type: 'vault_status_changed',
        status: { ...unlockedStatus, unlocked: false, lockAt: null },
      });
    });

    await waitFor(() => {
      expect(screen.getByText('解锁 Spacefold 密码库')).toBeInTheDocument();
      expect(screen.queryByText('Mac Studio 锁屏密码')).not.toBeInTheDocument();
    });
  });

  it('renders error state with retry action when initial status fetch fails', async () => {
    const harness = createMockDeskApi();
    harness.api.vault.getStatus = vi
      .fn()
      .mockRejectedValueOnce(new Error('IPC 通道超时'))
      .mockResolvedValueOnce(makeStatus());

    render(
      <VaultView
        api={harness.api}
        peers={[]}
        peerConfigs={{}}
        onNotify={vi.fn()}
      />,
    );

    expect(await screen.findByText('无法读取密码库状态')).toBeInTheDocument();
    expect(screen.getByText('IPC 通道超时')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '重试读取' }));
    await waitFor(() => {
      expect(screen.getByText('初始化统一加密密码库')).toBeInTheDocument();
    });
  });

  it('renders live TOTP 2FA code, favorite toggle, health filter, custom fields, and auto-backup settings modal', async () => {
    const notify = vi.fn();
    const unlockedStatus = makeStatus({
      initialized: true,
      unlocked: true,
      vaultId: 'vault-p1-1',
      keyEpoch: 1,
      revision: 4,
      entryCount: 2,
      updatedAt: 1_700_000_020_000,
      lockAt: Date.now() + 300_000,
    });

    const entryWithTotp = makeEntry({
      id: 'entry-totp',
      title: 'GitHub Main',
      category: 'web_app',
      username: 'lu-gh',
      password: 'Very-Strong-Unique-Password!99',
      urls: ['https://github.com'],
      appPackages: ['com.github.android'],
      tags: ['dev'],
      favorite: false,
      totp: {
        secret: RFC6238_SHA1_SECRET,
        issuer: 'GitHub',
        account: 'lu-gh',
        digits: 6,
        period: 30,
        algorithm: 'SHA1',
      },
      customFields: [{ label: 'Recovery PIN', value: '884422', hidden: true }],
    });

    const weakEntry = makeEntry({
      id: 'entry-weak',
      title: 'Legacy Weak Router',
      category: 'general',
      username: 'admin',
      password: '123456',
      favorite: false,
    });

    const harness = createMockDeskApi();
    harness.api.vault.getStatus = vi.fn(async () => unlockedStatus);
    harness.api.vault.listEntries = vi.fn(async () => ({
      ok: true as const,
      entries: [entryWithTotp, weakEntry],
      status: unlockedStatus,
    }));
    harness.api.vault.upsertEntry = vi.fn(async (input) => ({
      ok: true as const,
      entry: {
        ...entryWithTotp,
        favorite: Boolean(input.favorite),
      },
      status: { ...unlockedStatus, revision: 5 },
    }));

    render(
      <VaultView
        api={harness.api}
        peers={[SAMPLE_SELF_PEER, SAMPLE_PEER]}
        peerConfigs={{}}
        onNotify={notify}
      />,
    );

    await waitFor(() => {
      expect(screen.getByText('GitHub Main')).toBeInTheDocument();
      expect(screen.getByText('Legacy Weak Router')).toBeInTheDocument();
    });

    // Live 6-digit TOTP code renders and copy 2FA uses copySecret with raw unspaced code
    const totpEl = screen.getByTestId('vault-totp-code-entry-totp');
    const expectedCode = generateTotpCode(entryWithTotp.totp!, Date.now()).code;
    expect(totpEl.textContent?.replace(/\s+/g, '')).toBe(expectedCode);

    fireEvent.click(screen.getByRole('button', { name: '复制 GitHub Main 2FA 验证码' }));
    await waitFor(() => {
      expect(harness.api.vault.copySecret).toHaveBeenCalledWith({ text: expectedCode });
    });

    // Hidden custom field is masked by default and reveals on toggle
    expect(screen.getByTestId('vault-custom-field-entry-totp-0')).toHaveTextContent('••••••••');
    fireEvent.click(screen.getByRole('button', { name: '显示 Recovery PIN' }));
    expect(screen.getByTestId('vault-custom-field-entry-totp-0')).toHaveTextContent('884422');

    // Star favorite toggle calls upsertEntry with favorite: true
    fireEvent.click(screen.getByRole('button', { name: '收藏 GitHub Main' }));
    await waitFor(() => {
      expect(harness.api.vault.upsertEntry).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'entry-totp', favorite: true }),
      );
    });

    // Clicking Health Summary pill filters strictly to weak/reused entries
    fireEvent.click(screen.getByTestId('vault-health-summary-pill'));
    await waitFor(() => {
      expect(screen.getByText('Legacy Weak Router')).toBeInTheDocument();
      expect(screen.queryByText('GitHub Main')).not.toBeInTheDocument();
    });

    // Toggle health filter back off
    fireEvent.click(screen.getByTestId('vault-health-summary-pill'));
    await waitFor(() => {
      expect(screen.getByText('GitHub Main')).toBeInTheDocument();
    });

    // Open Auto Rolling Backup settings modal -> pick directory & run backup now
    fireEvent.click(screen.getByTestId('vault-open-backup-settings-btn'));
    expect(await screen.findByRole('dialog', { name: '自动滚动密文备份与安全设置' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '选择目录' }));
    await waitFor(() => {
      expect(harness.api.vault.pickBackupDir).toHaveBeenCalledTimes(1);
      expect(harness.api.vault.updateBackupConfig).toHaveBeenCalledWith({
        dirPath: '/Users/demo/Library/Mobile Documents/com~apple~CloudDocs/SpacefoldVault',
        enabled: true,
      });
    });

    fireEvent.click(screen.getByRole('button', { name: '立即备份' }));
    await waitFor(() => {
      expect(harness.api.vault.runBackupNow).toHaveBeenCalledTimes(1);
    });
  });

  it('supports disaster recovery from Private Git repo on uninitialized screen and transitions to Locked screen', async () => {
    const notify = vi.fn();
    const recoveredStatus = makeStatus({
      initialized: true,
      unlocked: false,
      vaultId: 'vault-recovered-1',
      keyEpoch: 1,
      revision: 5,
      entryCount: 4,
      updatedAt: 1_700_000_050_000,
    });
    const syncedGitConfig: VaultGitSyncConfig = {
      ...createDefaultVaultGitSyncConfig(),
      enabled: true,
      remoteUrl: 'git@github.com:your-name/my-private-vault.git',
      lastSyncAt: 1_700_000_050_000,
      lastPushCommit: '1234567890abcdef1234567890abcdef12345678',
      lastSyncState: 'synced',
    };

    const harness = createMockDeskApi();
    harness.api.vault.getStatus = vi.fn(async () => makeStatus());
    harness.api.vault.runGitSyncNow = vi.fn(async () => ({
      ok: true as const,
      pulled: true,
      pushed: false,
      merged: true,
      replaced: false,
      commitSha: syncedGitConfig.lastPushCommit,
      gitSync: syncedGitConfig,
      status: recoveredStatus,
      message: '已从私有 Git 仓库拉取并合并最新加密凭据',
    }));

    render(
      <VaultView
        api={harness.api}
        peers={[SAMPLE_SELF_PEER]}
        peerConfigs={{}}
        onNotify={notify}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('vault-git-recover-btn')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId('vault-git-recover-btn'));
    expect(await screen.findByRole('dialog', { name: '私有 Git 仓库双向加密同步' })).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Git 仓库地址'), {
      target: { value: 'git@github.com:your-name/my-private-vault.git' },
    });
    fireEvent.click(screen.getByRole('button', { name: '测试连接' }));
    await waitFor(() => {
      expect(harness.api.vault.testGitSyncRemote).toHaveBeenCalledWith({
        remoteUrl: 'git@github.com:your-name/my-private-vault.git',
        branch: 'main',
      });
      expect(screen.getByText(/连接成功/)).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '立即双向同步' }));
    await waitFor(() => {
      expect(harness.api.vault.updateGitSyncConfig).toHaveBeenCalledWith(
        expect.objectContaining({
          remoteUrl: 'git@github.com:your-name/my-private-vault.git',
        }),
      );
      expect(harness.api.vault.runGitSyncNow).toHaveBeenCalledWith({ mode: 'sync' });
      expect(screen.getByText('解锁 Spacefold 密码库')).toBeInTheDocument();
    });
  });

  it('updates header Git sync pill live on push events and renders conflict resolution controls', async () => {
    const notify = vi.fn();
    const unlockedStatus = makeStatus({
      initialized: true,
      unlocked: true,
      vaultId: 'vault-local-1',
      keyEpoch: 1,
      revision: 2,
      entryCount: 1,
      lockAt: Date.now() + 300_000,
    });
    const harness = createMockDeskApi();
    harness.api.vault.getStatus = vi.fn(async () => unlockedStatus);
    harness.api.vault.listEntries = vi.fn(async () => ({
      ok: true as const,
      entries: [makeEntry()],
      status: unlockedStatus,
    }));

    render(
      <VaultView
        api={harness.api}
        peers={[SAMPLE_SELF_PEER]}
        peerConfigs={{}}
        onNotify={notify}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('vault-git-sync-pill')).toBeInTheDocument();
    });

    // Push live conflict status event from main process
    act(() => {
      harness.emitVaultEvent({
        type: 'vault_git_sync_changed',
        gitSync: {
          ...createDefaultVaultGitSyncConfig(),
          enabled: true,
          remoteUrl: 'git@example.com:your-name/my-private-vault.git',
          lastSyncState: 'conflict',
          lastSyncError: '检测到远端与本机密码库标识不一致（vaultId 不匹配）',
          conflictKind: 'vault_id_mismatch',
          conflictRemoteVaultId: 'remote-vault-9999',
          conflictRemoteKeyEpoch: 2,
        },
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('vault-git-sync-pill')).toHaveTextContent('Git 冲突');
    });

    fireEvent.click(screen.getByTestId('vault-git-sync-pill'));
    expect(await screen.findByTestId('vault-git-sync-conflict-banner')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '采用云端库（覆盖本机）' }));
    await waitFor(() => {
      expect(harness.api.vault.runGitSyncNow).toHaveBeenCalledWith({ mode: 'adopt_remote' });
    });
  });

  it('supports forgotten-password recovery modal with Emergency Recovery Key and Touch ID + Authy TOTP tabs', async () => {
    const notify = vi.fn();
    const sampleRecoveryKey =
      'SFVK-GMZT-GMZT-GMZT-GMZT-GMZT-GMZT-GMZT-GMZT-GMZT-GMZT-GMZT-GMZT-GMZQ';
    const newRecoveryKey =
      'SFVK-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA';

    const lockedStatus = makeStatus({
      initialized: true,
      unlocked: false,
      vaultId: 'vault-forgot-1',
      keyEpoch: 1,
      revision: 3,
      entryCount: 1,
      touchIdAvailable: true,
      touchIdEnabled: true,
      biometricSealed: true,
      hasRecoveryKey: true,
      recoveryKeyCreatedAt: 1_700_000_000_000,
      recoveryTotpBound: true,
    });
    const unlockedAfterReset: VaultStatusSnapshot = {
      ...lockedStatus,
      unlocked: true,
      keyEpoch: 2,
      revision: 4,
      lockAt: Date.now() + 300_000,
    };

    const harness = createMockDeskApi();
    harness.api.vault.getStatus = vi.fn(async () => lockedStatus);
    harness.api.vault.resetMasterPasswordWithRecoveryKey = vi.fn(async () => ({
      ok: true as const,
      status: unlockedAfterReset,
    }));
    harness.api.vault.resetMasterPasswordWithTouchId = vi.fn(async () => ({
      ok: true as const,
      status: unlockedAfterReset,
      recoveryKey: newRecoveryKey,
      qrUri: `spacefold-recovery://v1?key=${newRecoveryKey}`,
    }));
    harness.api.vault.listEntries = vi.fn(async () => ({
      ok: true as const,
      entries: [makeEntry()],
      status: unlockedAfterReset,
    }));

    render(
      <VaultView
        api={harness.api}
        peers={[SAMPLE_SELF_PEER]}
        peerConfigs={{}}
        onNotify={notify}
      />,
    );

    const forgotBtn = await screen.findByTestId('vault-forgot-password-btn');
    fireEvent.click(forgotBtn);
    expect(await screen.findByRole('dialog', { name: '忘记主密码 · 恢复与重设' })).toBeInTheDocument();

    // Tab 1: Recovery Key validation + submit
    fireEvent.change(screen.getByLabelText(/应急恢复码/), {
      target: { value: 'SFVK-BAD-KEY' },
    });
    fireEvent.change(screen.getByLabelText(/新主密码（至少/), {
      target: { value: 'Recovered-Strong-2026!' },
    });
    fireEvent.change(screen.getByLabelText('确认新主密码'), {
      target: { value: 'Recovered-Strong-2026!' },
    });
    fireEvent.click(screen.getByRole('button', { name: '验证恢复码并重设主密码' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('应急恢复码格式无效');
    expect(harness.api.vault.resetMasterPasswordWithRecoveryKey).not.toHaveBeenCalled();

    // Switch to Tab 2: Touch ID + Authy TOTP in-place reset with generateNewRecoveryKey
    fireEvent.click(screen.getByRole('tab', { name: 'Touch ID 原地重设' }));
    expect(screen.getByLabelText(/Authy \/ TOTP 6 位动态码/)).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText(/Authy \/ TOTP 6 位动态码/), {
      target: { value: '654321' },
    });
    fireEvent.change(screen.getByLabelText(/新主密码（至少/), {
      target: { value: 'TouchId-Strong-2026!' },
    });
    fireEvent.change(screen.getByLabelText('确认新主密码'), {
      target: { value: 'TouchId-Strong-2026!' },
    });
    fireEvent.click(screen.getByLabelText('重设后生成新应急恢复码'));
    fireEvent.click(screen.getByRole('button', { name: '验证并原地重设主密码' }));

    await waitFor(() => {
      expect(harness.api.vault.resetMasterPasswordWithTouchId).toHaveBeenCalledWith({
        newPassword: 'TouchId-Strong-2026!',
        totpCode: '654321',
        generateNewRecoveryKey: true,
      });
      // Immediately displays the newly generated Emergency Kit with QR & formatted SFVK key
      expect(screen.getByTestId('vault-emergency-kit-card')).toBeInTheDocument();
      expect(screen.getByTestId('vault-recovery-key-display')).toHaveTextContent(newRecoveryKey);
      expect(screen.getByTestId('vault-recovery-qr')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '我已妥善保存，进入密码库' }));
    await waitFor(() => {
      expect(screen.getByText('Mac Studio 锁屏密码')).toBeInTheDocument();
    });

    // Also test direct Recovery Key submit path on a fresh locked render
    cleanup();
    const harness2 = createMockDeskApi();
    harness2.api.vault.getStatus = vi.fn(async () => ({
      ...lockedStatus,
      biometricSealed: false,
      recoveryTotpBound: false,
    }));
    harness2.api.vault.resetMasterPasswordWithRecoveryKey = vi.fn(async () => ({
      ok: true as const,
      status: unlockedAfterReset,
    }));
    harness2.api.vault.listEntries = vi.fn(async () => ({
      ok: true as const,
      entries: [makeEntry()],
      status: unlockedAfterReset,
    }));

    render(
      <VaultView
        api={harness2.api}
        peers={[SAMPLE_SELF_PEER]}
        peerConfigs={{}}
        onNotify={notify}
      />,
    );

    fireEvent.click(await screen.findByTestId('vault-forgot-password-btn'));
    fireEvent.change(screen.getByLabelText(/应急恢复码/), {
      target: { value: sampleRecoveryKey },
    });
    fireEvent.change(screen.getByLabelText(/新主密码（至少/), {
      target: { value: 'Recovered-Master-2026!' },
    });
    fireEvent.change(screen.getByLabelText('确认新主密码'), {
      target: { value: 'Recovered-Master-2026!' },
    });
    fireEvent.click(screen.getByRole('button', { name: '验证恢复码并重设主密码' }));

    await waitFor(() => {
      expect(harness2.api.vault.resetMasterPasswordWithRecoveryKey).toHaveBeenCalledWith({
        recoveryKey: sampleRecoveryKey,
        newPassword: 'Recovered-Master-2026!',
      });
      expect(screen.getByText('Mac Studio 锁屏密码')).toBeInTheDocument();
    });
  });

  it('opens Recovery & Authy modal to generate/copy/revoke Recovery Key and bind/unbind Authy TOTP with QR codes', async () => {
    const notify = vi.fn();
    const generatedKey =
      'SFVK-GMZT-GMZT-GMZT-GMZT-GMZT-GMZT-GMZT-GMZT-GMZT-GMZT-GMZT-GMZT-GMZQ';
    const baseUnlocked = makeStatus({
      initialized: true,
      unlocked: true,
      vaultId: 'vault-sec-1',
      keyEpoch: 1,
      revision: 2,
      entryCount: 1,
      lockAt: Date.now() + 300_000,
    });

    let liveStatus: VaultStatusSnapshot = { ...baseUnlocked };
    const harness = createMockDeskApi();
    harness.api.vault.getStatus = vi.fn(async () => ({ ...liveStatus }));
    harness.api.vault.listEntries = vi.fn(async () => ({
      ok: true as const,
      entries: [makeEntry()],
      status: { ...liveStatus },
    }));
    harness.api.vault.generateRecoveryKey = vi.fn(async () => {
      liveStatus = {
        ...liveStatus,
        hasRecoveryKey: true,
        recoveryKeyCreatedAt: 1_760_000_000_000,
        revision: liveStatus.revision + 1,
      };
      return {
        ok: true as const,
        recoveryKey: generatedKey,
        qrUri: `spacefold-recovery://v1?key=${generatedKey}`,
        createdAt: 1_760_000_000_000,
        status: { ...liveStatus },
      };
    });
    harness.api.vault.revokeRecoveryKey = vi.fn(async () => {
      liveStatus = {
        ...liveStatus,
        hasRecoveryKey: false,
        recoveryKeyCreatedAt: null,
        revision: liveStatus.revision + 1,
      };
      return { ok: true as const, status: { ...liveStatus } };
    });
    harness.api.vault.confirmRecoveryTotpSetup = vi.fn(async () => {
      liveStatus = { ...liveStatus, recoveryTotpBound: true };
      return { ok: true as const, status: { ...liveStatus } };
    });
    harness.api.vault.disableRecoveryTotp = vi.fn(async () => {
      liveStatus = { ...liveStatus, recoveryTotpBound: false };
      return { ok: true as const, status: { ...liveStatus } };
    });

    render(
      <VaultView
        api={harness.api}
        peers={[SAMPLE_SELF_PEER]}
        peerConfigs={{}}
        onNotify={notify}
      />,
    );

    const headerRecoveryBtn = await screen.findByTestId('vault-header-recovery-btn');
    fireEvent.click(headerRecoveryBtn);
    expect(await screen.findByRole('dialog', { name: '应急恢复与动态码安全' })).toBeInTheDocument();

    // Generate Recovery Key -> Emergency Kit card with QR SVG + one-click copy
    fireEvent.click(screen.getByRole('button', { name: '生成应急恢复码' }));
    await waitFor(() => {
      expect(harness.api.vault.generateRecoveryKey).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('vault-recovery-key-display')).toHaveTextContent(generatedKey);
      expect(screen.getByTestId('vault-recovery-qr')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '一键复制恢复码' }));
    await waitFor(() => {
      expect(harness.api.vault.copySecret).toHaveBeenCalledWith({ text: generatedKey });
    });

    // Bind Authy / TOTP -> QR SVG + Base32 secret + 6-digit verify
    fireEvent.click(screen.getByRole('button', { name: '绑定 Authy / 动态码' }));
    await waitFor(() => {
      expect(harness.api.vault.beginRecoveryTotpSetup).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('vault-recovery-totp-qr')).toBeInTheDocument();
      expect(screen.getByTestId('vault-recovery-totp-secret')).toHaveTextContent(
        'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ',
      );
    });

    fireEvent.click(screen.getByTestId('vault-totp-open-mac-passwords-btn'));
    await waitFor(() => {
      expect(harness.api.vault.openMacPasswordsApp).toHaveBeenCalledWith({
        otpauthUri: expect.stringMatching(/^otpauth:\/\/totp\//),
      });
    });

    fireEvent.change(screen.getByLabelText('输入验证器显示的 6 位动态码'), {
      target: { value: '123456' },
    });
    fireEvent.click(screen.getByRole('button', { name: '验证并完成绑定' }));
    await waitFor(() => {
      expect(harness.api.vault.confirmRecoveryTotpSetup).toHaveBeenCalledWith({ code: '123456' });
      expect(screen.getByRole('button', { name: '解绑动态码' })).toBeInTheDocument();
    });

    // Disable Authy / TOTP and revoke Recovery Key
    fireEvent.click(screen.getByRole('button', { name: '解绑动态码' }));
    await waitFor(() => {
      expect(harness.api.vault.disableRecoveryTotp).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(screen.getByRole('button', { name: '撤销恢复码' }));
    await waitFor(() => {
      expect(harness.api.vault.revokeRecoveryKey).toHaveBeenCalledTimes(1);
    });
  });

  it('shows amber recovery invalidation notice in VaultChangePasswordModal and renders new Emergency Kit when checked', async () => {
    const notify = vi.fn();
    const freshKey =
      'SFVK-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA-AAAA';
    const unlockedWithRecovery = makeStatus({
      initialized: true,
      unlocked: true,
      vaultId: 'vault-chpw-1',
      keyEpoch: 1,
      revision: 3,
      entryCount: 1,
      hasRecoveryKey: true,
      recoveryKeyCreatedAt: 1_760_000_000_000,
      lockAt: Date.now() + 300_000,
    });
    const harness = createMockDeskApi();
    harness.api.vault.getStatus = vi.fn(async () => unlockedWithRecovery);
    harness.api.vault.listEntries = vi.fn(async () => ({
      ok: true as const,
      entries: [makeEntry()],
      status: unlockedWithRecovery,
    }));
    harness.api.vault.changeMasterPassword = vi.fn(async () => ({
      ok: true as const,
      status: { ...unlockedWithRecovery, keyEpoch: 2, revision: 4 },
      recoveryKey: freshKey,
      qrUri: `spacefold-recovery://v1?key=${freshKey}`,
    }));

    render(
      <VaultView
        api={harness.api}
        peers={[SAMPLE_SELF_PEER]}
        peerConfigs={{}}
        onNotify={notify}
      />,
    );

    fireEvent.click(await screen.findByRole('button', { name: '修改主密码' }));
    expect(await screen.findByTestId('vault-change-pw-recovery-warning')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('当前主密码'), {
      target: { value: 'Old-Master-Password-1!' },
    });
    fireEvent.change(screen.getByLabelText(/新主密码（至少/), {
      target: { value: 'New-Master-Password-2!' },
    });
    fireEvent.change(screen.getByLabelText('确认新主密码'), {
      target: { value: 'New-Master-Password-2!' },
    });
    fireEvent.click(screen.getByLabelText('修改后立即生成新的 256 位应急恢复码'));
    fireEvent.click(screen.getByRole('button', { name: '确认重加密' }));

    await waitFor(() => {
      expect(harness.api.vault.changeMasterPassword).toHaveBeenCalledWith({
        currentPassword: 'Old-Master-Password-1!',
        newPassword: 'New-Master-Password-2!',
        generateNewRecoveryKey: true,
      });
      expect(screen.getByTestId('vault-emergency-kit-card')).toBeInTheDocument();
      expect(screen.getByTestId('vault-recovery-key-display')).toHaveTextContent(freshKey);
    });
  });
});

describe('VaultQuickAccessView — Locked/Unlocked keyboard navigation & Esc hide', () => {
  it('supports Touch ID unlock and Esc hide from locked state', async () => {
    const lockedStatus = makeStatus({
      initialized: true,
      unlocked: false,
      vaultId: 'vault-qa-1',
      keyEpoch: 1,
      revision: 1,
      entryCount: 1,
      touchIdAvailable: true,
      touchIdEnabled: true,
      biometricSealed: true,
    });
    const unlockedStatus: VaultStatusSnapshot = {
      ...lockedStatus,
      unlocked: true,
      lockAt: Date.now() + 300_000,
    };
    const harness = createMockDeskApi();
    harness.api.vault.getStatus = vi.fn(async () => lockedStatus);
    harness.api.vault.unlockWithTouchId = vi.fn(async () => ({
      ok: true as const,
      status: unlockedStatus,
    }));
    harness.api.vault.listEntries = vi.fn(async () => ({
      ok: true as const,
      entries: [makeEntry()],
      status: unlockedStatus,
    }));

    render(<VaultQuickAccessView api={harness.api} />);

    expect(await screen.findByRole('button', { name: '使用 Touch ID 一键解锁' })).toBeInTheDocument();

    // Esc hides floating window immediately
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(harness.api.vault.hideQuickAccess).toHaveBeenCalledTimes(1);

    // Touch ID unlocks directly into search mode
    fireEvent.click(screen.getByRole('button', { name: '使用 Touch ID 一键解锁' }));
    await waitFor(() => {
      expect(screen.getByLabelText('快速搜索密码库凭据')).toBeInTheDocument();
      expect(screen.getByText('Mac Studio 锁屏密码')).toBeInTheDocument();
    });
  });

  it('pins favorites first and executes ArrowDown, Enter (password), Cmd+Enter (TOTP), Cmd+U (username), and Esc', async () => {
    const unlockedStatus = makeStatus({
      initialized: true,
      unlocked: true,
      vaultId: 'vault-qa-2',
      keyEpoch: 1,
      revision: 3,
      entryCount: 2,
      lockAt: Date.now() + 300_000,
    });

    const regularEntry = makeEntry({
      id: 'qa-regular',
      title: 'Regular Server',
      username: 'ops-user',
      password: 'Regular-Password-123!',
      favorite: false,
      updatedAt: 1_700_000_099_000,
      totp: {
        secret: RFC6238_SHA1_SECRET,
        issuer: 'Ops',
        account: 'ops-user',
        digits: 6,
        period: 30,
        algorithm: 'SHA1',
      },
    });
    const favEntry = makeEntry({
      id: 'qa-fav',
      title: 'Pinned Favorite App',
      username: 'fav-user',
      password: 'Favorite-Password-456!',
      favorite: true,
      updatedAt: 1_700_000_001_000,
    });

    const harness = createMockDeskApi();
    harness.api.vault.getStatus = vi.fn(async () => unlockedStatus);
    harness.api.vault.listEntries = vi.fn(async () => ({
      ok: true as const,
      entries: [regularEntry, favEntry],
      status: unlockedStatus,
    }));

    render(<VaultQuickAccessView api={harness.api} />);

    await waitFor(() => {
      expect(screen.getByTestId('quick-vault-row-qa-fav')).toBeInTheDocument();
      expect(screen.getByTestId('quick-vault-row-qa-regular')).toBeInTheDocument();
    });

    // Favorite entry is pinned at index 0 and pre-selected
    const options = screen.getAllByRole('option');
    expect(options[0]).toHaveAttribute('data-testid', 'quick-vault-row-qa-fav');
    expect(options[0]).toHaveAttribute('aria-selected', 'true');

    // Enter copies selected favorite entry password and hides Quick Access
    fireEvent.keyDown(window, { key: 'Enter' });
    await waitFor(() => {
      expect(harness.api.vault.copySecret).toHaveBeenCalledWith({
        text: 'Favorite-Password-456!',
      });
      expect(harness.api.vault.hideQuickAccess).toHaveBeenCalledTimes(1);
    });

    // ArrowDown moves selection to qa-regular (which has TOTP)
    fireEvent.keyDown(window, { key: 'ArrowDown' });
    expect(screen.getByTestId('quick-vault-row-qa-regular')).toHaveAttribute(
      'aria-selected',
      'true',
    );

    // Cmd+Enter copies live TOTP code and hides
    const expectedTotp = generateTotpCode(regularEntry.totp!, Date.now()).code;
    fireEvent.keyDown(window, { key: 'Enter', metaKey: true });
    await waitFor(() => {
      expect(harness.api.vault.copySecret).toHaveBeenCalledWith({ text: expectedTotp });
      expect(harness.api.vault.hideQuickAccess).toHaveBeenCalledTimes(2);
    });

    // Cmd+U copies username and hides
    fireEvent.keyDown(window, { key: 'u', metaKey: true });
    await waitFor(() => {
      expect(harness.api.copyToClipboard).toHaveBeenCalledWith('ops-user');
      expect(harness.api.vault.hideQuickAccess).toHaveBeenCalledTimes(3);
    });

    // Footer "打开主窗口" opens main vault window
    fireEvent.click(screen.getByRole('button', { name: '打开主窗口' }));
    expect(harness.api.vault.openMainFromQuickAccess).toHaveBeenCalledTimes(1);
  });

  it('opens mobile QR unlock handoff modal, reacts to consumed push event, and cancels unclaimed session on close', async () => {
    const notify = vi.fn();
    const unlockedStatus = makeStatus({
      initialized: true,
      unlocked: true,
      vaultId: 'vault-handoff-1',
      keyEpoch: 2,
      revision: 3,
      entryCount: 1,
      updatedAt: Date.now(),
      lockAt: Date.now() + 300_000,
    });
    const harness = createMockDeskApi();
    harness.api.vault.getStatus = vi.fn(async () => unlockedStatus);
    harness.api.vault.listEntries = vi.fn(async () => ({
      ok: true as const,
      entries: [makeEntry()],
      status: unlockedStatus,
    }));

    render(
      <VaultView
        api={harness.api}
        peers={[SAMPLE_SELF_PEER, SAMPLE_PEER]}
        peerConfigs={{}}
        onNotify={notify}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('vault-header-handoff-btn')).toBeInTheDocument();
    });

    // Open modal -> creates handoff session once and renders SVG QR
    fireEvent.click(screen.getByTestId('vault-header-handoff-btn'));
    expect(await screen.findByTestId('vault-mobile-handoff-qr')).toBeInTheDocument();
    expect(harness.api.vault.createUnlockHandoff).toHaveBeenCalledTimes(1);

    // Closing before consumption cancels session cleanly
    fireEvent.click(screen.getByRole('button', { name: '取消并作废' }));
    await waitFor(() => {
      expect(harness.api.vault.cancelUnlockHandoff).toHaveBeenCalledWith({
        sessionId: '0123456789abcdef0123456789abcdef',
      });
    });

    // Re-open -> simulate mobile claiming session via push event -> switches to consumed state
    fireEvent.click(screen.getByTestId('vault-header-handoff-btn'));
    expect(await screen.findByTestId('vault-mobile-handoff-qr')).toBeInTheDocument();

    act(() => {
      harness.emitVaultEvent({
        type: 'vault_handoff_consumed',
        sessionId: '0123456789abcdef0123456789abcdef',
      });
    });

    expect(await screen.findByTestId('vault-handoff-consumed-state')).toBeInTheDocument();
    expect(notify).toHaveBeenCalledWith(expect.stringContaining('手机已完成扫码解锁'), 'emerald');
  });

  it('switches to Authy-style 2FA Authenticator view, copies token on card click, and creates passwordless pure-2FA entry via quick bind modal', async () => {
    const notify = vi.fn();
    const pureTotpEntry = makeEntry({
      id: 'entry-pure-2fa',
      title: 'Cloudflare',
      category: 'web_app',
      username: 'ops@example.com',
      password: '',
      totp: {
        secret: 'JBSWY3DPEHPK3PXP',
        issuer: 'Cloudflare',
        account: 'ops@example.com',
        digits: 6,
        period: 30,
        algorithm: 'SHA1',
      },
      favorite: true,
    });
    const unlockedStatus = makeStatus({
      initialized: true,
      unlocked: true,
      vaultId: 'vault-totp-ui-1',
      keyEpoch: 1,
      revision: 2,
      entryCount: 1,
      updatedAt: Date.now(),
      lockAt: Date.now() + 300_000,
    });

    let currentEntries: VaultEntryPayload[] = [pureTotpEntry];
    const harness = createMockDeskApi();
    harness.api.vault.getStatus = vi.fn(async () => unlockedStatus);
    harness.api.vault.listEntries = vi.fn(async () => ({
      ok: true as const,
      entries: currentEntries,
      status: { ...unlockedStatus, entryCount: currentEntries.length },
    }));
    harness.api.vault.upsertEntry = vi.fn(async (input) => {
      const created = makeEntry({
        id: input.id ?? 'entry-new-2fa',
        title: input.title,
        category: input.category ?? 'web_app',
        username: input.username ?? '',
        password: input.password ?? '',
        totp: input.totp ?? null,
        favorite: input.favorite ?? false,
      });
      currentEntries = [...currentEntries, created];
      return {
        ok: true as const,
        entry: created,
        status: { ...unlockedStatus, entryCount: currentEntries.length },
      };
    });

    render(
      <VaultView
        api={harness.api}
        peers={[SAMPLE_SELF_PEER, SAMPLE_PEER]}
        peerConfigs={{}}
        onNotify={notify}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('vault-view-switcher')).toBeInTheDocument();
    });

    // In credentials view, pure-2FA entry hides empty password row and shows "仅 2FA"
    expect(screen.queryByTestId('vault-password-value-entry-pure-2fa')).not.toBeInTheDocument();

    // Switch to Authy-style 2FA Authenticator segment
    fireEvent.click(screen.getByTestId('vault-segment-totp'));
    expect(screen.getByTestId('vault-totp-authenticator-view')).toBeInTheDocument();
    expect(screen.getByTestId('vault-auth-card-entry-pure-2fa')).toBeInTheDocument();
    expect(screen.getByTestId('vault-auth-next-entry-pure-2fa')).toHaveTextContent('下期');

    // Clicking the whole card copies the fresh unspaced 6-digit code and shows "已复制"
    const expectedCode = generateTotpCode(pureTotpEntry.totp!, Date.now()).code;
    fireEvent.click(screen.getByTestId('vault-auth-card-entry-pure-2fa'));
    await waitFor(() => {
      expect(harness.api.vault.copySecret).toHaveBeenCalledWith({ text: expectedCode });
      expect(screen.getByTestId('vault-auth-copied-entry-pure-2fa')).toBeInTheDocument();
    });

    // Open Quick Bind 2FA modal -> paste otpauth:// URI -> auto-fills title & saves passwordless pure-2FA
    fireEvent.click(screen.getByTestId('vault-totp-quick-add-btn'));
    expect(await screen.findByRole('dialog', { name: '绑定 2FA 动态码' })).toBeInTheDocument();

    fireEvent.change(screen.getByTestId('vault-totp-quick-secret-input'), {
      target: {
        value: 'otpauth://totp/GitHub:lu@example.com?secret=GEZDGNBVGY3TQOJQ&issuer=GitHub',
      },
    });
    expect(screen.getByTestId('vault-quick-totp-preview')).toBeInTheDocument();
    expect(screen.getByTestId('vault-totp-quick-title-input')).toHaveValue('GitHub');
    expect(screen.getByTestId('vault-totp-quick-account-input')).toHaveValue('lu@example.com');

    fireEvent.click(screen.getByTestId('vault-quick-totp-submit'));
    await waitFor(() => {
      expect(harness.api.vault.upsertEntry).toHaveBeenCalledWith(
        expect.objectContaining({
          title: 'GitHub',
          username: 'lu@example.com',
          password: '',
          totp: expect.objectContaining({
            secret: 'GEZDGNBVGY3TQOJQ',
            issuer: 'GitHub',
          }),
        }),
      );
    });
  });

  it('VaultQuickAccessView copies live 2FA on Enter when entry is pure-2FA without password', async () => {
    const pureTotpEntry = makeEntry({
      id: 'qa-pure-2fa',
      title: 'AWS Root 2FA',
      category: 'web_app',
      username: 'root@aws',
      password: '',
      totp: {
        secret: 'JBSWY3DPEHPK3PXP',
        issuer: 'AWS',
        account: 'root@aws',
        digits: 6,
        period: 30,
        algorithm: 'SHA1',
      },
    });
    const unlockedStatus = makeStatus({
      initialized: true,
      unlocked: true,
      vaultId: 'vault-qa-pure-2fa',
      entryCount: 1,
    });
    const harness = createMockDeskApi();
    harness.api.vault.getStatus = vi.fn(async () => unlockedStatus);
    harness.api.vault.listEntries = vi.fn(async () => ({
      ok: true as const,
      entries: [pureTotpEntry],
      status: unlockedStatus,
    }));

    render(<VaultQuickAccessView api={harness.api} />);

    await waitFor(() => {
      expect(screen.getByTestId('quick-vault-row-qa-pure-2fa')).toBeInTheDocument();
    });
    expect(screen.getByText('↵ 2FA')).toBeInTheDocument();

    const expectedTotp = generateTotpCode(pureTotpEntry.totp!, Date.now()).code;
    fireEvent.keyDown(window, { key: 'Enter' });
    await waitFor(() => {
      expect(harness.api.vault.copySecret).toHaveBeenCalledWith({ text: expectedTotp });
      expect(harness.api.vault.hideQuickAccess).toHaveBeenCalledTimes(1);
    });
  });
});
