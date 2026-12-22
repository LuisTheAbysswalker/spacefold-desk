// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { VaultEntryPayload, VaultStatusSnapshot } from '../../shared/types';
import { VaultView } from '../features/vault/VaultView';
import { createMockDeskApi, SAMPLE_PEERS, SAMPLE_SELF_PEER } from './mockApi';

afterEach(() => {
  cleanup();
});

const SAMPLE_PEER = SAMPLE_PEERS[0]!;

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

    // Open Add Entry modal, fill form, and submit
    fireEvent.click(screen.getByRole('button', { name: '新增凭据' }));
    expect(await screen.findByRole('dialog', { name: '新增加密凭据' })).toBeInTheDocument();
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
});
