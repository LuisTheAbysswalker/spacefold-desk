import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactElement,
} from 'react';
import {
  formatTotpCode,
  generateTotpCode,
  type SpacefoldDeskApi,
  type VaultEntryPayload,
  type VaultStatusSnapshot,
} from '../../../shared/types';
import {
  CosmicIcon,
  EmptyErrorState,
  ShortcutKeys,
  SpacefoldButton,
  StatusPill,
} from '../../components/ui';
import { getBridgeState } from '../../lib/bridge';
import { applyAppearanceToDocument } from '../../lib/theme';
import { VaultStarIcon } from './vault-primitives';
import {
  VAULT_CATEGORY_LABEL_MAP,
  safeGenerateTotpCode,
  sortVaultEntriesFavoritesFirst,
} from './vault-ui-utils';

export interface VaultQuickAccessViewProps {
  readonly api: SpacefoldDeskApi;
}

function filterQuickEntries(
  entries: readonly VaultEntryPayload[],
  rawQuery: string,
): VaultEntryPayload[] {
  const q = rawQuery.trim().toLowerCase();
  const matched =
    q.length === 0
      ? entries
      : entries.filter((entry) => {
          const haystack = [
            entry.title,
            entry.username,
            entry.notes,
            VAULT_CATEGORY_LABEL_MAP[entry.category],
            ...entry.urls,
            ...entry.appPackages,
            ...entry.tags,
            ...entry.peerHosts,
          ]
            .join(' ')
            .toLowerCase();
          return haystack.includes(q);
        });
  return sortVaultEntriesFavoritesFirst(matched);
}

export function VaultQuickAccessView({ api }: VaultQuickAccessViewProps): ReactElement {
  const [status, setStatus] = useState<VaultStatusSnapshot | null>(null);
  const [entries, setEntries] = useState<VaultEntryPayload[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [busy, setBusy] = useState<boolean>(false);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [unlockPassword, setUnlockPassword] = useState<string>('');
  const [query, setQuery] = useState<string>('');
  const [selectedIndex, setSelectedIndex] = useState<number>(0);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  const mountedRef = useRef<boolean>(true);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const passwordInputRef = useRef<HTMLInputElement | null>(null);
  const itemRefs = useRef<Array<HTMLDivElement | null>>([]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadEntries = useCallback(async (): Promise<void> => {
    try {
      const res = await api.vault.listEntries();
      if (!mountedRef.current) return;
      if (res.status) {
        setStatus(res.status);
      }
      if (res.ok) {
        setEntries(res.entries);
        setErrorText(null);
      } else {
        if (res.locked) {
          setEntries([]);
        } else {
          setErrorText(res.message);
        }
      }
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setErrorText(err instanceof Error ? err.message : '加载凭据列表失败');
    }
  }, [api]);

  const hydrate = useCallback(async (): Promise<void> => {
    setLoading(true);
    void api
      .getPreferences?.()
      .then((prefs) => {
        if (prefs) {
          applyAppearanceToDocument(prefs);
        }
      })
      .catch(() => undefined);
    try {
      const nextStatus = await api.vault.getStatus();
      if (!mountedRef.current) return;
      setStatus(nextStatus);
      setErrorText(null);
      if (nextStatus.unlocked) {
        await loadEntries();
      } else {
        setEntries([]);
      }
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setErrorText(err instanceof Error ? err.message : '无法读取密码库状态');
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  }, [api, loadEntries]);

  useEffect(() => {
    void hydrate();
  }, [hydrate]);

  // Refresh state and refocus input every time the floating window becomes visible/focused
  useEffect(() => {
    const handleWindowFocus = (): void => {
      setErrorText(null);
      setSelectedIndex(0);
      void hydrate();
      window.setTimeout(() => {
        if (searchInputRef.current) {
          searchInputRef.current.focus();
          searchInputRef.current.select();
        } else if (passwordInputRef.current) {
          passwordInputRef.current.focus();
        }
      }, 0);
    };
    window.addEventListener('focus', handleWindowFocus);
    return () => {
      window.removeEventListener('focus', handleWindowFocus);
    };
  }, [hydrate]);

  useEffect(() => {
    const unsubscribe = api.vault.onEvent((event) => {
      if (
        !mountedRef.current ||
        event.type === 'vault_open_main' ||
        event.type === 'vault_git_sync_changed' ||
        event.type === 'vault_handoff_consumed'
      ) {
        return;
      }
      setStatus(event.status);
      if (!event.status.unlocked) {
        setEntries([]);
        setQuery('');
        return;
      }
      if (event.type === 'vault_updated' || event.type === 'vault_status_changed') {
        void loadEntries();
      }
    });
    return unsubscribe;
  }, [api, loadEntries]);

  // Autofocus search input when transitioning into unlocked state
  useEffect(() => {
    if (status?.unlocked) {
      searchInputRef.current?.focus();
    } else if (status?.initialized && !status.unlocked) {
      passwordInputRef.current?.focus();
    }
  }, [status?.initialized, status?.unlocked]);

  // 1-second TOTP countdown ticker while unlocked
  useEffect(() => {
    if (!status?.unlocked) {
      return undefined;
    }
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => {
      window.clearInterval(timer);
    };
  }, [status?.unlocked]);

  const filteredEntries = useMemo(() => filterQuickEntries(entries, query), [entries, query]);

  useEffect(() => {
    setSelectedIndex((prev) => {
      if (filteredEntries.length === 0) return 0;
      return Math.min(prev, filteredEntries.length - 1);
    });
  }, [filteredEntries.length]);

  useEffect(() => {
    const activeNode = itemRefs.current[selectedIndex];
    if (activeNode && typeof activeNode.scrollIntoView === 'function') {
      activeNode.scrollIntoView({ block: 'nearest' });
    }
  }, [selectedIndex]);

  const handleHide = useCallback((): void => {
    void api.vault.hideQuickAccess().catch(() => undefined);
  }, [api]);

  const handleOpenMain = useCallback((): void => {
    void api.vault.openMainFromQuickAccess().catch(() => undefined);
  }, [api]);

  const handleCopyPasswordAndHide = useCallback(
    async (entry: VaultEntryPayload): Promise<void> => {
      if (entry.password.length === 0 && entry.totp !== null) {
        setErrorText(null);
        try {
          const snapshot = generateTotpCode(entry.totp, Date.now());
          const res = await api.vault.copySecret({ text: snapshot.code });
          if (!mountedRef.current) return;
          if (res.ok) {
            await api.vault.hideQuickAccess();
          } else {
            setErrorText(res.message);
          }
        } catch (err: unknown) {
          if (mountedRef.current) {
            setErrorText(err instanceof Error ? err.message : '复制 2FA 验证码失败');
          }
        }
        return;
      }
      setErrorText(null);
      try {
        const res = await api.vault.copySecret({ text: entry.password });
        if (!mountedRef.current) return;
        if (res.ok) {
          await api.vault.hideQuickAccess();
        } else {
          setErrorText(res.message);
        }
      } catch (err: unknown) {
        if (mountedRef.current) {
          setErrorText(err instanceof Error ? err.message : '复制密码失败');
        }
      }
    },
    [api],
  );

  const handleCopyTotpAndHide = useCallback(
    async (entry: VaultEntryPayload): Promise<void> => {
      if (!entry.totp) {
        setErrorText('该条目未配置 2FA 动态验证码');
        return;
      }
      setErrorText(null);
      try {
        const snapshot = generateTotpCode(entry.totp, Date.now());
        const res = await api.vault.copySecret({ text: snapshot.code });
        if (!mountedRef.current) return;
        if (res.ok) {
          await api.vault.hideQuickAccess();
        } else {
          setErrorText(res.message);
        }
      } catch (err: unknown) {
        if (mountedRef.current) {
          setErrorText(err instanceof Error ? err.message : '复制 2FA 验证码失败');
        }
      }
    },
    [api],
  );

  const handleCopyUsernameAndHide = useCallback(
    async (entry: VaultEntryPayload): Promise<void> => {
      if (!entry.username) {
        setErrorText('该条目未设置用户名');
        return;
      }
      setErrorText(null);
      try {
        const res = await api.copyToClipboard(entry.username);
        if (!mountedRef.current) return;
        if (res.ok) {
          await api.vault.hideQuickAccess();
        } else {
          setErrorText(res.message);
        }
      } catch (err: unknown) {
        if (mountedRef.current) {
          setErrorText(err instanceof Error ? err.message : '复制用户名失败');
        }
      }
    },
    [api],
  );

  const handleUnlockPasswordSubmit = useCallback(
    async (event: FormEvent): Promise<void> => {
      event.preventDefault();
      if (busy) return;
      if (unlockPassword.length === 0) {
        setErrorText('请输入主密码');
        return;
      }
      setBusy(true);
      setErrorText(null);
      try {
        const res = await api.vault.unlockWithPassword(unlockPassword);
        if (!mountedRef.current) return;
        if (res.status) {
          setStatus(res.status);
        }
        if (res.ok) {
          setUnlockPassword('');
          await loadEntries();
        } else {
          setErrorText(res.message);
        }
      } catch (err: unknown) {
        if (mountedRef.current) {
          setErrorText(err instanceof Error ? err.message : '主密码解锁失败');
        }
      } finally {
        if (mountedRef.current) {
          setBusy(false);
        }
      }
    },
    [api, busy, loadEntries, unlockPassword],
  );

  const handleUnlockTouchId = useCallback(async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    setErrorText(null);
    try {
      const res = await api.vault.unlockWithTouchId();
      if (!mountedRef.current) return;
      if (res.status) {
        setStatus(res.status);
      }
      if (res.ok) {
        setUnlockPassword('');
        await loadEntries();
      } else {
        setErrorText(res.message);
      }
    } catch (err: unknown) {
      if (mountedRef.current) {
        setErrorText(err instanceof Error ? err.message : 'Touch ID 解锁失败');
      }
    } finally {
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  }, [api, busy, loadEntries]);

  const handleLock = useCallback(async (): Promise<void> => {
    if (busy) return;
    setBusy(true);
    try {
      const next = await api.vault.lock();
      if (!mountedRef.current) return;
      setStatus(next);
      setEntries([]);
      setQuery('');
    } finally {
      if (mountedRef.current) {
        setBusy(false);
      }
    }
  }, [api, busy]);

  // Global keyboard handler inside Quick Access floating bar
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.isComposing || event.keyCode === 229) {
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        handleHide();
        return;
      }
      if (!status?.unlocked) {
        return;
      }
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        if (filteredEntries.length > 0) {
          setSelectedIndex((prev) => (prev + 1) % filteredEntries.length);
        }
        return;
      }
      if (event.key === 'ArrowUp') {
        event.preventDefault();
        if (filteredEntries.length > 0) {
          setSelectedIndex((prev) => (prev - 1 + filteredEntries.length) % filteredEntries.length);
        }
        return;
      }
      const selected = filteredEntries[selectedIndex];
      if (!selected) {
        return;
      }
      if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        void handleCopyTotpAndHide(selected);
        return;
      }
      if (event.key === 'Enter' && !event.shiftKey && !event.altKey) {
        event.preventDefault();
        void handleCopyPasswordAndHide(selected);
        return;
      }
      if (event.key.toLowerCase() === 'u' && (event.metaKey || event.ctrlKey) && !event.altKey) {
        event.preventDefault();
        void handleCopyUsernameAndHide(selected);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [
    filteredEntries,
    handleCopyPasswordAndHide,
    handleCopyTotpAndHide,
    handleCopyUsernameAndHide,
    handleHide,
    selectedIndex,
    status?.unlocked,
  ]);

  return (
    <div
      data-testid="vault-quick-access-root"
      className="flex h-screen w-screen flex-col overflow-hidden bg-sf-bg text-sf-text select-none"
    >
      {/* Top Drag / Search Header */}
      <header className="sf-drag flex shrink-0 items-center gap-2.5 border-b border-[var(--sf-border-subtle)] bg-[var(--sf-topbar)] px-4 py-3">
        <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[var(--sf-border)] bg-sf-elevated text-sf-text">
          <CosmicIcon glyph="keyVault" size={14} />
        </div>

        {status?.unlocked ? (
          <div className="sf-no-drag relative flex flex-1 items-center">
            <CosmicIcon
              glyph="search"
              size={14}
              className="pointer-events-none absolute left-2.5 text-sf-muted"
            />
            <input
              ref={searchInputRef}
              type="text"
              autoFocus
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setSelectedIndex(0);
              }}
              placeholder="搜索密码、账号、域名、标签或主机…"
              aria-label="快速搜索密码库凭据"
              className="sf-input w-full rounded-xl py-1.5 pl-8 pr-3 text-xs"
            />
          </div>
        ) : (
          <div className="min-w-0 flex-1">
            <p className="truncate text-xs font-semibold tracking-tight text-sf-text">
              Spacefold 密码库快速访问
            </p>
            <p className="truncate text-[10px] text-sf-muted">
              零明文本地加密 · 复制后 30 秒自动清空剪贴板
            </p>
          </div>
        )}

        <div className="sf-no-drag flex shrink-0 items-center gap-1.5">
          {status?.unlocked ? (
            <>
              <span className="font-mono text-[10px] sf-tabular text-sf-muted">
                {filteredEntries.length}/{entries.length}
              </span>
              <SpacefoldButton
                variant="ghost"
                size="xs"
                icon="daemonShield"
                aria-label="锁定密码库"
                title="立即锁定"
                disabled={busy}
                onClick={() => void handleLock()}
              />
            </>
          ) : null}
          <SpacefoldButton
            variant="ghost"
            size="xs"
            icon="closeX"
            aria-label="隐藏快速访问"
            title="隐藏 (Esc)"
            onClick={handleHide}
          />
        </div>
      </header>

      {errorText ? (
        <div
          role="alert"
          className="mx-3.5 mt-2.5 flex shrink-0 items-center gap-2 rounded-xl border border-sf-crimson/25 bg-[var(--sf-crimson-soft)] px-3 py-2 text-[11px] text-sf-crimson"
        >
          <CosmicIcon glyph="warning" size={13} className="shrink-0" />
          <span className="truncate">{errorText}</span>
        </div>
      ) : null}

      {/* Main Content Area */}
      <main className="flex flex-1 min-h-0 flex-col overflow-hidden">
        {loading && !status ? (
          <div className="flex flex-1 items-center justify-center px-6">
            <EmptyErrorState kind="loading" variant="bare" size="sm" title="正在读取密码库状态…" />
          </div>
        ) : !status || !status.initialized ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
            <p className="text-xs font-semibold text-sf-text">密码库尚未初始化</p>
            <p className="text-[11px] text-sf-muted">
              请先在主窗口创建端到端加密密码库或导入 `.sfvault` 备份。
            </p>
            <SpacefoldButton variant="primary" size="sm" onClick={handleOpenMain}>
              打开主窗口初始化
            </SpacefoldButton>
          </div>
        ) : !status.unlocked ? (
          <div className="flex flex-1 flex-col justify-center gap-3.5 px-6 py-4">
            {status.touchIdAvailable && status.biometricSealed ? (
              <SpacefoldButton
                variant="primary"
                size="md"
                icon="quantumKey"
                loading={busy}
                className="w-full"
                onClick={() => void handleUnlockTouchId()}
              >
                使用 Touch ID 一键解锁
              </SpacefoldButton>
            ) : null}

            <form
              onSubmit={(e) => void handleUnlockPasswordSubmit(e)}
              className="flex items-center gap-2"
            >
              <input
                ref={passwordInputRef}
                type="password"
                autoFocus={!status.biometricSealed}
                value={unlockPassword}
                onChange={(e) => {
                  setUnlockPassword(e.target.value);
                  setErrorText(null);
                }}
                placeholder="输入密码库主密码后按回车解锁"
                aria-label="快速访问主密码"
                disabled={busy}
                autoComplete="current-password"
                className="sf-input min-w-0 flex-1 rounded-xl px-3 py-2 text-xs"
              />
              <SpacefoldButton
                variant={status.touchIdAvailable && status.biometricSealed ? 'secondary' : 'primary'}
                size="md"
                loading={busy}
                type="submit"
              >
                解锁
              </SpacefoldButton>
            </form>

            <p className="text-center text-[11px] text-sf-muted">
              当前共 {status.entryCount} 条加密凭据 · 解锁后支持键盘速查复制密码与 2FA 验证码
            </p>
          </div>
        ) : filteredEntries.length === 0 ? (
          <div className="flex flex-1 items-center justify-center px-6 text-center">
            <div className="space-y-1.5">
              <p className="text-xs font-medium text-sf-text">
                {entries.length === 0 ? '密码库尚无凭据条目' : '没有匹配的凭据'}
              </p>
              <p className="text-[11px] text-sf-muted">
                {entries.length === 0
                  ? '请点击右下角打开主窗口新增凭据。'
                  : '尝试输入其他标题、账号、域名或标签关键词。'}
              </p>
            </div>
          </div>
        ) : (
          <div
            role="listbox"
            aria-label="密码库快速检索结果"
            className="flex-1 overflow-y-auto px-2.5 py-2 space-y-1"
          >
            {filteredEntries.map((entry, idx) => {
              const selected = idx === selectedIndex;
              const totpSnap = safeGenerateTotpCode(entry.totp, nowMs);
              const primaryHint =
                entry.urls[0] ?? entry.peerHosts[0] ?? entry.appPackages[0] ?? entry.tags[0] ?? '';

              return (
                <div
                  key={entry.id}
                  ref={(node) => {
                    itemRefs.current[idx] = node;
                  }}
                  role="option"
                  aria-selected={selected}
                  data-testid={`quick-vault-row-${entry.id}`}
                  onMouseEnter={() => setSelectedIndex(idx)}
                  onClick={() => void handleCopyPasswordAndHide(entry)}
                  className={`flex cursor-pointer items-center justify-between gap-2.5 rounded-xl border px-3 py-2 transition-colors ${
                    selected
                      ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text'
                      : 'border-transparent bg-transparent text-sf-text/85 hover:bg-sf-recessed'
                  }`}
                >
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <div className="flex items-center gap-1.5">
                      {entry.favorite ? (
                        <span className="text-sf-amber" title="已收藏">
                          <VaultStarIcon filled size={12} strokeWidth={1.7} />
                        </span>
                      ) : null}
                      <span className="truncate text-xs font-semibold text-sf-text">
                        {entry.title}
                      </span>
                      <span className="shrink-0 rounded border border-[var(--sf-border-subtle)] bg-sf-recessed px-1.5 py-0.5 text-[9.5px] text-sf-muted">
                        {VAULT_CATEGORY_LABEL_MAP[entry.category]}
                      </span>
                    </div>
                    <div className="flex items-center gap-2 text-[11px] text-sf-muted">
                      {entry.username ? (
                        <span className="truncate font-mono">{entry.username}</span>
                      ) : null}
                      {primaryHint ? (
                        <span className="truncate font-mono text-[10px] opacity-75">
                          {primaryHint}
                        </span>
                      ) : null}
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {totpSnap ? (
                      <button
                        type="button"
                        data-testid={`quick-vault-totp-${entry.id}`}
                        aria-label={`复制 ${entry.title} 2FA 验证码`}
                        onClick={(event) => {
                          event.stopPropagation();
                          void handleCopyTotpAndHide(entry);
                        }}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--sf-border)] bg-sf-elevated px-2 py-1 font-mono text-[11px] text-sf-text transition-colors hover:border-[var(--sf-border-strong)] sf-tabular"
                      >
                        <span className="font-semibold tracking-wider">
                          {formatTotpCode(totpSnap.code)}
                        </span>
                        <span
                          className={`text-[10px] ${
                            totpSnap.remainingSeconds <= 5 ? 'text-sf-amber' : 'text-sf-muted'
                          }`}
                        >
                          {totpSnap.remainingSeconds}s
                        </span>
                      </button>
                    ) : null}

                    {selected ? (
                      <StatusPill tone="neutral" indicator="none" size="sm">
                        {entry.password.length === 0 && entry.totp !== null ? '↵ 2FA' : '↵ 密码'}
                      </StatusPill>
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </main>

      {/* Bottom Keyboard Shortcuts Bar */}
      <footer className="flex shrink-0 items-center justify-between gap-2 border-t border-[var(--sf-border-subtle)] bg-[var(--sf-topbar)] px-3.5 py-2 text-[10.5px] text-sf-muted">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className="inline-flex items-center gap-1">
            <span className="font-mono">↑↓</span>
            <span>选择</span>
          </span>
          <span className="inline-flex items-center gap-1">
            <ShortcutKeys shortcut="↵" formatted className="text-sf-text/80" />
            <span>复制密码</span>
          </span>
          <span className="inline-flex items-center gap-1">
            <ShortcutKeys shortcut="⌘↵" formatted className="text-sf-text/80" />
            <span>2FA</span>
          </span>
          <span className="inline-flex items-center gap-1">
            <ShortcutKeys shortcut="⌘U" formatted className="text-sf-text/80" />
            <span>账号</span>
          </span>
          <span className="inline-flex items-center gap-1">
            <span className="font-medium text-sf-text/80">Esc</span>
            <span>隐藏</span>
          </span>
        </div>
        <SpacefoldButton variant="ghost" size="xs" onClick={handleOpenMain}>
          打开主窗口
        </SpacefoldButton>
      </footer>
    </div>
  );
}

export function VaultQuickAccessApp(): ReactElement {
  const bridge = getBridgeState();
  if (bridge.status !== 'available') {
    return (
      <div className="flex h-screen w-screen items-center justify-center bg-sf-bg px-6 text-sf-text">
        <EmptyErrorState
          kind="error"
          variant="bare"
          size="sm"
          glyph="daemonShield"
          title="桌面桥接未就绪"
          description={bridge.reason}
        />
      </div>
    );
  }
  return <VaultQuickAccessView api={bridge.api} />;
}
