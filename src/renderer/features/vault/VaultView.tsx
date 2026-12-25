import {
  memo,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactElement,
} from 'react';
import {
  VAULT_MIN_MASTER_PASSWORD_LENGTH,
  analyzeVaultHealth,
  createDefaultVaultGitSyncConfig,
  formatTotpCode,
  getVaultHealthIssueIds,
  type PeerCustomConfig,
  type SpacefoldDeskApi,
  type TailscalePeer,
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
import {
  CosmicIcon,
  EmptyErrorState,
  GlassCard,
  SpacefoldButton,
  StatusPill,
  type StatusTone,
} from '../../components/ui';
import { VaultEntryModal } from './VaultEntryModal';
import { VaultQuickTotpModal } from './VaultQuickTotpModal';
import {
  VaultBackupSettingsModal,
  VaultChangePasswordModal,
  VaultDeleteEntryModal,
  VaultForgotPasswordModal,
  VaultGitSyncModal,
  VaultImportConflictModal,
  VaultMobileHandoffModal,
  VaultRecoveryModal,
  getGitSyncStateBadge,
} from './VaultSettingsModals';
import { VaultTotpAuthenticatorView } from './VaultTotpAuthenticatorView';
import {
  VAULT_CATEGORY_FILTER_OPTIONS,
  VAULT_CATEGORY_LABEL_MAP,
  VAULT_CATEGORY_TONE_MAP,
  doesEntryMatchPeer,
  evaluatePasswordStrength,
  filterVaultEntries,
  formatRemainingCountdown,
  formatVaultUpdatedTime,
  generatePassphrase,
  generateStrongPassword,
  resolveVaultPeerLabel,
  safeGenerateTotpCode,
  sortVaultEntriesFavoritesFirst,
  type VaultCategoryFilter,
} from './vault-ui-utils';

export interface VaultViewProps {
  readonly api: SpacefoldDeskApi;
  readonly isActive?: boolean;
  readonly peers: readonly TailscalePeer[];
  readonly peerConfigs: Readonly<Record<string, PeerCustomConfig>>;
  readonly onNotify: (message: string, tone: StatusTone) => void;
}

interface ImportConflictState {
  readonly remoteVaultId?: string;
  readonly remoteKeyEpoch?: number;
}

function EyeIcon({ visible }: { readonly visible: boolean }): ReactElement {
  return (
    <svg
      width={14}
      height={14}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="shrink-0"
    >
      <path d="M2.5 12s3.8-6.5 9.5-6.5 9.5 6.5 9.5 6.5-3.8 6.5-9.5 6.5S2.5 12 2.5 12Z" />
      <circle cx="12" cy="12" r="2.7" />
      {visible ? <line x1="4" y1="20" x2="20" y2="4" /> : null}
    </svg>
  );
}

function StarIcon({ filled }: { readonly filled: boolean }): ReactElement {
  return (
    <svg
      width={14}
      height={14}
      viewBox="0 0 24 24"
      fill={filled ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className="shrink-0"
    >
      <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
    </svg>
  );
}

function StrengthMeter({ password }: { readonly password: string }): ReactElement {
  const info = evaluatePasswordStrength(password);
  const fillClass =
    info.tone === 'crimson'
      ? 'bg-sf-crimson'
      : info.tone === 'amber'
        ? 'bg-sf-amber'
        : info.tone === 'emerald'
          ? 'bg-sf-emerald'
          : 'bg-sf-muted/30';

  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-[11px]">
        <span className="text-sf-muted">主密码强度</span>
        <StatusPill tone={info.tone} indicator="none" size="sm">
          {info.label}
        </StatusPill>
      </div>
      <div className="grid grid-cols-4 gap-1.5">
        {[1, 2, 3, 4].map((step) => (
          <div
            key={step}
            className={`h-1 rounded-full transition-colors ${
              info.score >= step ? fillClass : 'bg-sf-recessed'
            }`}
          />
        ))}
      </div>
    </div>
  );
}

export const VaultView = memo(function VaultView({
  api,
  isActive = true,
  peers,
  peerConfigs,
  onNotify,
}: VaultViewProps): ReactElement {
  const [status, setStatus] = useState<VaultStatusSnapshot | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [entries, setEntries] = useState<VaultEntryPayload[]>([]);
  const [entriesError, setEntriesError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [busy, setBusy] = useState<boolean>(false);

  // Uninitialized setup form
  const [setupPassword, setSetupPassword] = useState<string>('');
  const [setupConfirmPassword, setSetupConfirmPassword] = useState<string>('');
  const [setupShowPassword, setSetupShowPassword] = useState<boolean>(false);
  const [setupEnableTouchId, setSetupEnableTouchId] = useState<boolean>(false);
  const [setupTouchIdTouched, setSetupTouchIdTouched] = useState<boolean>(false);

  // Locked form
  const [unlockPassword, setUnlockPassword] = useState<string>('');

  // Unlocked filter & visibility state
  const [activeViewMode, setActiveViewMode] = useState<'credentials' | 'totp'>('credentials');
  const [categoryFilter, setCategoryFilter] = useState<VaultCategoryFilter>('all');
  const [favoritesOnly, setFavoritesOnly] = useState<boolean>(false);
  const [healthIssuesOnly, setHealthIssuesOnly] = useState<boolean>(false);
  const [peerFilterId, setPeerFilterId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState<string>('');
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const [revealedIds, setRevealedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [revealedCustomFieldKeys, setRevealedCustomFieldKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  // Modals
  const [entryModalTarget, setEntryModalTarget] = useState<
    { readonly open: false } | { readonly open: true; readonly entry: VaultEntryPayload | null }
  >({ open: false });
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
  const [importConflict, setImportConflict] = useState<ImportConflictState | null>(null);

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
    setRevealedIds(new Set());
    setRevealedCustomFieldKeys(new Set());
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
      if (!setupTouchIdTouched) {
        setSetupEnableTouchId(nextStatus.touchIdAvailable);
      }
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
  }, [api, clearUnlockedUiSecrets, fetchEntries, setupTouchIdTouched]);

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

  const countdownLabel = useMemo(
    () => formatRemainingCountdown(lockAt, nowMs),
    [lockAt, nowMs],
  );

  const runExclusive = useCallback(
    async <T,>(task: () => Promise<T>): Promise<T | null> => {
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
    },
    [],
  );

  const handleCreateVault = useCallback(
    async (event: FormEvent): Promise<void> => {
      event.preventDefault();
      if (setupPassword.length < VAULT_MIN_MASTER_PASSWORD_LENGTH) {
        setActionError(`主密码至少需要 ${VAULT_MIN_MASTER_PASSWORD_LENGTH} 位字符`);
        return;
      }
      if (setupPassword !== setupConfirmPassword) {
        setActionError('两次输入的主密码不一致');
        return;
      }
      await runExclusive(async () => {
        const res = await api.vault.createVault({
          masterPassword: setupPassword,
          enableTouchId: Boolean(status?.touchIdAvailable && setupEnableTouchId),
        });
        if (!mountedRef.current) return;
        if (res.status) {
          setStatus(res.status);
        }
        if (res.ok) {
          setSetupPassword('');
          setSetupConfirmPassword('');
          setSetupShowPassword(false);
          setEntries([]);
          setEntriesError(null);
          onNotify('端到端加密密码库已初始化并解锁', 'emerald');
        } else {
          setActionError(res.message);
        }
      });
    },
    [api, onNotify, runExclusive, setupConfirmPassword, setupEnableTouchId, setupPassword, status?.touchIdAvailable],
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

  const handleCreateUnlockHandoff = useCallback(
    () => api.vault.createUnlockHandoff(),
    [api],
  );

  const handleCancelUnlockHandoff = useCallback(
    (sessionId?: string) =>
      api.vault.cancelUnlockHandoff(sessionId ? { sessionId } : undefined),
    [api],
  );

  const handleUnlockWithPassword = useCallback(
    async (event: FormEvent): Promise<void> => {
      event.preventDefault();
      if (unlockPassword.length === 0) {
        setActionError('请输入主密码');
        return;
      }
      await runExclusive(async () => {
        const res = await api.vault.unlockWithPassword(unlockPassword);
        if (!mountedRef.current) return;
        if (res.status) {
          setStatus(res.status);
        }
        if (res.ok) {
          setUnlockPassword('');
          await fetchEntries();
          onNotify('密码库已解锁', 'emerald');
        } else {
          setActionError(res.message);
        }
      });
    },
    [api, fetchEntries, onNotify, runExclusive, unlockPassword],
  );

  const handleUnlockWithTouchId = useCallback(async (): Promise<void> => {
    await runExclusive(async () => {
      const res = await api.vault.unlockWithTouchId();
      if (!mountedRef.current) return;
      if (res.status) {
        setStatus(res.status);
      }
      if (res.ok) {
        setUnlockPassword('');
        await fetchEntries();
        onNotify('已通过 Touch ID 解锁密码库', 'emerald');
      } else {
        setActionError(res.message);
      }
    });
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
        setRevealedIds((prev) => {
          if (!prev.has(targetId)) return prev;
          const next = new Set(prev);
          next.delete(targetId);
          return next;
        });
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
          setUnlockPassword('');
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
          setUnlockPassword('');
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

  const toggleRevealCustomField = useCallback((fieldKey: string): void => {
    setRevealedCustomFieldKeys((prev) => {
      const next = new Set(prev);
      if (next.has(fieldKey)) {
        next.delete(fieldKey);
      } else {
        next.add(fieldKey);
      }
      return next;
    });
  }, []);

  const toggleRevealPassword = useCallback((entryId: string): void => {
    setRevealedIds((prev) => {
      const next = new Set(prev);
      if (next.has(entryId)) {
        next.delete(entryId);
      } else {
        next.add(entryId);
      }
      return next;
    });
  }, []);

  const categoryCounts = useMemo(() => {
    const counts: Record<VaultCategoryFilter, number> = {
      all: entries.length,
      system_login: 0,
      sudo: 0,
      ssh: 0,
      web_app: 0,
      api_secret: 0,
      general: 0,
    };
    for (const item of entries) {
      counts[item.category] += 1;
    }
    return counts;
  }, [entries]);

  const favoriteCount = useMemo(
    () => entries.reduce((sum, entry) => sum + (entry.favorite ? 1 : 0), 0),
    [entries],
  );

  const healthReport = useMemo(() => analyzeVaultHealth(entries), [entries]);
  const healthIssueIds = useMemo(() => getVaultHealthIssueIds(healthReport), [healthReport]);
  const weakIdSet = useMemo(() => new Set(healthReport.weakIds), [healthReport.weakIds]);
  const reusedIdSet = useMemo(() => new Set(healthReport.reusedIds), [healthReport.reusedIds]);
  const healthTone: StatusTone =
    healthReport.score >= 90 ? 'emerald' : healthReport.score >= 60 ? 'amber' : 'crimson';

  const peerCounts = useMemo(() => {
    const map = new Map<string, number>();
    for (const peer of peers) {
      let count = 0;
      for (const entry of entries) {
        if (doesEntryMatchPeer(entry, peer, peerConfigs)) {
          count += 1;
        }
      }
      map.set(peer.id, count);
    }
    return map;
  }, [entries, peerConfigs, peers]);

  const filteredEntries = useMemo(
    () =>
      filterVaultEntries(entries, {
        category: categoryFilter,
        peerFilterId,
        favoritesOnly,
        issueIdsFilter: healthIssuesOnly ? healthIssueIds : null,
        query: deferredSearchQuery,
        peers,
        peerConfigs,
      }),
    [
      categoryFilter,
      deferredSearchQuery,
      entries,
      favoritesOnly,
      healthIssueIds,
      healthIssuesOnly,
      peerConfigs,
      peerFilterId,
      peers,
    ],
  );

  const statusPillNode = useMemo(() => {
    if (!status) {
      return (
        <StatusPill tone="neutral" indicator="orb">
          读取中
        </StatusPill>
      );
    }
    if (!status.initialized) {
      return (
        <StatusPill tone="amber" indicator="dot">
          未初始化
        </StatusPill>
      );
    }
    if (!status.unlocked) {
      return (
        <StatusPill tone="neutral" indicator="dot">
          已锁定 · {status.entryCount} 条凭据
        </StatusPill>
      );
    }
    return (
      <StatusPill tone="emerald" indicator="pulse">
        已解锁 · {status.entryCount} 条{countdownLabel ? ` · ${countdownLabel} 后自动锁` : ''}
      </StatusPill>
    );
  }, [countdownLabel, status]);

  const gitSyncPillNode = useMemo(() => {
    const badge = getGitSyncStateBadge(gitSync.lastSyncState);
    const label = (() => {
      if (gitSync.lastSyncState === 'syncing') {
        return 'Git 同步中';
      }
      if (gitSync.lastSyncState === 'conflict') {
        return 'Git 冲突';
      }
      if (gitSync.lastSyncState === 'error') {
        return 'Git 异常';
      }
      if (gitSync.lastSyncState === 'offline') {
        return 'Git 离线';
      }
      if (gitSync.lastSyncState === 'synced') {
        return gitSync.lastPushCommit
          ? `Git 已同步 · ${gitSync.lastPushCommit.slice(0, 7)}`
          : 'Git 已同步';
      }
      if (gitSync.enabled && gitSync.remoteUrl) {
        return 'Git 已启用';
      }
      return 'Git 同步';
    })();

    return (
      <button
        type="button"
        data-testid="vault-git-sync-pill"
        title={
          gitSync.remoteUrl
            ? `私有 Git 仓库：${gitSync.remoteUrl}（点击打开同步设置）`
            : '配置私有 Git 仓库双向加密同步'
        }
        onClick={() => setGitSyncModalOpen(true)}
        className="inline-flex items-center rounded-full transition-opacity hover:opacity-90"
      >
        <StatusPill
          tone={gitSync.lastSyncState === 'idle' && !gitSync.enabled ? 'neutral' : badge.tone}
          indicator={gitSync.lastSyncState === 'idle' && !gitSync.enabled ? 'none' : badge.indicator}
          size="sm"
        >
          {label}
        </StatusPill>
      </button>
    );
  }, [gitSync]);

  // ── Loading / Fatal load error ──────────────────────────────────────────
  if (loading && !status) {
    return (
      <div className="flex h-full w-full flex-col bg-sf-surface">
        <div className="flex flex-1 items-center justify-center px-6">
          <EmptyErrorState
            kind="loading"
            variant="bare"
            title="正在读取密码库状态…"
            description="正在校验本地加密信封与 Touch ID 钥匙串可用性。"
          />
        </div>
      </div>
    );
  }

  if (loadError && !status) {
    return (
      <div className="flex h-full w-full flex-col bg-sf-surface">
        <div className="flex flex-1 items-center justify-center px-6">
          <EmptyErrorState
            kind="error"
            variant="bare"
            glyph="keyVault"
            title="无法读取密码库状态"
            description={loadError}
            actions={
              <SpacefoldButton variant="primary" size="sm" onClick={() => void hydrateStatus()}>
                重试读取
              </SpacefoldButton>
            }
          />
        </div>
      </div>
    );
  }

  const currentStatus = status!;

  return (
    <div className="flex h-full w-full flex-col overflow-hidden bg-sf-surface text-sf-text">
      {/* Unified Edge-to-Edge Top Workspace Header */}
      <header className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--sf-border-subtle)] bg-[var(--sf-im-backdrop)] px-5 py-3">
        <div className="flex min-w-0 items-center gap-3">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-[var(--sf-border)] bg-sf-elevated text-sf-text">
            <CosmicIcon glyph="keyVault" size={16} />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2 className="truncate text-sm font-semibold tracking-tight text-sf-text">
                端到端加密密码库
              </h2>
              {statusPillNode}
            </div>
            <p className="mt-0.5 truncate text-[11px] text-sf-muted">
              PBKDF2-SHA256 (600,000) · AES-256-GCM · 桌面与移动端零明文同步
            </p>
          </div>
          {currentStatus.initialized && currentStatus.unlocked ? (
            <div
              role="tablist"
              aria-label="密码库视图切换"
              data-testid="vault-view-switcher"
              className="ml-2 inline-flex shrink-0 items-center rounded-xl border border-[var(--sf-border)] bg-sf-recessed p-0.5"
            >
              <button
                type="button"
                role="tab"
                aria-selected={activeViewMode === 'credentials'}
                data-testid="vault-segment-credentials"
                onClick={() => setActiveViewMode('credentials')}
                className={`inline-flex items-center gap-1.5 rounded-[10px] px-3 py-1 text-xs font-medium transition-colors ${
                  activeViewMode === 'credentials'
                    ? 'bg-sf-elevated text-sf-text shadow-sm'
                    : 'text-sf-muted hover:text-sf-text'
                }`}
              >
                <span>凭证</span>
                <span className="font-mono text-[10.5px] sf-tabular opacity-75">
                  {entries.length}
                </span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={activeViewMode === 'totp'}
                data-testid="vault-segment-totp"
                onClick={() => setActiveViewMode('totp')}
                className={`inline-flex items-center gap-1.5 rounded-[10px] px-3 py-1 text-xs font-medium transition-colors ${
                  activeViewMode === 'totp'
                    ? 'bg-sf-elevated text-sf-text shadow-sm'
                    : 'text-sf-muted hover:text-sf-text'
                }`}
              >
                {healthReport.totpCount > 0 ? (
                  <span className="h-1.5 w-1.5 rounded-full bg-sf-emerald" />
                ) : null}
                <span>动态码 2FA</span>
                <span className="font-mono text-[10.5px] sf-tabular opacity-75">
                  {healthReport.totpCount}
                </span>
              </button>
            </div>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {gitSyncPillNode}
          {!currentStatus.unlocked ? (
            <SpacefoldButton
              variant="secondary"
              size="sm"
              icon="fileUpload"
              disabled={busy}
              onClick={() => void handleImportEncrypted(false)}
            >
              导入 .sfvault
            </SpacefoldButton>
          ) : (
            <>
              <SpacefoldButton
                variant="secondary"
                size="sm"
                icon="deviceMobile"
                data-testid="vault-header-handoff-btn"
                disabled={busy}
                onClick={() => {
                  setConsumedHandoffSessionId(null);
                  setHandoffModalOpen(true);
                }}
              >
                授权手机解锁
              </SpacefoldButton>
              <SpacefoldButton
                variant="secondary"
                size="sm"
                icon="quantumKey"
                data-testid="vault-header-recovery-btn"
                disabled={busy}
                onClick={() => setRecoveryModalOpen(true)}
              >
                应急恢复与动态码
              </SpacefoldButton>
              <SpacefoldButton
                variant="primary"
                size="sm"
                icon="plus"
                disabled={busy}
                onClick={() => {
                  if (activeViewMode === 'totp') {
                    setQuickTotpModalOpen(true);
                  } else {
                    setEntryModalTarget({ open: true, entry: null });
                  }
                }}
              >
                {activeViewMode === 'totp' ? '绑定 2FA' : '新增凭据'}
              </SpacefoldButton>
              <SpacefoldButton
                variant="secondary"
                size="sm"
                icon="daemonShield"
                disabled={busy}
                onClick={() => void handleLockVault()}
              >
                立即锁定
              </SpacefoldButton>
            </>
          )}
        </div>
      </header>

      {/* State 1: Uninitialized — Edge-to-Edge Dual-Pane Setup */}
      {!currentStatus.initialized ? (
        <div className="flex flex-1 min-h-0 overflow-hidden">
          <div className="flex flex-[58] flex-col justify-center overflow-y-auto px-8 py-8">
            <div className="w-full max-w-lg space-y-5">
              <div>
                <h3 className="text-base font-semibold tracking-tight text-sf-text">
                  初始化统一加密密码库
                </h3>
                <p className="mt-1 text-xs leading-relaxed text-sf-muted">
                  设置一条独立主密码，用于派生本地 256 位 AES-GCM 主密钥。磁盘文件与 Tailnet
                  移动端同步全程仅传输密文，Spacefold 无法找回忘记的主密码。
                </p>
              </div>

              {actionError ? (
                <div
                  role="alert"
                  className="flex items-center gap-2 rounded-xl border border-sf-crimson/25 bg-[var(--sf-crimson-soft)] px-3.5 py-2.5 text-xs text-sf-crimson"
                >
                  <CosmicIcon glyph="warning" size={14} className="shrink-0" />
                  <span>{actionError}</span>
                </div>
              ) : null}

              <form onSubmit={(e) => void handleCreateVault(e)} className="space-y-4">
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label
                      htmlFor="vault-setup-password"
                      className="block text-xs font-medium text-sf-text"
                    >
                      主密码（至少 {VAULT_MIN_MASTER_PASSWORD_LENGTH} 位）
                    </label>
                    <div className="flex items-center gap-1.5">
                      <SpacefoldButton
                        variant="secondary"
                        size="xs"
                        icon="quantumKey"
                        data-testid="vault-setup-generate-btn"
                        disabled={busy}
                        onClick={() => {
                          const generated = generateStrongPassword(20);
                          setSetupPassword(generated);
                          setSetupConfirmPassword(generated);
                          setSetupShowPassword(true);
                          setActionError(null);
                        }}
                      >
                        生成强主密码
                      </SpacefoldButton>
                      <SpacefoldButton
                        variant="secondary"
                        size="xs"
                        icon="sparkle"
                        data-testid="vault-setup-passphrase-btn"
                        disabled={busy}
                        onClick={() => {
                          const generated = generatePassphrase(5);
                          setSetupPassword(generated);
                          setSetupConfirmPassword(generated);
                          setSetupShowPassword(true);
                          setActionError(null);
                        }}
                        title="生成 5 个常见英文词 + 数字组成的高熵易记词组，方便手机键盘手动输入"
                      >
                        易记词组
                      </SpacefoldButton>
                      <SpacefoldButton
                        variant="ghost"
                        size="xs"
                        icon="holoCopy"
                        data-testid="vault-setup-save-mac-passwords-btn"
                        disabled={busy || setupPassword.length < VAULT_MIN_MASTER_PASSWORD_LENGTH}
                        onClick={() => void handleSaveMasterPasswordToMacPasswords(setupPassword)}
                        title="复制主密码（60s 自动清空）并打开 Apple「密码」App 保存至 iCloud"
                      >
                        存到 Mac 密码
                      </SpacefoldButton>
                    </div>
                  </div>
                  <div className="relative">
                    <input
                      id="vault-setup-password"
                      type={setupShowPassword ? 'text' : 'password'}
                      value={setupPassword}
                      onChange={(e) => {
                        setSetupPassword(e.target.value);
                        setActionError(null);
                      }}
                      placeholder="输入或点击右上生成高强度主密码"
                      disabled={busy}
                      autoComplete="new-password"
                      className={`sf-input w-full rounded-xl py-2.5 pl-3.5 pr-14 text-xs ${
                        setupShowPassword ? 'font-mono tracking-wide' : ''
                      }`}
                    />
                    <button
                      type="button"
                      aria-label={setupShowPassword ? '隐藏主密码' : '显示主密码'}
                      disabled={busy}
                      onClick={() => setSetupShowPassword((prev) => !prev)}
                      className="absolute right-2 top-1/2 -translate-y-1/2 rounded-lg px-2 py-1 text-[11px] font-medium text-sf-muted transition-colors hover:bg-sf-surface hover:text-sf-text disabled:opacity-50"
                    >
                      {setupShowPassword ? '隐藏' : '显示'}
                    </button>
                  </div>
                  <StrengthMeter password={setupPassword} />
                  {setupPassword.length >= VAULT_MIN_MASTER_PASSWORD_LENGTH ? (
                    <p className="text-[11px] leading-relaxed text-sf-muted">
                      建议点击「存到 Mac 密码」，系统会复制主密码（60 秒自动清空）并打开 Apple
                      「密码」App，按 <span className="font-mono text-sf-text">⌘N</span> 新建后{' '}
                      <span className="font-mono text-sf-text">⌘V</span> 粘贴即可安全同步至 iCloud。
                    </p>
                  ) : null}
                </div>

                <div className="space-y-1.5">
                  <label
                    htmlFor="vault-setup-confirm"
                    className="block text-xs font-medium text-sf-text"
                  >
                    确认主密码
                  </label>
                  <input
                    id="vault-setup-confirm"
                    type={setupShowPassword ? 'text' : 'password'}
                    value={setupConfirmPassword}
                    onChange={(e) => {
                      setSetupConfirmPassword(e.target.value);
                      setActionError(null);
                    }}
                    placeholder="再次输入主密码"
                    disabled={busy}
                    autoComplete="new-password"
                    className={`sf-input w-full rounded-xl px-3.5 py-2.5 text-xs ${
                      setupShowPassword ? 'font-mono tracking-wide' : ''
                    }`}
                  />
                </div>

                <label
                  className={`flex items-center justify-between gap-3 rounded-xl border border-[var(--sf-border)] bg-sf-recessed px-3.5 py-3 ${
                    currentStatus.touchIdAvailable ? 'cursor-pointer' : 'opacity-60'
                  }`}
                >
                  <div className="min-w-0">
                    <p className="text-xs font-medium text-sf-text">启用 macOS Touch ID 快捷解锁</p>
                    <p className="mt-0.5 text-[11px] text-sf-muted">
                      {currentStatus.touchIdAvailable
                        ? '经系统安全钥匙串（safeStorage）封存派生密钥，支持一键指纹解锁'
                        : '当前环境不支持 Touch ID 或系统安全钥匙串不可用，将仅使用主密码解锁'}
                    </p>
                  </div>
                  <input
                    type="checkbox"
                    checked={currentStatus.touchIdAvailable && setupEnableTouchId}
                    disabled={busy || !currentStatus.touchIdAvailable}
                    onChange={(e) => {
                      setSetupTouchIdTouched(true);
                      setSetupEnableTouchId(e.target.checked);
                    }}
                    className="h-4 w-4 shrink-0 accent-current"
                  />
                </label>

                <div className="flex flex-wrap items-center gap-2.5 pt-1">
                  <SpacefoldButton
                    variant="primary"
                    size="md"
                    icon="keyVault"
                    loading={busy}
                    type="submit"
                  >
                    创建加密密码库
                  </SpacefoldButton>
                  <SpacefoldButton
                    variant="secondary"
                    size="md"
                    icon="fileUpload"
                    disabled={busy}
                    onClick={() => void handleImportEncrypted(false)}
                  >
                    从 .sfvault 恢复
                  </SpacefoldButton>
                  <SpacefoldButton
                    variant="secondary"
                    size="md"
                    icon="orbitalSync"
                    data-testid="vault-git-recover-btn"
                    disabled={busy}
                    onClick={() => setGitSyncModalOpen(true)}
                  >
                    从私有 Git 仓库恢复
                  </SpacefoldButton>
                </div>
              </form>
            </div>
          </div>

          <aside className="flex flex-[42] flex-col justify-center border-l border-[var(--sf-border-subtle)] bg-sf-recessed px-8 py-8">
            <div className="space-y-4">
              <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-sf-muted">
                零信任端到端安全模型
              </p>
              <GlassCard variant="recessed" padding="md" className="space-y-2.5">
                <div className="flex items-start gap-2.5">
                  <CosmicIcon glyph="daemonShield" size={16} className="mt-0.5 shrink-0 text-sf-text" />
                  <div>
                    <p className="text-xs font-medium text-sf-text">磁盘与网络全程密文</p>
                    <p className="mt-0.5 text-[11px] leading-relaxed text-sf-muted">
                      每条凭据绑定 vaultId / keyEpoch / entryId AAD 与独立 12 字节随机 IV；删除条目即刻擦除密文写入墓碑。
                    </p>
                  </div>
                </div>
              </GlassCard>
              <GlassCard variant="recessed" padding="md" className="space-y-2.5">
                <div className="flex items-start gap-2.5">
                  <CosmicIcon glyph="deviceMobile" size={16} className="mt-0.5 shrink-0 text-sf-text" />
                  <div>
                    <p className="text-xs font-medium text-sf-text">移动端远控锁屏直输</p>
                    <p className="mt-0.5 text-[11px] leading-relaxed text-sf-muted">
                      通过 Tailnet 伴侣自动执行密文 LWW 合并，无需桌面解锁即可同步；手机端逐字注入纯键盘事件，绝不碰剪贴板。
                    </p>
                  </div>
                </div>
              </GlassCard>
              <GlassCard variant="recessed" padding="md" className="space-y-2.5">
                <div className="flex items-start gap-2.5">
                  <CosmicIcon glyph="snoozeClock" size={16} className="mt-0.5 shrink-0 text-sf-text" />
                  <div>
                    <p className="text-xs font-medium text-sf-text">自动上锁与内存清零</p>
                    <p className="mt-0.5 text-[11px] leading-relaxed text-sf-muted">
                      空闲 5 分钟自动上锁并执行 Buffer.fill(0) 抹除主密钥；桌面复制密码 30 秒后自动清空剪贴板且绝不外泄至伴侣同步。
                    </p>
                  </div>
                </div>
              </GlassCard>
            </div>
          </aside>
        </div>
      ) : null}

      {/* State 2: Locked — Edge-to-Edge Dual-Pane Unlock */}
      {currentStatus.initialized && !currentStatus.unlocked ? (
        <div className="flex flex-1 min-h-0 overflow-hidden">
          <div className="flex flex-[58] flex-col justify-center overflow-y-auto px-8 py-8">
            <div className="w-full max-w-md space-y-5">
              <div>
                <h3 className="text-base font-semibold tracking-tight text-sf-text">
                  解锁 Spacefold 密码库
                </h3>
                <p className="mt-1 text-xs leading-relaxed text-sf-muted">
                  当前共保存 {currentStatus.entryCount} 条加密凭据。解锁后将在{' '}
                  {Math.round(currentStatus.autoLockSeconds / 60)} 分钟无操作后自动上锁。
                </p>
              </div>

              {actionError ? (
                <div
                  role="alert"
                  className="flex items-center gap-2 rounded-xl border border-sf-crimson/25 bg-[var(--sf-crimson-soft)] px-3.5 py-2.5 text-xs text-sf-crimson"
                >
                  <CosmicIcon glyph="warning" size={14} className="shrink-0" />
                  <span>{actionError}</span>
                </div>
              ) : null}

              {currentStatus.touchIdAvailable && currentStatus.biometricSealed ? (
                <div className="space-y-2 rounded-xl border border-[var(--sf-border-strong)] bg-sf-elevated p-4">
                  <div className="flex items-center justify-between gap-2">
                    <div>
                      <p className="text-xs font-semibold text-sf-text">Touch ID 快捷解锁</p>
                      <p className="mt-0.5 text-[11px] text-sf-muted">
                        已绑定当前密钥纪元 v{currentStatus.keyEpoch}
                      </p>
                    </div>
                    <SpacefoldButton
                      variant="primary"
                      size="md"
                      icon="quantumKey"
                      loading={busy}
                      onClick={() => void handleUnlockWithTouchId()}
                    >
                      使用 Touch ID 解锁
                    </SpacefoldButton>
                  </div>
                </div>
              ) : null}

              <form onSubmit={(e) => void handleUnlockWithPassword(e)} className="space-y-3.5">
                <div className="space-y-1.5">
                  <label
                    htmlFor="vault-unlock-password"
                    className="block text-xs font-medium text-sf-text"
                  >
                    主密码解锁
                  </label>
                  <input
                    id="vault-unlock-password"
                    type="password"
                    value={unlockPassword}
                    onChange={(e) => {
                      setUnlockPassword(e.target.value);
                      setActionError(null);
                    }}
                    placeholder="输入密码库主密码"
                    disabled={busy}
                    autoComplete="current-password"
                    className="sf-input w-full rounded-xl px-3.5 py-2.5 text-xs"
                  />
                </div>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <SpacefoldButton
                    variant={
                      currentStatus.touchIdAvailable && currentStatus.biometricSealed
                        ? 'secondary'
                        : 'primary'
                    }
                    size="md"
                    icon="keyVault"
                    loading={busy}
                    type="submit"
                  >
                    主密码解锁
                  </SpacefoldButton>
                  {currentStatus.hasRecoveryKey || currentStatus.biometricSealed ? (
                    <button
                      type="button"
                      data-testid="vault-forgot-password-btn"
                      disabled={busy}
                      onClick={() => setForgotPasswordOpen(true)}
                      className="text-xs font-medium text-sf-muted underline-offset-4 transition-colors hover:text-sf-text hover:underline disabled:opacity-50"
                    >
                      忘记主密码？
                    </button>
                  ) : null}
                </div>
              </form>
            </div>
          </div>

          <aside className="flex flex-[42] flex-col justify-center border-l border-[var(--sf-border-subtle)] bg-sf-recessed px-8 py-8">
            <div className="space-y-3">
              <p className="text-[11px] font-semibold uppercase tracking-[0.12em] text-sf-muted">
                加密信封元数据（仅摘要，零明文）
              </p>
              <GlassCard variant="recessed" padding="md" className="space-y-2.5 text-xs">
                <div className="flex items-center justify-between">
                  <span className="text-sf-muted">密码库 ID</span>
                  <span className="font-mono text-sf-text">
                    {currentStatus.vaultId ? `${currentStatus.vaultId.slice(0, 14)}…` : '—'}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-sf-muted">密钥纪元 / 修订号</span>
                  <span className="font-mono sf-tabular text-sf-text">
                    v{currentStatus.keyEpoch} · rev {currentStatus.revision}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-sf-muted">有效凭据数</span>
                  <span className="font-mono sf-tabular text-sf-text">
                    {currentStatus.entryCount}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-sf-muted">最近更新时间</span>
                  <span className="font-mono sf-tabular text-sf-text">
                    {formatVaultUpdatedTime(currentStatus.updatedAt)}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-sf-muted">Touch ID 封存</span>
                  <span className="text-sf-text">
                    {currentStatus.biometricSealed ? '已启用' : '未启用'}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-sf-muted">应急恢复码</span>
                  <span className="text-sf-text">
                    {currentStatus.hasRecoveryKey ? '已启用' : '未启用'}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-sf-muted">本机动态码守卫</span>
                  <span className="text-sf-text">
                    {currentStatus.recoveryTotpBound ? '已绑定' : '未绑定'}
                  </span>
                </div>
              </GlassCard>
              <p className="text-[11px] leading-relaxed text-sf-muted">
                锁定期间移动端仍可经 Tailnet 伴侣执行加密信封同步与 LWW 合并，无需解锁本机。
              </p>
            </div>
          </aside>
        </div>
      ) : null}

      {/* State 3: Unlocked — Full-Bleed Dual-Pane Vault Workspace or Authy 2FA View */}
      {currentStatus.initialized && currentStatus.unlocked ? (
        activeViewMode === 'totp' ? (
          <VaultTotpAuthenticatorView
            entries={entries}
            nowMs={nowMs}
            busy={busy}
            onCopyTotp={handleCopyTotp}
            onToggleFavorite={handleToggleFavorite}
            onEditEntry={(entry) => setEntryModalTarget({ open: true, entry })}
            onDeleteEntry={(entry) => setDeleteTarget(entry)}
            onOpenQuickAdd={() => setQuickTotpModalOpen(true)}
          />
        ) : (
        <div className="flex flex-1 min-h-0 overflow-hidden">
          {/* Left Filter & Vault Security Rail */}
          <aside className="flex w-[248px] shrink-0 flex-col justify-between overflow-y-auto border-r border-[var(--sf-border-subtle)] bg-[var(--sf-im-backdrop)] p-3.5">
            <div className="space-y-5">
              {/* Quick Filters: Favorites & Health Check */}
              <div className="space-y-1">
                <p className="px-2 text-[10px] font-semibold uppercase tracking-[0.12em] text-sf-muted">
                  快捷筛选
                </p>
                <button
                  type="button"
                  aria-pressed={favoritesOnly}
                  onClick={() => setFavoritesOnly((prev) => !prev)}
                  className={`flex w-full items-center justify-between rounded-xl border px-2.5 py-2 text-xs font-medium transition-colors ${
                    favoritesOnly
                      ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text'
                      : 'border-transparent text-sf-muted hover:bg-sf-recessed hover:text-sf-text'
                  }`}
                >
                  <span className="flex items-center gap-1.5">
                    <StarIcon filled={favoritesOnly} />
                    <span>收藏</span>
                  </span>
                  <span className="font-mono text-[11px] sf-tabular opacity-75">
                    {favoriteCount}
                  </span>
                </button>
                <button
                  type="button"
                  data-testid="vault-health-rail-btn"
                  aria-pressed={healthIssuesOnly}
                  onClick={() => setHealthIssuesOnly((prev) => !prev)}
                  className={`flex w-full items-center justify-between rounded-xl border px-2.5 py-2 text-xs font-medium transition-colors ${
                    healthIssuesOnly
                      ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text'
                      : 'border-transparent text-sf-muted hover:bg-sf-recessed hover:text-sf-text'
                  }`}
                >
                  <span className="truncate">健康体检</span>
                  <StatusPill tone={healthTone} indicator="none" size="sm">
                    {healthReport.score} 分
                  </StatusPill>
                </button>
              </div>

              {/* Categories */}
              <div className="space-y-1">
                <p className="px-2 text-[10px] font-semibold uppercase tracking-[0.12em] text-sf-muted">
                  凭据分类
                </p>
                {VAULT_CATEGORY_FILTER_OPTIONS.map((opt) => {
                  const active = categoryFilter === opt.id;
                  const count = categoryCounts[opt.id];
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setCategoryFilter(opt.id)}
                      aria-pressed={active}
                      className={`flex w-full items-center justify-between rounded-xl border px-2.5 py-2 text-xs font-medium transition-colors ${
                        active
                          ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text'
                          : 'border-transparent text-sf-muted hover:bg-sf-recessed hover:text-sf-text'
                      }`}
                    >
                      <span className="truncate">{opt.label}</span>
                      <span className="font-mono text-[11px] sf-tabular opacity-75">{count}</span>
                    </button>
                  );
                })}
              </div>

              {/* Tailnet Peer Filter */}
              <div className="space-y-1">
                <div className="flex items-center justify-between px-2">
                  <p className="text-[10px] font-semibold uppercase tracking-[0.12em] text-sf-muted">
                    按 Tailnet 设备筛选
                  </p>
                  {peerFilterId !== null ? (
                    <button
                      type="button"
                      onClick={() => setPeerFilterId(null)}
                      className="text-[10px] text-sf-muted hover:text-sf-text"
                    >
                      重置
                    </button>
                  ) : null}
                </div>
                <button
                  type="button"
                  onClick={() => setPeerFilterId(null)}
                  aria-pressed={peerFilterId === null}
                  className={`flex w-full items-center justify-between rounded-xl border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                    peerFilterId === null
                      ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text'
                      : 'border-transparent text-sf-muted hover:bg-sf-recessed hover:text-sf-text'
                  }`}
                >
                  <span>全部设备</span>
                  <span className="font-mono text-[11px] sf-tabular opacity-75">
                    {entries.length}
                  </span>
                </button>
                {peers.map((peer) => {
                  const active = peerFilterId === peer.id;
                  const count = peerCounts.get(peer.id) ?? 0;
                  const label = resolveVaultPeerLabel(peer, peerConfigs);
                  return (
                    <button
                      key={peer.id}
                      type="button"
                      onClick={() => setPeerFilterId(active ? null : peer.id)}
                      aria-pressed={active}
                      className={`flex w-full items-center justify-between gap-2 rounded-xl border px-2.5 py-1.5 text-xs transition-colors ${
                        active
                          ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text font-medium'
                          : 'border-transparent text-sf-muted hover:bg-sf-recessed hover:text-sf-text'
                      }`}
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <span
                          className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                            peer.online ? 'bg-sf-emerald' : 'bg-sf-muted/50'
                          }`}
                        />
                        <span className="truncate">{label}</span>
                      </span>
                      <span className="font-mono text-[11px] sf-tabular opacity-75">{count}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Bottom Security & Backup Controls */}
            <div className="mt-5 space-y-2 border-t border-[var(--sf-border-subtle)] pt-3.5">
              <div className="flex items-center justify-between px-1 text-[11px]">
                <span className="text-sf-muted">纪元 / 修订</span>
                <span className="font-mono sf-tabular text-sf-text">
                  v{currentStatus.keyEpoch} · rev {currentStatus.revision}
                </span>
              </div>

              <button
                type="button"
                data-testid="vault-open-git-sync-btn"
                disabled={busy}
                onClick={() => setGitSyncModalOpen(true)}
                className="flex w-full items-center justify-between rounded-xl border border-[var(--sf-border)] bg-sf-recessed px-2.5 py-2 text-xs transition-colors hover:border-[var(--sf-border-strong)]"
              >
                <span className="text-sf-text">私有 Git 同步</span>
                <StatusPill
                  tone={getGitSyncStateBadge(gitSync.lastSyncState).tone}
                  indicator={getGitSyncStateBadge(gitSync.lastSyncState).indicator}
                  size="sm"
                >
                  {gitSync.lastSyncState === 'idle'
                    ? gitSync.enabled
                      ? '已开'
                      : '未开'
                    : getGitSyncStateBadge(gitSync.lastSyncState).label}
                </StatusPill>
              </button>

              <button
                type="button"
                data-testid="vault-open-backup-settings-btn"
                disabled={busy}
                onClick={() => setBackupSettingsOpen(true)}
                className="flex w-full items-center justify-between rounded-xl border border-[var(--sf-border)] bg-sf-recessed px-2.5 py-2 text-xs transition-colors hover:border-[var(--sf-border-strong)]"
              >
                <span className="text-sf-text">自动密文备份</span>
                <StatusPill
                  tone={
                    currentStatus.autoBackup.lastBackupError
                      ? 'crimson'
                      : currentStatus.autoBackup.enabled
                        ? 'emerald'
                        : 'neutral'
                  }
                  indicator="dot"
                  size="sm"
                >
                  {currentStatus.autoBackup.lastBackupError
                    ? '异常'
                    : currentStatus.autoBackup.enabled
                      ? '已开'
                      : '未开'}
                </StatusPill>
              </button>

              <button
                type="button"
                data-testid="vault-open-recovery-rail-btn"
                disabled={busy}
                onClick={() => setRecoveryModalOpen(true)}
                className="flex w-full items-center justify-between rounded-xl border border-[var(--sf-border)] bg-sf-recessed px-2.5 py-2 text-xs transition-colors hover:border-[var(--sf-border-strong)]"
              >
                <span className="text-sf-text">应急恢复与动态码</span>
                <StatusPill
                  tone={
                    currentStatus.hasRecoveryKey || currentStatus.recoveryTotpBound
                      ? 'emerald'
                      : 'neutral'
                  }
                  indicator="dot"
                  size="sm"
                >
                  {currentStatus.hasRecoveryKey && currentStatus.recoveryTotpBound
                    ? '双保护'
                    : currentStatus.hasRecoveryKey
                      ? '恢复码'
                      : currentStatus.recoveryTotpBound
                        ? '动态码'
                        : '未配'}
                </StatusPill>
              </button>

              {currentStatus.touchIdAvailable ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleToggleTouchId()}
                  className="flex w-full items-center justify-between rounded-xl border border-[var(--sf-border)] bg-sf-recessed px-2.5 py-2 text-xs transition-colors hover:border-[var(--sf-border-strong)]"
                >
                  <span className="text-sf-text">Touch ID 解锁</span>
                  <StatusPill
                    tone={currentStatus.touchIdEnabled ? 'emerald' : 'neutral'}
                    indicator="dot"
                    size="sm"
                  >
                    {currentStatus.touchIdEnabled ? '已开' : '关闭'}
                  </StatusPill>
                </button>
              ) : null}

              <div className="grid grid-cols-2 gap-1.5">
                <SpacefoldButton
                  variant="secondary"
                  size="xs"
                  disabled={busy}
                  onClick={() => void handleExportEncrypted()}
                >
                  导出备份
                </SpacefoldButton>
                <SpacefoldButton
                  variant="secondary"
                  size="xs"
                  disabled={busy}
                  onClick={() => void handleImportEncrypted(false)}
                >
                  导入备份
                </SpacefoldButton>
              </div>

              <SpacefoldButton
                variant="ghost"
                size="xs"
                icon="quantumKey"
                disabled={busy}
                className="w-full"
                onClick={() => setChangePasswordOpen(true)}
              >
                修改主密码
              </SpacefoldButton>
            </div>
          </aside>

          {/* Right Main Credential List Pane */}
          <div className="flex min-w-0 flex-1 flex-col overflow-hidden bg-sf-surface">
            {/* Search & Health Summary Sub-toolbar */}
            <div className="flex shrink-0 flex-wrap items-center gap-2.5 border-b border-[var(--sf-border-subtle)] px-5 py-3">
              <div className="relative min-w-[200px] flex-1">
                <CosmicIcon
                  glyph="search"
                  size={14}
                  className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sf-muted"
                />
                <input
                  type="search"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="搜索标题、用户名、网站域名、标签、Tailnet 主机或备注…"
                  aria-label="搜索密码库凭据"
                  className="sf-input w-full rounded-xl py-2 pl-9 pr-3 text-xs"
                />
              </div>
              <button
                type="button"
                data-testid="vault-health-summary-pill"
                aria-pressed={healthIssuesOnly}
                title={
                  healthIssueIds.size > 0
                    ? `弱密码 ${healthReport.weakIds.length} 条 · 重复密码 ${healthReport.reusedIds.length} 条（${healthReport.reusedGroupCount} 组），点击一键筛选`
                    : '全部密码强度良好且无重复复用'
                }
                onClick={() => setHealthIssuesOnly((prev) => !prev)}
                className={`inline-flex shrink-0 items-center gap-1.5 rounded-xl border px-2.5 py-1.5 text-[11px] font-medium transition-colors ${
                  healthIssuesOnly
                    ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text'
                    : 'border-[var(--sf-border)] bg-sf-recessed text-sf-muted hover:border-[var(--sf-border-strong)] hover:text-sf-text'
                }`}
              >
                <StatusPill tone={healthTone} indicator="dot" size="sm">
                  健康 {healthReport.score} 分
                </StatusPill>
                <span className="sf-tabular">
                  {healthIssueIds.size > 0
                    ? `弱 ${healthReport.weakIds.length} · 重复 ${healthReport.reusedIds.length}`
                    : `2FA ${healthReport.totpCount}`}
                </span>
              </button>
              <span className="shrink-0 font-mono text-[11px] sf-tabular text-sf-muted">
                {filteredEntries.length} / {entries.length}
              </span>
            </div>

            {gitSync.lastSyncState === 'conflict' ? (
              <div
                role="alert"
                className="mx-5 mt-3 flex items-center justify-between gap-2 rounded-xl border border-sf-crimson/30 bg-[var(--sf-crimson-soft)] px-3.5 py-2 text-xs text-sf-crimson"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <CosmicIcon glyph="warning" size={14} className="shrink-0" />
                  <span className="truncate">
                    私有 Git 同步冲突：{gitSync.lastSyncError ?? '请手动选择云端或本机版本'}
                  </span>
                </div>
                <SpacefoldButton
                  variant="ghost"
                  size="xs"
                  onClick={() => setGitSyncModalOpen(true)}
                >
                  解决冲突
                </SpacefoldButton>
              </div>
            ) : null}

            {currentStatus.autoBackup.lastBackupError ? (
              <div
                role="alert"
                className="mx-5 mt-3 flex items-center justify-between gap-2 rounded-xl border border-sf-amber/30 bg-[var(--sf-amber-soft)] px-3.5 py-2 text-xs text-sf-amber"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <CosmicIcon glyph="warning" size={14} className="shrink-0" />
                  <span className="truncate">
                    自动密文备份失败：{currentStatus.autoBackup.lastBackupError}
                  </span>
                </div>
                <SpacefoldButton
                  variant="ghost"
                  size="xs"
                  onClick={() => setBackupSettingsOpen(true)}
                >
                  检查备份设置
                </SpacefoldButton>
              </div>
            ) : null}

            {actionError || entriesError ? (
              <div
                role="alert"
                className="mx-5 mt-3 flex items-center justify-between gap-2 rounded-xl border border-sf-crimson/25 bg-[var(--sf-crimson-soft)] px-3.5 py-2.5 text-xs text-sf-crimson"
              >
                <div className="flex min-w-0 items-center gap-2">
                  <CosmicIcon glyph="warning" size={14} className="shrink-0" />
                  <span className="truncate">{actionError ?? entriesError}</span>
                </div>
                <SpacefoldButton
                  variant="ghost"
                  size="xs"
                  onClick={() => {
                    setActionError(null);
                    void fetchEntries();
                  }}
                >
                  重试
                </SpacefoldButton>
              </div>
            ) : null}

            <div className="flex-1 overflow-y-auto px-5 py-4">
              {entries.length === 0 ? (
                <div className="flex h-full items-center justify-center">
                  <EmptyErrorState
                    kind="empty"
                    variant="bare"
                    glyph="keyVault"
                    title="密码库尚无凭据条目"
                    description="添加系统锁屏、sudo 或 SSH 密码并绑定 Tailnet 设备，手机端远控时即可一键安全输密。"
                    actions={
                      <SpacefoldButton
                        variant="primary"
                        size="sm"
                        icon="plus"
                        onClick={() => setEntryModalTarget({ open: true, entry: null })}
                      >
                        新增第一条凭据
                      </SpacefoldButton>
                    }
                  />
                </div>
              ) : filteredEntries.length === 0 ? (
                <div className="flex h-full items-center justify-center">
                  <EmptyErrorState
                    kind="empty"
                    variant="bare"
                    glyph="search"
                    title="没有匹配的凭据"
                    description="请尝试清除搜索关键词或切换分类与设备筛选。"
                    actions={
                      <SpacefoldButton
                        variant="secondary"
                        size="sm"
                        onClick={() => {
                          setSearchQuery('');
                          setCategoryFilter('all');
                          setFavoritesOnly(false);
                          setHealthIssuesOnly(false);
                          setPeerFilterId(null);
                        }}
                      >
                        清除全部筛选
                      </SpacefoldButton>
                    }
                  />
                </div>
              ) : (
                <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
                  {filteredEntries.map((entry) => {
                    const isRevealed = revealedIds.has(entry.id);
                    const isWeak = weakIdSet.has(entry.id);
                    const isReused = reusedIdSet.has(entry.id);
                    const totpSnap = safeGenerateTotpCode(entry.totp, nowMs);
                    const matchedPeers = peers.filter((peer) =>
                      doesEntryMatchPeer(entry, peer, peerConfigs),
                    );
                    const unmatchedHosts = entry.peerHosts.filter((host) => {
                      const low = host.trim().toLowerCase();
                      return !matchedPeers.some(
                        (peer) =>
                          peer.ip.toLowerCase() === low ||
                          peer.hostName.toLowerCase() === low ||
                          resolveVaultPeerLabel(peer, peerConfigs).toLowerCase() === low,
                      );
                    });

                    return (
                      <article
                        key={entry.id}
                        data-testid={`vault-entry-card-${entry.id}`}
                        className="flex flex-col justify-between gap-3 rounded-2xl border border-[var(--sf-border)] bg-sf-elevated p-4 transition-colors hover:border-[var(--sf-border-strong)]"
                      >
                        <div className="space-y-2.5">
                          {/* Card Header */}
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0 space-y-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <StatusPill
                                  tone={VAULT_CATEGORY_TONE_MAP[entry.category]}
                                  indicator="none"
                                  size="sm"
                                >
                                  {VAULT_CATEGORY_LABEL_MAP[entry.category]}
                                </StatusPill>
                                {entry.password.length === 0 && entry.totp !== null ? (
                                  <StatusPill tone="emerald" indicator="none" size="sm">
                                    仅 2FA
                                  </StatusPill>
                                ) : null}
                                {entry.autoSubmit && entry.password.length > 0 ? (
                                  <span className="rounded-md border border-[var(--sf-border-subtle)] bg-sf-recessed px-1.5 py-0.5 text-[10px] text-sf-muted">
                                    自动回车
                                  </span>
                                ) : null}
                                {isWeak ? (
                                  <StatusPill tone="crimson" indicator="none" size="sm">
                                    弱密码
                                  </StatusPill>
                                ) : null}
                                {isReused ? (
                                  <StatusPill tone="amber" indicator="none" size="sm">
                                    重复密码
                                  </StatusPill>
                                ) : null}
                              </div>
                              <h4 className="truncate text-[13px] font-semibold text-sf-text">
                                {entry.title}
                              </h4>
                            </div>

                            <div className="flex shrink-0 items-center gap-1">
                              <button
                                type="button"
                                disabled={busy}
                                aria-pressed={entry.favorite}
                                aria-label={
                                  entry.favorite
                                    ? `取消收藏 ${entry.title}`
                                    : `收藏 ${entry.title}`
                                }
                                onClick={() => void handleToggleFavorite(entry)}
                                className={`inline-flex h-7 w-7 items-center justify-center rounded-lg transition-colors hover:bg-sf-accent-soft ${
                                  entry.favorite ? 'text-sf-amber' : 'text-sf-muted hover:text-sf-text'
                                }`}
                              >
                                <StarIcon filled={entry.favorite} />
                              </button>
                              <SpacefoldButton
                                variant="ghost"
                                size="xs"
                                icon="stylusEdit"
                                aria-label={`编辑 ${entry.title}`}
                                disabled={busy}
                                onClick={() => setEntryModalTarget({ open: true, entry })}
                              />
                              <SpacefoldButton
                                variant="ghost"
                                size="xs"
                                icon="trash"
                                aria-label={`删除 ${entry.title}`}
                                disabled={busy}
                                onClick={() => setDeleteTarget(entry)}
                              />
                            </div>
                          </div>

                          {/* Bound Devices, URLs, Android App Packages & Tags */}
                          {matchedPeers.length > 0 ||
                          unmatchedHosts.length > 0 ||
                          entry.urls.length > 0 ||
                          entry.appPackages.length > 0 ||
                          entry.tags.length > 0 ? (
                            <div className="flex flex-wrap gap-1.5">
                              {matchedPeers.map((peer) => (
                                <span
                                  key={peer.id}
                                  className="inline-flex items-center gap-1 rounded-md border border-[var(--sf-border)] bg-sf-recessed px-2 py-0.5 text-[10px] text-sf-text"
                                >
                                  <span
                                    className={`h-1.5 w-1.5 rounded-full ${
                                      peer.online ? 'bg-sf-emerald' : 'bg-sf-muted/50'
                                    }`}
                                  />
                                  <span>{resolveVaultPeerLabel(peer, peerConfigs)}</span>
                                </span>
                              ))}
                              {unmatchedHosts.map((host) => (
                                <span
                                  key={host}
                                  className="inline-flex items-center rounded-md border border-[var(--sf-border-subtle)] bg-sf-recessed px-2 py-0.5 font-mono text-[10px] text-sf-muted"
                                >
                                  {host}
                                </span>
                              ))}
                              {entry.urls.map((url) => (
                                <span
                                  key={`url-${url}`}
                                  className="inline-flex max-w-[200px] items-center truncate rounded-md border border-[var(--sf-border-subtle)] bg-sf-recessed px-2 py-0.5 font-mono text-[10px] text-sf-text/85"
                                  title={url}
                                >
                                  {url}
                                </span>
                              ))}
                              {entry.appPackages.map((pkg) => (
                                <span
                                  key={`pkg-${pkg}`}
                                  className="inline-flex max-w-[200px] items-center truncate rounded-md border border-[var(--sf-border-subtle)] bg-sf-recessed px-2 py-0.5 font-mono text-[10px] text-sf-muted"
                                  title={`Android 包名：${pkg}`}
                                >
                                  {pkg}
                                </span>
                              ))}
                              {entry.tags.map((tag) => (
                                <span
                                  key={`tag-${tag}`}
                                  className="inline-flex items-center rounded-md border border-[var(--sf-border-subtle)] bg-sf-surface px-1.5 py-0.5 text-[10px] text-sf-muted"
                                >
                                  #{tag}
                                </span>
                              ))}
                            </div>
                          ) : null}

                          {/* Username, Password & Live TOTP Fields */}
                          <div className="space-y-1.5 rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed p-2.5">
                            {entry.username ? (
                              <div className="flex items-center justify-between gap-2">
                                <div className="min-w-0 flex items-center gap-2 text-xs">
                                  <span className="shrink-0 text-[11px] text-sf-muted">账号</span>
                                  <span className="truncate font-mono text-sf-text">
                                    {entry.username}
                                  </span>
                                </div>
                                <SpacefoldButton
                                  variant="ghost"
                                  size="xs"
                                  icon="holoCopy"
                                  aria-label={`复制 ${entry.title} 用户名`}
                                  onClick={() => void handleCopyUsername(entry.username)}
                                />
                              </div>
                            ) : null}

                            {entry.password.length > 0 ? (
                              <div className="flex items-center justify-between gap-2">
                                <div className="min-w-0 flex items-center gap-2 text-xs">
                                  <span className="shrink-0 text-[11px] text-sf-muted">密码</span>
                                  <span
                                    data-testid={`vault-password-value-${entry.id}`}
                                    className="truncate font-mono text-sf-text"
                                  >
                                    {isRevealed ? entry.password : '••••••••••••'}
                                  </span>
                                </div>
                                <div className="flex shrink-0 items-center gap-1">
                                  <button
                                    type="button"
                                    aria-label={
                                      isRevealed
                                        ? `隐藏 ${entry.title} 密码`
                                        : `显示 ${entry.title} 密码`
                                    }
                                    onClick={() => toggleRevealPassword(entry.id)}
                                    className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-sf-muted transition-colors hover:bg-sf-accent-soft hover:text-sf-text"
                                  >
                                    <EyeIcon visible={isRevealed} />
                                  </button>
                                  <SpacefoldButton
                                    variant="secondary"
                                    size="xs"
                                    icon="holoCopy"
                                    aria-label={`复制 ${entry.title} 密码`}
                                    onClick={() => void handleCopyPassword(entry)}
                                  >
                                    复制
                                  </SpacefoldButton>
                                </div>
                              </div>
                            ) : null}

                            {totpSnap ? (
                              <div
                                className={`flex items-center justify-between gap-2 ${
                                  entry.password.length > 0 || entry.username
                                    ? 'border-t border-[var(--sf-border-subtle)] pt-1.5'
                                    : ''
                                }`}
                              >
                                <div className="min-w-0 flex items-center gap-2 text-xs">
                                  <span className="shrink-0 text-[11px] text-sf-muted">2FA</span>
                                  <span
                                    data-testid={`vault-totp-code-${entry.id}`}
                                    className="font-mono text-[13px] font-semibold tracking-wider text-sf-text sf-tabular"
                                  >
                                    {formatTotpCode(totpSnap.code)}
                                  </span>
                                  <StatusPill
                                    tone={totpSnap.remainingSeconds <= 5 ? 'amber' : 'neutral'}
                                    indicator="none"
                                    size="sm"
                                  >
                                    {totpSnap.remainingSeconds}s
                                  </StatusPill>
                                </div>
                                <SpacefoldButton
                                  variant="secondary"
                                  size="xs"
                                  icon="holoCopy"
                                  aria-label={`复制 ${entry.title} 2FA 验证码`}
                                  onClick={() => void handleCopyTotp(entry, totpSnap.code)}
                                >
                                  复制 2FA
                                </SpacefoldButton>
                              </div>
                            ) : null}
                          </div>

                          {/* Custom Fields */}
                          {entry.customFields.length > 0 ? (
                            <div className="space-y-1 rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed px-2.5 py-2">
                              {entry.customFields.map((field, idx) => {
                                const fieldKey = `${entry.id}:${idx}`;
                                const fieldRevealed =
                                  !field.hidden || revealedCustomFieldKeys.has(fieldKey);
                                return (
                                  <div
                                    key={fieldKey}
                                    className="flex items-center justify-between gap-2 text-[11px]"
                                  >
                                    <div className="min-w-0 flex items-center gap-2">
                                      <span className="shrink-0 text-sf-muted">{field.label}</span>
                                      <span
                                        data-testid={`vault-custom-field-${entry.id}-${idx}`}
                                        className="truncate font-mono text-sf-text"
                                      >
                                        {fieldRevealed ? field.value : '••••••••'}
                                      </span>
                                    </div>
                                    <div className="flex shrink-0 items-center gap-0.5">
                                      {field.hidden ? (
                                        <button
                                          type="button"
                                          aria-label={
                                            fieldRevealed
                                              ? `隐藏 ${field.label}`
                                              : `显示 ${field.label}`
                                          }
                                          onClick={() => toggleRevealCustomField(fieldKey)}
                                          className="inline-flex h-6 w-6 items-center justify-center rounded-md text-sf-muted hover:bg-sf-accent-soft hover:text-sf-text"
                                        >
                                          <EyeIcon visible={fieldRevealed} />
                                        </button>
                                      ) : null}
                                      <SpacefoldButton
                                        variant="ghost"
                                        size="xs"
                                        icon="holoCopy"
                                        aria-label={`复制 ${field.label}`}
                                        onClick={() =>
                                          void handleCopyCustomField(
                                            field.label,
                                            field.value,
                                            field.hidden,
                                          )
                                        }
                                      />
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          ) : null}

                          {entry.notes ? (
                            <p className="line-clamp-2 text-[11px] leading-relaxed text-sf-muted">
                              {entry.notes}
                            </p>
                          ) : null}
                        </div>

                        <div className="flex items-center justify-between border-t border-[var(--sf-border-subtle)] pt-2 text-[10px] text-sf-muted sf-tabular">
                          <span>更新于 {formatVaultUpdatedTime(entry.updatedAt)}</span>
                          <span className="font-mono">AES-256-GCM</span>
                        </div>
                      </article>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
        )
      ) : null}

      {/* Modals */}
      {quickTotpModalOpen ? (
        <VaultQuickTotpModal
          existingEntries={entries}
          busy={busy}
          onSubmit={handleUpsertEntry}
          onClose={() => setQuickTotpModalOpen(false)}
        />
      ) : null}

      {entryModalTarget.open ? (
        <VaultEntryModal
          entry={entryModalTarget.entry}
          peers={peers}
          peerConfigs={peerConfigs}
          busy={busy}
          onSubmit={handleUpsertEntry}
          onClose={() => setEntryModalTarget({ open: false })}
        />
      ) : null}

      {deleteTarget ? (
        <VaultDeleteEntryModal
          entry={deleteTarget}
          busy={busy}
          onConfirm={handleConfirmDelete}
          onClose={() => setDeleteTarget(null)}
        />
      ) : null}

      {changePasswordOpen ? (
        <VaultChangePasswordModal
          busy={busy}
          hasRecoveryKey={currentStatus.hasRecoveryKey}
          vaultId={currentStatus.vaultId}
          keyEpoch={currentStatus.keyEpoch}
          onSubmit={handleChangeMasterPassword}
          onCopySecret={handleCopySensitiveString}
          onSaveToMacPasswords={handleSaveMasterPasswordToMacPasswords}
          onClose={() => setChangePasswordOpen(false)}
        />
      ) : null}

      {backupSettingsOpen ? (
        <VaultBackupSettingsModal
          status={currentStatus}
          busy={busy}
          onPickBackupDir={handlePickBackupDir}
          onUpdateBackupConfig={handleUpdateBackupConfig}
          onRunBackupNow={handleRunBackupNow}
          onExportEncrypted={handleExportEncrypted}
          onImportEncrypted={() => handleImportEncrypted(false)}
          onToggleTouchId={handleToggleTouchId}
          onOpenChangePassword={() => setChangePasswordOpen(true)}
          onOpenRecoveryModal={() => setRecoveryModalOpen(true)}
          onClose={() => setBackupSettingsOpen(false)}
        />
      ) : null}

      {handoffModalOpen ? (
        <VaultMobileHandoffModal
          consumedSessionId={consumedHandoffSessionId}
          onCreateHandoff={handleCreateUnlockHandoff}
          onCancelHandoff={handleCancelUnlockHandoff}
          onClose={() => {
            setHandoffModalOpen(false);
            setConsumedHandoffSessionId(null);
          }}
        />
      ) : null}

      {recoveryModalOpen ? (
        <VaultRecoveryModal
          status={currentStatus}
          busy={busy}
          onGenerateRecoveryKey={handleGenerateRecoveryKey}
          onRevokeRecoveryKey={handleRevokeRecoveryKey}
          onBeginRecoveryTotpSetup={handleBeginRecoveryTotpSetup}
          onConfirmRecoveryTotpSetup={handleConfirmRecoveryTotpSetup}
          onDisableRecoveryTotp={handleDisableRecoveryTotp}
          onCopySecret={handleCopySensitiveString}
          onOpenOtpAuthInMacPasswords={handleOpenOtpAuthInMacPasswords}
          onClose={() => setRecoveryModalOpen(false)}
        />
      ) : null}

      {forgotPasswordOpen ? (
        <VaultForgotPasswordModal
          status={currentStatus}
          busy={busy}
          onResetWithRecoveryKey={handleResetWithRecoveryKey}
          onResetWithTouchId={handleResetWithTouchId}
          onCopySecret={handleCopySensitiveString}
          onSaveToMacPasswords={handleSaveMasterPasswordToMacPasswords}
          onClose={() => setForgotPasswordOpen(false)}
        />
      ) : null}

      {gitSyncModalOpen ? (
        <VaultGitSyncModal
          gitSync={gitSync}
          vaultInitialized={currentStatus.initialized}
          busy={busy}
          onUpdateConfig={handleUpdateGitSyncConfig}
          onTestRemote={handleTestGitSyncRemote}
          onRunSyncNow={handleRunGitSyncNow}
          onClose={() => setGitSyncModalOpen(false)}
        />
      ) : null}

      {importConflict ? (
        <VaultImportConflictModal
          remoteVaultId={importConflict.remoteVaultId}
          remoteKeyEpoch={importConflict.remoteKeyEpoch}
          busy={busy}
          onConfirmReplace={() => handleImportEncrypted(true)}
          onClose={() => setImportConflict(null)}
        />
      ) : null}
    </div>
  );
});
