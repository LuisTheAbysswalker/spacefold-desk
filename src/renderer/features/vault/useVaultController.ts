import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  VAULT_MIN_MASTER_PASSWORD_LENGTH,
  analyzeVaultHealth,
  createDefaultVaultGitSyncConfig,
  type SpacefoldDeskApi,
  type VaultBeginRecoveryTotpResult,
  type VaultEntryPayload,
  type VaultGenerateRecoveryKeyResult,
  type VaultGitSyncConfig,
  type VaultGitSyncConfigResult,
  type VaultGitSyncMode,
  type VaultGitSyncResult,
  type VaultResetWithTouchIdInput,
  type VaultResetWithTouchIdResult,
  type VaultStatusResult,
  type VaultStatusSnapshot,
  type VaultTestGitRemoteInput,
  type VaultTestGitRemoteResult,
  type VaultUpdateBackupConfigInput,
  type VaultUpdateGitSyncConfigInput,
  type VaultUpsertEntryInput,
} from '../../../shared/types';
import type { StatusTone } from '../../components/ui';
import { formatRemainingCountdown, sortVaultEntriesFavoritesFirst } from './vault-ui-utils';

export interface VaultImportConflictState {
  readonly remoteVaultId?: string;
  readonly remoteKeyEpoch?: number;
}

export type VaultEntryModalTarget =
  | { readonly open: false }
  | { readonly open: true; readonly entry: VaultEntryPayload | null };

export interface UseVaultControllerOptions {
  readonly api: SpacefoldDeskApi;
  readonly isActive: boolean;
  readonly onNotify: (message: string, tone: StatusTone) => void;
}

/**
 * Manages Vault IPC lifecycle, event subscriptions, auto-lock countdown ticker,
 * exclusive mutation guards, and modal visibility state for `VaultView`.
 */
export function useVaultController({ api, isActive, onNotify }: UseVaultControllerOptions) {
  const [status, setStatus] = useState<VaultStatusSnapshot | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [entries, setEntries] = useState<VaultEntryPayload[]>([]);
  const [entriesError, setEntriesError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState<boolean>(false);

  // Unlocked workspace mode & ticker
  const [activeViewMode, setActiveViewMode] = useState<'credentials' | 'totp'>('credentials');
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  // Modals
  const [entryModalTarget, setEntryModalTarget] = useState<VaultEntryModalTarget>({ open: false });
  const [quickTotpModalOpen, setQuickTotpModalOpen] = useState<boolean>(false);
  const [deleteTarget, setDeleteTarget] = useState<VaultEntryPayload | null>(null);
  const [changePasswordOpen, setChangePasswordOpen] = useState<boolean>(false);
  const [backupSettingsOpen, setBackupSettingsOpen] = useState<boolean>(false);
  const [recoveryModalOpen, setRecoveryModalOpen] = useState<boolean>(false);
  const [handoffModalOpen, setHandoffModalOpen] = useState<boolean>(false);
  const [consumedHandoffSessionId, setConsumedHandoffSessionId] = useState<string | null>(null);
  const [forgotPasswordOpen, setForgotPasswordOpen] = useState<boolean>(false);
  const [gitSync, setGitSync] = useState<VaultGitSyncConfig>(() =>
    createDefaultVaultGitSyncConfig(),
  );
  const [gitSyncModalOpen, setGitSyncModalOpen] = useState<boolean>(false);
  const [importConflict, setImportConflict] = useState<VaultImportConflictState | null>(null);

  const mountedRef = useRef<boolean>(true);
  const inFlightRef = useRef<boolean>(false);
  const entriesReqSeqRef = useRef<number>(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const clearUnlockedUiSecrets = useCallback((): void => {
    setEntries([]);
    setEntriesError(null);
    setEntryModalTarget({ open: false });
    setQuickTotpModalOpen(false);
    setDeleteTarget(null);
    setChangePasswordOpen(false);
    setBackupSettingsOpen(false);
    setRecoveryModalOpen(false);
    setHandoffModalOpen(false);
    setConsumedHandoffSessionId(null);
  }, []);

  const fetchEntries = useCallback(async (): Promise<void> => {
    const reqSeq = ++entriesReqSeqRef.current;
    try {
      const res = await api.vault.listEntries();
      if (!mountedRef.current || entriesReqSeqRef.current !== reqSeq) {
        return;
      }
      if (res.status) {
        setStatus(res.status);
      }
      if (res.ok) {
        setEntries(res.entries);
        setEntriesError(null);
      } else {
        if (res.locked) {
          clearUnlockedUiSecrets();
        } else {
          setEntriesError(res.message);
        }
      }
    } catch (err: unknown) {
      if (!mountedRef.current || entriesReqSeqRef.current !== reqSeq) {
        return;
      }
      setEntriesError(err instanceof Error ? err.message : '加载密码库条目失败');
    }
  }, [api, clearUnlockedUiSecrets]);

  const hydrateStatus = useCallback(async (): Promise<void> => {
    setLoading(true);
    setLoadError(null);
    try {
      const [nextStatus, nextGitSync] = await Promise.all([
        api.vault.getStatus(),
        api.vault.getGitSyncStatus().catch(() => createDefaultVaultGitSyncConfig()),
      ]);
      if (!mountedRef.current) {
        return;
      }
      setStatus(nextStatus);
      setGitSync(nextGitSync);
      if (nextStatus.unlocked) {
        await fetchEntries();
      } else {
        clearUnlockedUiSecrets();
      }
    } catch (err: unknown) {
      if (!mountedRef.current) {
        return;
      }
      setLoadError(err instanceof Error ? err.message : '无法获取密码库状态');
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  }, [api, clearUnlockedUiSecrets, fetchEntries]);

  useEffect(() => {
    void hydrateStatus();
  }, [hydrateStatus]);

  useEffect(() => {
    const unsubscribe = api.vault.onEvent((event) => {
      if (!mountedRef.current || event.type === 'vault_open_main') {
        return;
      }
      if (event.type === 'vault_git_sync_changed') {
        setGitSync(event.gitSync);
        return;
      }
      if (event.type === 'vault_handoff_consumed') {
        setConsumedHandoffSessionId(event.sessionId);
        onNotify('手机已完成扫码解锁，一次性授权会话已自动销毁', 'emerald');
        return;
      }
      const nextStatus = event.status;
      setStatus(nextStatus);
      if (!nextStatus.unlocked) {
        clearUnlockedUiSecrets();
        return;
      }
      if (event.type === 'vault_updated') {
        void fetchEntries();
      }
    });
    return unsubscribe;
  }, [api, clearUnlockedUiSecrets, fetchEntries, onNotify]);

  // 1-second auto-lock & live TOTP countdown ticker while active and unlocked
  const isUnlocked = Boolean(status?.unlocked);
  const lockAt = isUnlocked ? (status?.lockAt ?? null) : null;
  useEffect(() => {
    if (!isActive || !isUnlocked) {
      return undefined;
    }
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, [isActive, isUnlocked]);

  const countdownLabel = useMemo(() => formatRemainingCountdown(lockAt, nowMs), [lockAt, nowMs]);

  const runExclusive = useCallback(async <T,>(task: () => Promise<T>): Promise<T | null> => {
    if (inFlightRef.current) {
      return null;
    }
    inFlightRef.current = true;
    setBusy(true);
    setActionError(null);
    try {
      return await task();
    } finally {
      inFlightRef.current = false;
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  }, []);

  const handleCreateVault = useCallback(
    async (masterPassword: string, enableTouchId: boolean): Promise<boolean> => {
      let ok = false;
      await runExclusive(async () => {
        const res = await api.vault.createVault({ masterPassword, enableTouchId });
        if (!mountedRef.current) return;
        if (res.status) {
          setStatus(res.status);
        }
        if (res.ok) {
          ok = true;
          setEntries([]);
          setEntriesError(null);
          onNotify('端到端加密密码库已初始化并解锁', 'emerald');
        } else {
          setActionError(res.message);
        }
      });
      return ok;
    },
    [api, onNotify, runExclusive],
  );

  const handleSaveMasterPasswordToMacPasswords = useCallback(
    async (password: string): Promise<void> => {
      if (password.length < VAULT_MIN_MASTER_PASSWORD_LENGTH) {
        onNotify(`请先输入或生成至少 ${VAULT_MIN_MASTER_PASSWORD_LENGTH} 位主密码`, 'amber');
        return;
      }
      const copyRes = await api.vault.copySecret({ text: password, ttlMs: 60_000 });
      if (!mountedRef.current) return;
      if (!copyRes.ok) {
        onNotify(copyRes.message, 'crimson');
        return;
      }
      const openRes = await api.vault.openMacPasswordsApp();
      if (!mountedRef.current) return;
      const clearSec = Math.round(copyRes.clearAfterMs / 1000);
      if (openRes.ok) {
        onNotify(
          `已复制主密码（${clearSec}s 后自动清空）并打开 Mac「密码」App，按 ⌘N 新建并 ⌘V 粘贴保存`,
          'emerald',
        );
      } else {
        onNotify(`主密码已复制（${clearSec}s 后自动清空）；${openRes.message}`, 'amber');
      }
    },
    [api, onNotify],
  );

  const handleOpenOtpAuthInMacPasswords = useCallback(
    async (otpauthUri: string): Promise<void> => {
      const res = await api.vault.openMacPasswordsApp({ otpauthUri });
      if (!mountedRef.current) return;
      if (res.ok) {
        onNotify('已唤起系统「密码」App，按提示保存动态验证码即可', 'emerald');
      } else {
        onNotify(res.message, 'crimson');
      }
    },
    [api, onNotify],
  );

  const handleCreateUnlockHandoff = useCallback(() => api.vault.createUnlockHandoff(), [api]);

  const handleCancelUnlockHandoff = useCallback(
    (sessionId?: string) => api.vault.cancelUnlockHandoff(sessionId ? { sessionId } : undefined),
    [api],
  );

  const handleUnlockWithPassword = useCallback(
    async (password: string): Promise<boolean> => {
      let ok = false;
      await runExclusive(async () => {
        const res = await api.vault.unlockWithPassword(password);
        if (!mountedRef.current) return;
        if (res.status) {
          setStatus(res.status);
        }
        if (res.ok) {
          ok = true;
          await fetchEntries();
          onNotify('密码库已解锁', 'emerald');
        } else {
          setActionError(res.message);
        }
      });
      return ok;
    },
    [api, fetchEntries, onNotify, runExclusive],
  );

  const handleUnlockWithTouchId = useCallback(async (): Promise<boolean> => {
    let ok = false;
    await runExclusive(async () => {
      const res = await api.vault.unlockWithTouchId();
      if (!mountedRef.current) return;
      if (res.status) {
        setStatus(res.status);
      }
      if (res.ok) {
        ok = true;
        await fetchEntries();
        onNotify('已通过 Touch ID 解锁密码库', 'emerald');
      } else {
        setActionError(res.message);
      }
    });
    return ok;
  }, [api, fetchEntries, onNotify, runExclusive]);

  const handleLockVault = useCallback(async (): Promise<void> => {
    await runExclusive(async () => {
      const nextStatus = await api.vault.lock();
      if (!mountedRef.current) return;
      setStatus(nextStatus);
      clearUnlockedUiSecrets();
      onNotify('密码库已锁定并清零内存密钥', 'neutral');
    });
  }, [api, clearUnlockedUiSecrets, onNotify, runExclusive]);

  const handleToggleTouchId = useCallback(async (): Promise<void> => {
    if (!status) return;
    const nextEnabled = !status.touchIdEnabled;
    await runExclusive(async () => {
      const res = await api.vault.setTouchIdEnabled(nextEnabled);
      if (!mountedRef.current) return;
      if (res.status) {
        setStatus(res.status);
      }
      if (res.ok) {
        onNotify(nextEnabled ? '已启用 Touch ID 快捷解锁' : '已关闭 Touch ID 快捷解锁', 'emerald');
      } else {
        setActionError(res.message);
        onNotify(res.message, 'crimson');
      }
    });
  }, [api, onNotify, runExclusive, status]);

  const handleUpsertEntry = useCallback(
    async (input: VaultUpsertEntryInput): Promise<boolean> => {
      let succeeded = false;
      await runExclusive(async () => {
        const res = await api.vault.upsertEntry(input);
        if (!mountedRef.current) return;
        if (res.status) {
          setStatus(res.status);
        }
        if (res.ok) {
          succeeded = true;
          setEntries((prev) => {
            const exists = prev.some((item) => item.id === res.entry.id);
            const updated = exists
              ? prev.map((item) => (item.id === res.entry.id ? res.entry : item))
              : [res.entry, ...prev];
            return sortVaultEntriesFavoritesFirst(updated);
          });
          onNotify(input.id ? '凭据已重新加密保存' : '新凭据已加密入库', 'emerald');
        } else {
          if (res.locked) {
            clearUnlockedUiSecrets();
          }
          setActionError(res.message);
          onNotify(res.message, 'crimson');
        }
      });
      return succeeded;
    },
    [api, clearUnlockedUiSecrets, onNotify, runExclusive],
  );

  const handleConfirmDelete = useCallback(async (): Promise<void> => {
    if (!deleteTarget) return;
    const targetId = deleteTarget.id;
    await runExclusive(async () => {
      const res = await api.vault.deleteEntry(targetId);
      if (!mountedRef.current) return;
      if (res.status) {
        setStatus(res.status);
      }
      if (res.ok) {
        setEntries((prev) => prev.filter((item) => item.id !== targetId));
        setDeleteTarget(null);
        onNotify('凭据密文已擦除并写入同步墓碑', 'neutral');
      } else {
        if (res.locked) {
          clearUnlockedUiSecrets();
        }
        setActionError(res.message);
        onNotify(res.message, 'crimson');
      }
    });
  }, [api, clearUnlockedUiSecrets, deleteTarget, onNotify, runExclusive]);

  const handleChangeMasterPassword = useCallback(
    async (
      currentPassword: string,
      newPassword: string,
      generateNewRecoveryKey: boolean,
    ): Promise<
      | { readonly ok: true; readonly recoveryKey?: string; readonly qrUri?: string }
      | { readonly ok: false; readonly message?: string }
    > => {
      let outcome:
        | { readonly ok: true; readonly recoveryKey?: string; readonly qrUri?: string }
        | { readonly ok: false; readonly message?: string } = { ok: false };
      await runExclusive(async () => {
        const res = await api.vault.changeMasterPassword({
          currentPassword,
          newPassword,
          ...(generateNewRecoveryKey ? { generateNewRecoveryKey: true } : {}),
        });
        if (!mountedRef.current) return;
        if (res.status) {
          setStatus(res.status);
        }
        if (res.ok) {
          outcome = {
            ok: true,
            ...(res.recoveryKey && res.qrUri
              ? { recoveryKey: res.recoveryKey, qrUri: res.qrUri }
              : {}),
          };
          onNotify('主密码已更新，全部条目已完成新纪元重加密', 'emerald');
        } else {
          outcome = { ok: false, message: res.message };
          setActionError(res.message);
          onNotify(res.message, 'crimson');
        }
      });
      return outcome;
    },
    [api, onNotify, runExclusive],
  );

  const handleCopySensitiveString = useCallback(
    async (text: string, label: string): Promise<void> => {
      try {
        const res = await api.vault.copySecret({ text });
        if (!mountedRef.current) return;
        if (res.ok) {
          const secs = Math.round(res.clearAfterMs / 1000);
          onNotify(`已复制${label}（${secs} 秒后自动清空剪贴板）`, 'emerald');
        } else {
          onNotify(res.message, 'crimson');
        }
      } catch (err: unknown) {
        onNotify(err instanceof Error ? err.message : `复制${label}失败`, 'crimson');
      }
    },
    [api, onNotify],
  );

  const handleGenerateRecoveryKey = useCallback(async (): Promise<VaultGenerateRecoveryKeyResult> => {
    try {
      const res = await api.vault.generateRecoveryKey();
      if (!mountedRef.current) return res;
      if (res.status) {
        setStatus(res.status);
      }
      if (res.ok) {
        onNotify('已生成 256-bit 应急恢复码，请立即离线保存', 'emerald');
      } else {
        if (res.locked) {
          clearUnlockedUiSecrets();
        }
        onNotify(res.message, 'crimson');
      }
      return res;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : '生成应急恢复码失败';
      if (mountedRef.current) {
        onNotify(message, 'crimson');
      }
      return { ok: false, message };
    }
  }, [api, clearUnlockedUiSecrets, onNotify]);

  const handleRevokeRecoveryKey = useCallback(async (): Promise<VaultStatusResult> => {
    try {
      const res = await api.vault.revokeRecoveryKey();
      if (!mountedRef.current) return res;
      if (res.status) {
        setStatus(res.status);
      }
      if (res.ok) {
        onNotify('已撤销应急恢复码', 'neutral');
      } else {
        if (res.locked) {
          clearUnlockedUiSecrets();
        }
        onNotify(res.message, 'crimson');
      }
      return res;
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : '撤销应急恢复码失败';
      if (mountedRef.current) {
        onNotify(message, 'crimson');
      }
      return { ok: false, message };
    }
  }, [api, clearUnlockedUiSecrets, onNotify]);

  const handleResetWithRecoveryKey = useCallback(
    async (recoveryKey: string, newPassword: string): Promise<VaultStatusResult> => {
      try {
        const res = await api.vault.resetMasterPasswordWithRecoveryKey({
          recoveryKey,
          newPassword,
        });
        if (!mountedRef.current) return res;
        if (res.status) {
          setStatus(res.status);
        }
        if (res.ok) {
          await fetchEntries();
          onNotify('已通过应急恢复码重设主密码并解锁密码库', 'emerald');
        } else {
          onNotify(res.message, 'crimson');
        }
        return res;
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : '应急恢复码重设主密码失败';
        if (mountedRef.current) {
          onNotify(message, 'crimson');
        }
        return { ok: false, message };
      }
    },
    [api, fetchEntries, onNotify],
  );

  const handleBeginRecoveryTotpSetup =
    useCallback(async (): Promise<VaultBeginRecoveryTotpResult> => {
      try {
        const res = await api.vault.beginRecoveryTotpSetup();
        if (!mountedRef.current) return res;
        if (res.status) {
          setStatus(res.status);
        }
        if (!res.ok) {
          if (res.locked) {
            clearUnlockedUiSecrets();
          }
          onNotify(res.message, 'crimson');
        }
        return res;
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : '发起动态码绑定失败';
        if (mountedRef.current) {
          onNotify(message, 'crimson');
        }
        return { ok: false, message };
      }
    }, [api, clearUnlockedUiSecrets, onNotify]);

  const handleConfirmRecoveryTotpSetup = useCallback(
    async (code: string): Promise<VaultStatusResult> => {
      try {
        const res = await api.vault.confirmRecoveryTotpSetup({ code });
        if (!mountedRef.current) return res;
        if (res.status) {
          setStatus(res.status);
        }
        if (res.ok) {
          onNotify('已绑定本机 Authy / TOTP 动态码守卫', 'emerald');
        } else {
          if (res.locked) {
            clearUnlockedUiSecrets();
          }
          onNotify(res.message, 'crimson');
        }
        return res;
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : '绑定本机动态码失败';
        if (mountedRef.current) {
          onNotify(message, 'crimson');
        }
        return { ok: false, message };
      }
    },
    [api, clearUnlockedUiSecrets, onNotify],
  );

  const handleDisableRecoveryTotp = useCallback(
    async (code?: string): Promise<VaultStatusResult> => {
      try {
        const res = await api.vault.disableRecoveryTotp(code ? { code } : undefined);
        if (!mountedRef.current) return res;
        if (res.status) {
          setStatus(res.status);
        }
        if (res.ok) {
          onNotify('已解绑本机 Authy / TOTP 动态码守卫', 'neutral');
        } else {
          if (res.locked) {
            clearUnlockedUiSecrets();
          }
          onNotify(res.message, 'crimson');
        }
        return res;
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : '解绑本机动态码失败';
        if (mountedRef.current) {
          onNotify(message, 'crimson');
        }
        return { ok: false, message };
      }
    },
    [api, clearUnlockedUiSecrets, onNotify],
  );

  const handleResetWithTouchId = useCallback(
    async (input: VaultResetWithTouchIdInput): Promise<VaultResetWithTouchIdResult> => {
      try {
        const res = await api.vault.resetMasterPasswordWithTouchId(input);
        if (!mountedRef.current) return res;
        if (res.status) {
          setStatus(res.status);
        }
        if (res.ok) {
          await fetchEntries();
          onNotify('已通过 Touch ID 原地重设主密码并解锁密码库', 'emerald');
        } else {
          onNotify(res.message, 'crimson');
        }
        return res;
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : 'Touch ID 原地重设主密码失败';
        if (mountedRef.current) {
          onNotify(message, 'crimson');
        }
        return { ok: false, message };
      }
    },
    [api, fetchEntries, onNotify],
  );

  const handleCopyPassword = useCallback(
    async (entry: VaultEntryPayload): Promise<void> => {
      try {
        const res = await api.vault.copySecret({ text: entry.password });
        if (!mountedRef.current) return;
        if (res.ok) {
          const secs = Math.round(res.clearAfterMs / 1000);
          onNotify(`已复制「${entry.title}」密码（${secs} 秒后自动清空剪贴板）`, 'emerald');
        } else {
          onNotify(res.message, 'crimson');
        }
      } catch (err: unknown) {
        onNotify(err instanceof Error ? err.message : '复制密码失败', 'crimson');
      }
    },
    [api, onNotify],
  );

  const handleCopyUsername = useCallback(
    async (username: string): Promise<void> => {
      if (!username) return;
      try {
        const res = await api.copyToClipboard(username);
        if (!mountedRef.current) return;
        if (res.ok) {
          onNotify('用户名已复制到剪贴板', 'neutral');
        } else {
          onNotify(res.message, 'crimson');
        }
      } catch (err: unknown) {
        onNotify(err instanceof Error ? err.message : '复制用户名失败', 'crimson');
      }
    },
    [api, onNotify],
  );

  const handleExportEncrypted = useCallback(async (): Promise<void> => {
    await runExclusive(async () => {
      const res = await api.vault.exportEncryptedFile();
      if (!mountedRef.current) return;
      if (res.ok) {
        onNotify(`已导出加密备份（${res.entryCount} 条凭据）`, 'emerald');
      } else if (!res.canceled) {
        setActionError(res.message);
        onNotify(res.message, 'crimson');
      }
    });
  }, [api, onNotify, runExclusive]);

  const handleImportEncrypted = useCallback(
    async (replace = false): Promise<void> => {
      await runExclusive(async () => {
        const res = await api.vault.importEncryptedFile(replace ? { replace: true } : undefined);
        if (!mountedRef.current) return;
        if (res.ok) {
          setImportConflict(null);
          setStatus(res.status);
          if (res.status.unlocked) {
            await fetchEntries();
          } else {
            clearUnlockedUiSecrets();
          }
          onNotify(
            res.replaced
              ? '已覆盖导入加密密码库，请使用对应主密码解锁'
              : res.merged
                ? '已成功合并加密备份'
                : '本地密码库已是最新，无需合并变更',
            'emerald',
          );
        } else if (res.conflict === 'vault_id_mismatch') {
          setImportConflict({
            remoteVaultId: res.remoteVaultId,
            remoteKeyEpoch: res.remoteKeyEpoch,
          });
        } else if (!res.canceled) {
          setActionError(res.message);
          onNotify(res.message, 'crimson');
        }
      });
    },
    [api, clearUnlockedUiSecrets, fetchEntries, onNotify, runExclusive],
  );

  const handleToggleFavorite = useCallback(
    async (entry: VaultEntryPayload): Promise<void> => {
      await handleUpsertEntry({
        id: entry.id,
        title: entry.title,
        category: entry.category,
        username: entry.username,
        password: entry.password,
        peerIds: entry.peerIds,
        peerHosts: entry.peerHosts,
        urls: entry.urls,
        appPackages: entry.appPackages,
        totp: entry.totp,
        customFields: entry.customFields,
        tags: entry.tags,
        favorite: !entry.favorite,
        notes: entry.notes,
        autoSubmit: entry.autoSubmit,
      });
    },
    [handleUpsertEntry],
  );

  const handleCopyTotp = useCallback(
    async (entry: VaultEntryPayload, code: string): Promise<void> => {
      try {
        const res = await api.vault.copySecret({ text: code });
        if (!mountedRef.current) return;
        if (res.ok) {
          const secs = Math.round(res.clearAfterMs / 1000);
          onNotify(`已复制「${entry.title}」2FA 动态码（${secs} 秒后自动清空剪贴板）`, 'emerald');
        } else {
          onNotify(res.message, 'crimson');
        }
      } catch (err: unknown) {
        onNotify(err instanceof Error ? err.message : '复制 2FA 验证码失败', 'crimson');
      }
    },
    [api, onNotify],
  );

  const handleCopyCustomField = useCallback(
    async (label: string, value: string, hidden: boolean): Promise<void> => {
      if (!value) return;
      try {
        if (hidden) {
          const res = await api.vault.copySecret({ text: value });
          if (!mountedRef.current) return;
          if (res.ok) {
            const secs = Math.round(res.clearAfterMs / 1000);
            onNotify(`已复制「${label}」（${secs} 秒后自动清空剪贴板）`, 'emerald');
          } else {
            onNotify(res.message, 'crimson');
          }
          return;
        }
        const res = await api.copyToClipboard(value);
        if (!mountedRef.current) return;
        if (res.ok) {
          onNotify(`已复制「${label}」到剪贴板`, 'neutral');
        } else {
          onNotify(res.message, 'crimson');
        }
      } catch (err: unknown) {
        onNotify(err instanceof Error ? err.message : `复制「${label}」失败`, 'crimson');
      }
    },
    [api, onNotify],
  );

  const handlePickBackupDir = useCallback(async (): Promise<string | null> => {
    try {
      const res = await api.vault.pickBackupDir();
      if (res.canceled) {
        return null;
      }
      return res.dirPath;
    } catch (err: unknown) {
      onNotify(err instanceof Error ? err.message : '打开备份目录选择器失败', 'crimson');
      return null;
    }
  }, [api, onNotify]);

  const handleUpdateBackupConfig = useCallback(
    async (input: VaultUpdateBackupConfigInput): Promise<boolean> => {
      let ok = false;
      await runExclusive(async () => {
        const res = await api.vault.updateBackupConfig(input);
        if (!mountedRef.current) return;
        if (res.status) {
          setStatus(res.status);
        }
        if (res.ok) {
          ok = true;
          onNotify('自动滚动密文备份配置已更新', 'emerald');
        } else {
          setActionError(res.message);
          onNotify(res.message, 'crimson');
        }
      });
      return ok;
    },
    [api, onNotify, runExclusive],
  );

  const handleRunBackupNow = useCallback(async (): Promise<void> => {
    await runExclusive(async () => {
      const res = await api.vault.runBackupNow();
      if (!mountedRef.current) return;
      if (res.status) {
        setStatus(res.status);
      }
      if (res.ok) {
        onNotify('已完成纯密文备份与历史快照滚动归档', 'emerald');
      } else {
        setActionError(res.message);
        onNotify(res.message, 'crimson');
      }
    });
  }, [api, onNotify, runExclusive]);

  const handleUpdateGitSyncConfig = useCallback(
    async (input: VaultUpdateGitSyncConfigInput): Promise<VaultGitSyncConfigResult> => {
      try {
        const res = await api.vault.updateGitSyncConfig(input);
        if (!mountedRef.current) {
          return res;
        }
        if (res.gitSync) {
          setGitSync(res.gitSync);
        }
        if (res.ok) {
          onNotify('私有 Git 同步配置已更新', 'emerald');
        } else {
          onNotify(res.message, 'crimson');
        }
        return res;
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : '更新私有 Git 同步配置失败';
        if (mountedRef.current) {
          onNotify(message, 'crimson');
        }
        return { ok: false, message };
      }
    },
    [api, onNotify],
  );

  const handleTestGitSyncRemote = useCallback(
    async (input: VaultTestGitRemoteInput): Promise<VaultTestGitRemoteResult> => {
      try {
        return await api.vault.testGitSyncRemote(input);
      } catch (err: unknown) {
        return {
          ok: false,
          remoteReachable: false,
          branchExists: false,
          headSha: null,
          message: err instanceof Error ? err.message : '测试 Git 远端仓库连接失败',
        };
      }
    },
    [api],
  );

  const handleRunGitSyncNow = useCallback(
    async (mode: VaultGitSyncMode): Promise<VaultGitSyncResult> => {
      try {
        const res = await api.vault.runGitSyncNow({ mode });
        if (!mountedRef.current) {
          return res;
        }
        setGitSync(res.gitSync);
        if (res.status) {
          setStatus(res.status);
          if (res.status.unlocked) {
            if (res.ok && res.pulled) {
              await fetchEntries();
            }
          } else {
            clearUnlockedUiSecrets();
          }
        }
        if (res.ok) {
          onNotify(res.message, 'emerald');
        } else {
          onNotify(res.message, res.state === 'offline' ? 'amber' : 'crimson');
        }
        return res;
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : '执行私有 Git 同步失败';
        if (mountedRef.current) {
          onNotify(message, 'crimson');
        }
        return {
          ok: false,
          state: 'error',
          gitSync,
          message,
        };
      }
    },
    [api, clearUnlockedUiSecrets, fetchEntries, gitSync, onNotify],
  );

  const healthReport = useMemo(() => analyzeVaultHealth(entries), [entries]);

  return {
    status,
    loading,
    loadError,
    entries,
    entriesError,
    actionError,
    setActionError,
    busy,
    activeViewMode,
    setActiveViewMode,
    nowMs,
    countdownLabel,
    healthReport,
    gitSync,
    entryModalTarget,
    setEntryModalTarget,
    quickTotpModalOpen,
    setQuickTotpModalOpen,
    deleteTarget,
    setDeleteTarget,
    changePasswordOpen,
    setChangePasswordOpen,
    backupSettingsOpen,
    setBackupSettingsOpen,
    recoveryModalOpen,
    setRecoveryModalOpen,
    handoffModalOpen,
    setHandoffModalOpen,
    consumedHandoffSessionId,
    setConsumedHandoffSessionId,
    forgotPasswordOpen,
    setForgotPasswordOpen,
    gitSyncModalOpen,
    setGitSyncModalOpen,
    importConflict,
    setImportConflict,
    hydrateStatus,
    fetchEntries,
    handleCreateVault,
    handleSaveMasterPasswordToMacPasswords,
    handleOpenOtpAuthInMacPasswords,
    handleCreateUnlockHandoff,
    handleCancelUnlockHandoff,
    handleUnlockWithPassword,
    handleUnlockWithTouchId,
    handleLockVault,
    handleToggleTouchId,
    handleUpsertEntry,
    handleConfirmDelete,
    handleChangeMasterPassword,
    handleCopySensitiveString,
    handleGenerateRecoveryKey,
    handleRevokeRecoveryKey,
    handleResetWithRecoveryKey,
    handleBeginRecoveryTotpSetup,
    handleConfirmRecoveryTotpSetup,
    handleDisableRecoveryTotp,
    handleResetWithTouchId,
    handleCopyPassword,
    handleCopyUsername,
    handleExportEncrypted,
    handleImportEncrypted,
    handleToggleFavorite,
    handleCopyTotp,
    handleCopyCustomField,
    handlePickBackupDir,
    handleUpdateBackupConfig,
    handleRunBackupNow,
    handleUpdateGitSyncConfig,
    handleTestGitSyncRemote,
    handleRunGitSyncNow,
  };
}
