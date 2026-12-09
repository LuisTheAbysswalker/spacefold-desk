import {
  memo,
  useCallback,
  useEffect,
  useRef,
  useState,
  type DragEvent,
  type FormEvent,
  type KeyboardEvent,
  type ReactElement,
} from 'react';
import {
  DEFAULT_SEND_CLIPBOARD_SHORTCUT,
  type AgyPendingPermission,
  type AgyPermissionDecision,
  type AgyPushEvent,
  type AgySessionSummary,
  type AgyStatus,
  type MobileBridgePushEvent,
  type MobileCompanionStatus,
  type MobileDropItem,
  type MobileDropKind,
  type SpacefoldDeskApi,
} from '../../../shared/types';
import {
  CosmicIcon,
  EmptyErrorState,
  SpacefoldButton,
  SpacefoldOrb,
  StatusPill,
  type CosmicGlyph,
  type StatusTone,
} from '../../components/ui';
import type { PushToastFn } from '../../hooks/useToastStack';
import { getErrorMessage } from '../../lib/bridge';
import { assertNever, type AsyncState } from '../../lib/exhaustive';
import { formatShortcutLabel } from '../../lib/shortcuts';
import { useDismissableLayer, type DismissReason } from '../../lib/useDismissableLayer';

export interface MobileBridgePopoverProps {
  readonly api: SpacefoldDeskApi;
  readonly companionStatus: MobileCompanionStatus | null;
  readonly sendClipboardShortcut?: string;
  readonly onRefreshCompanionStatus: () => Promise<void>;
  readonly onOpenCompanionSettings: () => void;
  readonly onNotify: PushToastFn;
}

type DropsListState = AsyncState<readonly MobileDropItem[]> | { readonly status: 'idle' };

const MAX_DROPS_VISIBLE = 50;
const MAX_FILES_PER_DROP = 20;
const URL_PATTERN = /^https?:\/\/[^\s]+$/i;

function isHttpUrlText(text: string): boolean {
  return URL_PATTERN.test(text.trim());
}

function truncateLabel(value: string, maxLen: number): string {
  const compact = value.replace(/\s+/g, ' ').trim();
  if (compact.length <= maxLen) {
    return compact;
  }
  return `${compact.slice(0, Math.max(1, maxLen - 1))}…`;
}

function formatByteSize(bytes: number | undefined): string {
  if (bytes === undefined || !Number.isFinite(bytes) || bytes < 0) {
    return '';
  }
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatDropTime(timestampMs: number): string {
  if (!Number.isFinite(timestampMs)) {
    return '';
  }
  try {
    const date = new Date(timestampMs);
    const now = new Date();
    const isSameDay =
      date.getFullYear() === now.getFullYear() &&
      date.getMonth() === now.getMonth() &&
      date.getDate() === now.getDate();
    if (isSameDay) {
      return date.toLocaleTimeString('zh-CN', {
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      });
    }
    return date.toLocaleString('zh-CN', {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  } catch {
    return '';
  }
}

function glyphForDropKind(kind: MobileDropKind): CosmicGlyph {
  switch (kind) {
    case 'url':
      return 'externalLink';
    case 'image':
    case 'file':
      return 'stellarVault';
    case 'text':
      return 'clipboard';
    default:
      return assertNever(kind, 'Unhandled MobileDropKind');
  }
}

function kindLabel(kind: MobileDropKind): string {
  switch (kind) {
    case 'url':
      return '链接';
    case 'image':
      return '图片';
    case 'file':
      return '文件';
    case 'text':
      return '文本';
    default:
      return assertNever(kind, 'Unhandled MobileDropKind');
  }
}

function upsertDropItems(
  existing: readonly MobileDropItem[],
  incoming: readonly MobileDropItem[],
): readonly MobileDropItem[] {
  if (incoming.length === 0) {
    return existing;
  }
  const incomingIds = new Set(incoming.map((item) => item.id));
  const merged = [...incoming, ...existing.filter((item) => !incomingIds.has(item.id))];
  merged.sort((a, b) => b.createdAt - a.createdAt);
  return merged.slice(0, MAX_DROPS_VISIBLE);
}

function resolveTriggerStatusDot(
  status: MobileCompanionStatus | null,
): { readonly className: string; readonly label: string } | null {
  if (!status || !status.enabled || status.pairedDevices.length === 0) {
    return null;
  }
  if (status.running && status.connectedClients > 0) {
    return { className: 'bg-sf-emerald', label: `手机在线（${status.connectedClients}）` };
  }
  if (status.running) {
    return { className: 'bg-sf-muted', label: `伴侣已就绪（已配对 ${status.pairedDevices.length} 台）` };
  }
  return { className: 'bg-sf-amber', label: status.error ?? '等待 Tailnet 就绪' };
}

function renderCompanionHeaderPill(status: MobileCompanionStatus | null): ReactElement {
  if (!status) {
    return (
      <StatusPill tone="neutral" indicator="orb">
        检测中
      </StatusPill>
    );
  }
  if (!status.enabled) {
    return (
      <StatusPill tone="neutral" indicator="dot">
        未开启
      </StatusPill>
    );
  }
  if (status.pairedDevices.length === 0) {
    return (
      <StatusPill tone="amber" indicator="dot">
        未配对
      </StatusPill>
    );
  }
  if (status.running && status.connectedClients > 0) {
    return (
      <StatusPill tone="emerald" indicator="pulse">
        手机在线 · {status.connectedClients}
      </StatusPill>
    );
  }
  if (status.running) {
    return (
      <StatusPill tone="neutral" indicator="dot">
        已就绪 · {status.pairedDevices.length} 台
      </StatusPill>
    );
  }
  return (
    <StatusPill tone="amber" indicator="dot">
      等待 Tailnet
    </StatusPill>
  );
}

interface DropRowProps {
  readonly item: MobileDropItem;
  readonly deleting: boolean;
  readonly revealing: boolean;
  readonly onCopy: (item: MobileDropItem) => void;
  readonly onOpenUrl: (url: string) => void;
  readonly onReveal: (dropId: string) => void;
  readonly onDelete: (dropId: string) => void;
}

const DropHistoryRow = memo(function DropHistoryRow({
  item,
  deleting,
  revealing,
  onCopy,
  onOpenUrl,
  onReveal,
  onDelete,
}: DropRowProps): ReactElement {
  const isFromMobile = item.direction === 'mobile_to_mac';
  const primaryLabel = item.fileName?.trim() || item.title.trim() || kindLabel(item.kind);
  const textContent = item.text?.trim() ?? '';
  const hasCopyableText = textContent.length > 0;
  const isUrl = item.kind === 'url' && hasCopyableText;
  const canRevealFile =
    item.kind === 'file' || item.kind === 'image' || Boolean(item.savedPath?.trim());
  const sizeLabel = formatByteSize(item.size);
  const timeLabel = formatDropTime(item.createdAt);
  const showTextSnippet =
    hasCopyableText && textContent !== primaryLabel && (item.kind === 'text' || item.kind === 'url');

  const handleCopyClick = useCallback((): void => {
    onCopy(item);
  }, [item, onCopy]);

  const handleOpenUrlClick = useCallback((): void => {
    if (textContent) {
      onOpenUrl(textContent);
    }
  }, [onOpenUrl, textContent]);

  const handleRevealClick = useCallback((): void => {
    onReveal(item.id);
  }, [item.id, onReveal]);

  const handleDeleteClick = useCallback((): void => {
    onDelete(item.id);
  }, [item.id, onDelete]);

  return (
    <li
      data-testid={`mobile-drop-row-${item.id}`}
      className="group rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed px-2.5 py-2 transition-colors duration-150 hover:border-[var(--sf-border)] hover:bg-sf-accent-soft"
    >
      <div className="flex items-start gap-2">
        <span
          className={`mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border ${
            isFromMobile
              ? 'border-sf-emerald/20 bg-[var(--sf-emerald-soft)] text-sf-emerald'
              : 'border-[var(--sf-border)] bg-sf-elevated text-sf-muted'
          }`}
        >
          <CosmicIcon glyph={glyphForDropKind(item.kind)} size={14} />
        </span>

        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span
              className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-medium leading-none ${
                isFromMobile
                  ? 'bg-[var(--sf-emerald-soft)] text-sf-emerald'
                  : 'bg-sf-elevated text-sf-muted'
              }`}
            >
              {isFromMobile ? '手机 → Mac' : 'Mac → 手机'}
            </span>
            <p
              title={primaryLabel}
              className="min-w-0 flex-1 truncate text-xs font-medium text-sf-text"
            >
              {primaryLabel}
            </p>
          </div>

          {showTextSnippet ? (
            <p
              title={textContent}
              className="mt-1 line-clamp-2 break-all text-[11px] leading-snug text-sf-muted"
            >
              {textContent}
            </p>
          ) : null}

          <div className="mt-1 flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5 text-[10.5px] text-sf-muted sf-tabular">
              <span>{kindLabel(item.kind)}</span>
              {sizeLabel ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{sizeLabel}</span>
                </>
              ) : null}
              {timeLabel ? (
                <>
                  <span aria-hidden="true">·</span>
                  <span>{timeLabel}</span>
                </>
              ) : null}
            </div>

            <div className="flex shrink-0 items-center gap-0.5">
              {hasCopyableText ? (
                <SpacefoldButton
                  variant="ghost"
                  size="xs"
                  icon="holoCopy"
                  aria-label={`复制「${primaryLabel}」`}
                  title="复制到剪贴板"
                  onClick={handleCopyClick}
                />
              ) : null}
              {isUrl ? (
                <SpacefoldButton
                  variant="ghost"
                  size="xs"
                  icon="externalLink"
                  aria-label={`打开链接「${primaryLabel}」`}
                  title="在浏览器中打开"
                  onClick={handleOpenUrlClick}
                />
              ) : null}
              {canRevealFile ? (
                <SpacefoldButton
                  variant="ghost"
                  size="xs"
                  icon="stellarVault"
                  loading={revealing}
                  disabled={deleting}
                  aria-label={`在 Finder 中显示「${primaryLabel}」`}
                  title="在 Finder 中显示"
                  onClick={handleRevealClick}
                />
              ) : null}
              <SpacefoldButton
                variant="ghost"
                size="xs"
                icon="trash"
                loading={deleting}
                disabled={revealing}
                aria-label={`删除记录「${primaryLabel}」`}
                title="删除此记录"
                onClick={handleDeleteClick}
              />
            </div>
          </div>
        </div>
      </div>
    </li>
  );
});

function upsertAgySessions(
  existing: readonly AgySessionSummary[],
  incoming: AgySessionSummary,
): readonly AgySessionSummary[] {
  const rest = existing.filter((item) => item.sessionId !== incoming.sessionId);
  return [incoming, ...rest].sort((a, b) => b.updatedAt - a.updatedAt);
}

function upsertPendingPermission(
  existing: readonly AgyPendingPermission[],
  incoming: AgyPendingPermission,
): readonly AgyPendingPermission[] {
  const rest = existing.filter((item) => item.permissionId !== incoming.permissionId);
  return [...rest, incoming].sort((a, b) => a.createdAt - b.createdAt);
}

interface AgySessionCardProps {
  readonly session: AgySessionSummary;
  readonly permissions: readonly AgyPendingPermission[];
  readonly canceling: boolean;
  readonly respondingPermissionIds: ReadonlySet<string>;
  readonly onCancelSession: (sessionId: string) => Promise<void> | void;
  readonly onRespondPermission: (
    sessionId: string,
    permissionId: string,
    decision: AgyPermissionDecision,
  ) => Promise<void> | void;
}

const AgyActiveSessionCard = memo(function AgyActiveSessionCard({
  session,
  permissions,
  canceling,
  respondingPermissionIds,
  onCancelSession,
  onRespondPermission,
}: AgySessionCardProps): ReactElement {
  const isWaitingPermission =
    session.status === 'waiting_permission' ||
    session.pendingPermissionCount > 0 ||
    permissions.length > 0;
  const displayTitle = session.title.trim() || session.workspaceName.trim() || 'AGY 会话';

  const handleCancelClick = useCallback((): void => {
    void onCancelSession(session.sessionId);
  }, [onCancelSession, session.sessionId]);

  return (
    <li
      data-testid={`mobile-agy-session-${session.sessionId}`}
      className={`rounded-xl border p-2.5 space-y-2 ${
        isWaitingPermission
          ? 'border-sf-amber/30 bg-[var(--sf-amber-soft)]'
          : 'border-[var(--sf-border)] bg-sf-recessed'
      }`}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <span className="mt-0.5 shrink-0">
            <SpacefoldOrb size={14} tone={isWaitingPermission ? 'amber' : 'emerald'} />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-1.5">
              <p title={displayTitle} className="truncate text-xs font-medium text-sf-text">
                {displayTitle}
              </p>
              <StatusPill tone={isWaitingPermission ? 'amber' : 'emerald'} indicator="none">
                {isWaitingPermission ? '待审批' : '运行中'}
              </StatusPill>
            </div>
            <p className="mt-0.5 truncate font-mono text-[10.5px] text-sf-muted">
              {session.workspaceName}
              {session.modelId ? ` · ${session.modelId}` : ''}
            </p>
          </div>
        </div>

        <SpacefoldButton
          variant="danger"
          size="xs"
          icon="closeX"
          loading={canceling}
          aria-label={`中止 AGY 会话 ${displayTitle}`}
          onClick={handleCancelClick}
        >
          中止
        </SpacefoldButton>
      </div>

      {permissions.length > 0 ? (
        <div className="space-y-1.5">
          {permissions.map((perm) => {
            const busy = respondingPermissionIds.has(perm.permissionId);
            const preview = perm.commandPreview.trim() || perm.toolName.trim();
            return (
              <div
                key={perm.permissionId}
                data-testid={`mobile-agy-perm-${perm.permissionId}`}
                className="rounded-lg border border-[var(--sf-border)] bg-sf-surface p-2 space-y-2"
              >
                <div className="min-w-0">
                  <p className="truncate text-[11px] font-medium text-sf-text">
                    {perm.title || perm.toolName}
                  </p>
                  {preview ? (
                    <p
                      title={preview}
                      className="mt-0.5 line-clamp-2 break-all font-mono text-[10.5px] leading-snug text-sf-muted"
                    >
                      {preview}
                    </p>
                  ) : null}
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  <SpacefoldButton
                    variant="primary"
                    size="xs"
                    loading={busy}
                    disabled={canceling}
                    onClick={() =>
                      void onRespondPermission(session.sessionId, perm.permissionId, 'allow_once')
                    }
                  >
                    允许本次
                  </SpacefoldButton>
                  <SpacefoldButton
                    variant="secondary"
                    size="xs"
                    disabled={busy || canceling}
                    onClick={() =>
                      void onRespondPermission(session.sessionId, perm.permissionId, 'allow_session')
                    }
                  >
                    本会话始终允许
                  </SpacefoldButton>
                  <SpacefoldButton
                    variant="danger"
                    size="xs"
                    disabled={busy || canceling}
                    onClick={() =>
                      void onRespondPermission(session.sessionId, perm.permissionId, 'deny')
                    }
                  >
                    拒绝
                  </SpacefoldButton>
                </div>
              </div>
            );
          })}
        </div>
      ) : isWaitingPermission ? (
        <p className="text-[11px] text-sf-amber">等待权限审批请求同步…</p>
      ) : null}
    </li>
  );
});

export const MobileBridgePopover = memo(function MobileBridgePopover({
  api,
  companionStatus,
  sendClipboardShortcut = DEFAULT_SEND_CLIPBOARD_SHORTCUT,
  onRefreshCompanionStatus,
  onOpenCompanionSettings,
  onNotify,
}: MobileBridgePopoverProps): ReactElement {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const openRef = useRef<boolean>(false);
  const mountedRef = useRef<boolean>(true);
  const listReqSeqRef = useRef<number>(0);
  const agyReqSeqRef = useRef<number>(0);
  const dragDepthRef = useRef<number>(0);

  // Synchronous in-flight locks hosted in always-mounted parent so closing/reopening never drops locks
  const sendingClipboardRef = useRef<boolean>(false);
  const sendingFilesRef = useRef<boolean>(false);
  const sendingTextRef = useRef<boolean>(false);
  const refreshingRef = useRef<boolean>(false);
  const deletingIdsRef = useRef<Set<string>>(new Set());
  const revealingIdsRef = useRef<Set<string>>(new Set());
  const cancelingAgyIdsRef = useRef<Set<string>>(new Set());
  const respondingPermIdsRef = useRef<Set<string>>(new Set());

  const [open, setOpen] = useState<boolean>(false);
  const [dropsState, setDropsState] = useState<DropsListState>({ status: 'idle' });
  const [unreadIds, setUnreadIds] = useState<readonly string[]>([]);
  const [draftText, setDraftText] = useState<string>('');
  const [isDragActive, setIsDragActive] = useState<boolean>(false);
  const [agyStatus, setAgyStatus] = useState<AgyStatus | null>(null);
  const [agySessions, setAgySessions] = useState<readonly AgySessionSummary[]>([]);
  const agySessionsRef = useRef<readonly AgySessionSummary[]>(agySessions);
  agySessionsRef.current = agySessions;
  const [agyPendingBySession, setAgyPendingBySession] = useState<
    Readonly<Record<string, readonly AgyPendingPermission[]>>
  >({});

  const [sendingClipboard, setSendingClipboard] = useState<boolean>(false);
  const [sendingFiles, setSendingFiles] = useState<boolean>(false);
  const [sendingText, setSendingText] = useState<boolean>(false);
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [deletingIds, setDeletingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [revealingIds, setRevealingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [cancelingAgyIds, setCancelingAgyIds] = useState<ReadonlySet<string>>(() => new Set());
  const [respondingPermIds, setRespondingPermIds] = useState<ReadonlySet<string>>(() => new Set());

  openRef.current = open;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const isCompanionConfigured =
    companionStatus !== null &&
    companionStatus.enabled &&
    companionStatus.pairedDevices.length > 0;

  const loadDrops = useCallback(
    async (options?: { readonly silent?: boolean }): Promise<void> => {
      const reqSeq = ++listReqSeqRef.current;
      const silent = options?.silent === true;
      if (!silent) {
        setDropsState((prev) => (prev.status === 'ready' ? prev : { status: 'loading' }));
      }
      refreshingRef.current = true;
      setRefreshing(true);
      try {
        const res = await api.listMobileDrops();
        if (!mountedRef.current || listReqSeqRef.current !== reqSeq) {
          return;
        }
        if (res.ok) {
          setDropsState({
            status: 'ready',
            data: [...res.items].sort((a, b) => b.createdAt - a.createdAt).slice(0, MAX_DROPS_VISIBLE),
          });
        } else {
          setDropsState({ status: 'error', message: res.message });
        }
      } catch (error: unknown) {
        if (!mountedRef.current || listReqSeqRef.current !== reqSeq) {
          return;
        }
        setDropsState({
          status: 'error',
          message: getErrorMessage(error, '加载随手传记录失败'),
        });
      } finally {
        if (mountedRef.current && listReqSeqRef.current === reqSeq) {
          refreshingRef.current = false;
          setRefreshing(false);
        }
      }
    },
    [api],
  );

  const handleCopyDrop = useCallback(
    async (item: MobileDropItem): Promise<void> => {
      const text = item.text?.trim();
      if (!text) {
        return;
      }
      try {
        const res = await api.copyToClipboard(text);
        if (res.ok) {
          onNotify('已复制到剪贴板', 'emerald');
        } else {
          onNotify(res.message, 'crimson');
        }
      } catch (error: unknown) {
        onNotify(getErrorMessage(error, '复制失败'), 'crimson');
      }
    },
    [api, onNotify],
  );

  const handleOpenDropUrl = useCallback(
    async (url: string): Promise<void> => {
      try {
        const res = await api.openExternalUrl(url);
        if (!res.ok) {
          onNotify(res.message, 'crimson');
        }
      } catch (error: unknown) {
        onNotify(getErrorMessage(error, '打开链接失败'), 'crimson');
      }
    },
    [api, onNotify],
  );

  const handleRevealDropFile = useCallback(
    async (dropId: string): Promise<void> => {
      if (revealingIdsRef.current.has(dropId)) {
        return;
      }
      revealingIdsRef.current.add(dropId);
      setRevealingIds(new Set(revealingIdsRef.current));
      try {
        const res = await api.revealMobileDropFile(dropId);
        if (!res.ok) {
          onNotify(res.message, 'crimson');
        }
      } catch (error: unknown) {
        onNotify(getErrorMessage(error, '在 Finder 中显示失败'), 'crimson');
      } finally {
        revealingIdsRef.current.delete(dropId);
        if (mountedRef.current) {
          setRevealingIds(new Set(revealingIdsRef.current));
        }
      }
    },
    [api, onNotify],
  );

  const handleDeleteDrop = useCallback(
    async (dropId: string): Promise<void> => {
      if (deletingIdsRef.current.has(dropId)) {
        return;
      }
      deletingIdsRef.current.add(dropId);
      setDeletingIds(new Set(deletingIdsRef.current));
      try {
        const res = await api.deleteMobileDrop(dropId);
        if (!mountedRef.current) {
          return;
        }
        if (res.ok) {
          setDropsState((prev) =>
            prev.status === 'ready'
              ? { status: 'ready', data: prev.data.filter((item) => item.id !== dropId) }
              : prev,
          );
          setUnreadIds((prev) => prev.filter((id) => id !== dropId));
          onNotify('已删除随手传记录', 'neutral');
        } else {
          onNotify(res.message, 'crimson');
        }
      } catch (error: unknown) {
        onNotify(getErrorMessage(error, '删除记录失败'), 'crimson');
      } finally {
        deletingIdsRef.current.delete(dropId);
        if (mountedRef.current) {
          setDeletingIds(new Set(deletingIdsRef.current));
        }
      }
    },
    [api, onNotify],
  );

  const loadAgyMonitor = useCallback(async (): Promise<void> => {
    const reqSeq = ++agyReqSeqRef.current;
    try {
      const [statusRes, sessionsRes] = await Promise.allSettled([
        api.getAgyStatus(),
        api.listAgySessions(),
      ]);
      if (!mountedRef.current || agyReqSeqRef.current !== reqSeq) {
        return;
      }
      if (statusRes.status === 'fulfilled') {
        setAgyStatus(statusRes.value);
      }
      if (sessionsRes.status === 'fulfilled') {
        const sorted = [...sessionsRes.value].sort((a, b) => b.updatedAt - a.updatedAt);
        setAgySessions(sorted);
        setAgyPendingBySession((prev) => {
          const next: Record<string, readonly AgyPendingPermission[]> = {};
          for (const session of sorted) {
            if (session.pendingPermissions !== undefined) {
              if (session.pendingPermissions.length > 0) {
                next[session.sessionId] = session.pendingPermissions;
              }
            } else if (session.pendingPermissionCount > 0 && prev[session.sessionId]?.length) {
              next[session.sessionId] = prev[session.sessionId]!;
            }
          }
          return next;
        });
      }
    } catch {
      // Non-fatal: AGY monitor remains gracefully collapsed if unavailable
    }
  }, [api]);

  const handleRespondAgyPermission = useCallback(
    async (
      sessionId: string,
      permissionId: string,
      decision: AgyPermissionDecision,
    ): Promise<void> => {
      if (respondingPermIdsRef.current.has(permissionId)) {
        return;
      }
      respondingPermIdsRef.current.add(permissionId);
      setRespondingPermIds(new Set(respondingPermIdsRef.current));
      try {
        const res = await api.respondAgyPermission({ sessionId, permissionId, decision });
        if (!mountedRef.current) {
          return;
        }
        if (res.ok) {
          setAgyPendingBySession((prev) => {
            const list = prev[sessionId];
            if (!list) {
              return prev;
            }
            const remaining = list.filter((item) => item.permissionId !== permissionId);
            const next = { ...prev };
            if (remaining.length > 0) {
              next[sessionId] = remaining;
            } else {
              delete next[sessionId];
            }
            return next;
          });
          setAgySessions((prev) =>
            prev.map((item) => {
              if (item.sessionId !== sessionId) {
                return item;
              }
              const nextCount = Math.max(0, item.pendingPermissionCount - 1);
              return {
                ...item,
                pendingPermissionCount: nextCount,
                pendingPermissions: item.pendingPermissions?.filter(
                  (p) => p.permissionId !== permissionId,
                ),
                status:
                  nextCount === 0 && item.status === 'waiting_permission'
                    ? 'running'
                    : item.status,
              };
            }),
          );
          const msg =
            decision === 'allow_once'
              ? '已允许本次 AGY 权限请求'
              : decision === 'allow_session'
                ? '已允许本会话后续 AGY 权限请求'
                : decision === 'switch_auto'
                  ? '已切换为自动放行模式'
                  : '已拒绝 AGY 权限请求';
          onNotify(msg, decision === 'deny' ? 'neutral' : 'emerald');
          void loadAgyMonitor();
        } else {
          onNotify(res.message, 'crimson');
        }
      } catch (error: unknown) {
        onNotify(getErrorMessage(error, '提交 AGY 权限审批失败'), 'crimson');
      } finally {
        respondingPermIdsRef.current.delete(permissionId);
        if (mountedRef.current) {
          setRespondingPermIds(new Set(respondingPermIdsRef.current));
        }
      }
    },
    [api, loadAgyMonitor, onNotify],
  );

  const handleCancelAgySession = useCallback(
    async (sessionId: string): Promise<void> => {
      if (cancelingAgyIdsRef.current.has(sessionId)) {
        return;
      }
      cancelingAgyIdsRef.current.add(sessionId);
      setCancelingAgyIds(new Set(cancelingAgyIdsRef.current));
      try {
        const res = await api.cancelAgySession(sessionId);
        if (!mountedRef.current) {
          return;
        }
        if (res.ok) {
          onNotify('已中止该 AGY 活跃会话', 'neutral');
          void loadAgyMonitor();
        } else {
          onNotify(res.message, 'crimson');
        }
      } catch (error: unknown) {
        onNotify(getErrorMessage(error, '中止 AGY 会话失败'), 'crimson');
      } finally {
        cancelingAgyIdsRef.current.delete(sessionId);
        if (mountedRef.current) {
          setCancelingAgyIds(new Set(cancelingAgyIdsRef.current));
        }
      }
    },
    [api, loadAgyMonitor, onNotify],
  );

  // Initial AGY active session snapshot on mount
  useEffect(() => {
    void loadAgyMonitor();
  }, [loadAgyMonitor]);

  // Real-time AGY push subscription (stays active even while popover is closed)
  useEffect(() => {
    const unsubscribe = api.onAgyEvent((event: AgyPushEvent) => {
      switch (event.type) {
        case 'agy_session_updated': {
          setAgySessions((prev) => upsertAgySessions(prev, event.session));
          setAgyStatus((prev) =>
            prev
              ? {
                  ...prev,
                  activeCount: event.activeCount,
                  waitingPermissionCount: event.waitingPermissionCount,
                }
              : prev,
          );
          setAgyPendingBySession((prev) => {
            if (event.session.pendingPermissions !== undefined) {
              const next = { ...prev };
              if (event.session.pendingPermissions.length > 0) {
                next[event.session.sessionId] = event.session.pendingPermissions;
              } else {
                delete next[event.session.sessionId];
              }
              return next;
            }
            if (event.session.pendingPermissionCount === 0 && event.session.sessionId in prev) {
              const next = { ...prev };
              delete next[event.session.sessionId];
              return next;
            }
            return prev;
          });
          break;
        }
        case 'agy_permission_requested': {
          setAgyPendingBySession((prev) => ({
            ...prev,
            [event.sessionId]: upsertPendingPermission(
              prev[event.sessionId] ?? [],
              event.permission,
            ),
          }));
          setAgyStatus((prev) =>
            prev
              ? { ...prev, waitingPermissionCount: event.waitingPermissionCount }
              : prev,
          );
          const knownSession = agySessionsRef.current.some(
            (item) => item.sessionId === event.sessionId,
          );
          setAgySessions((prev) => {
            const exists = prev.some((item) => item.sessionId === event.sessionId);
            if (!exists) {
              const synthetic: AgySessionSummary = {
                sessionId: event.sessionId,
                title: event.sessionTitle,
                cwd: '',
                workspaceName: 'Mobile AGY',
                updatedAt: event.permission.createdAt,
                status: 'waiting_permission',
                modelId: null,
                modeId: null,
                pendingPermissionCount: 1,
                pendingPermissions: [event.permission],
                alwaysAllowInSession: false,
                lastError: null,
              };
              return upsertAgySessions(prev, synthetic);
            }
            return prev.map((item) =>
              item.sessionId === event.sessionId
                ? {
                    ...item,
                    status: 'waiting_permission',
                    pendingPermissionCount: Math.max(1, item.pendingPermissionCount),
                    updatedAt: Math.max(item.updatedAt, event.permission.createdAt),
                  }
                : item,
            );
          });
          if (!knownSession) {
            void loadAgyMonitor();
          }
          break;
        }
        case 'agy_permission_resolved': {
          setAgyPendingBySession((prev) => {
            const list = prev[event.sessionId];
            if (!list) {
              return prev;
            }
            const remaining = list.filter((item) => item.permissionId !== event.permissionId);
            const next = { ...prev };
            if (remaining.length > 0) {
              next[event.sessionId] = remaining;
            } else {
              delete next[event.sessionId];
            }
            return next;
          });
          setAgyStatus((prev) =>
            prev
              ? { ...prev, waitingPermissionCount: event.waitingPermissionCount }
              : prev,
          );
          setAgySessions((prev) =>
            prev.map((item) => {
              if (item.sessionId !== event.sessionId) {
                return item;
              }
              const nextCount = Math.max(0, item.pendingPermissionCount - 1);
              return {
                ...item,
                pendingPermissionCount: nextCount,
                pendingPermissions: item.pendingPermissions?.filter(
                  (p) => p.permissionId !== event.permissionId,
                ),
                status:
                  nextCount === 0 && item.status === 'waiting_permission'
                    ? 'running'
                    : item.status,
              };
            }),
          );
          break;
        }
        case 'agy_turn_finished': {
          setAgyStatus((prev) =>
            prev
              ? {
                  ...prev,
                  activeCount: event.activeCount,
                  waitingPermissionCount: event.waitingPermissionCount,
                }
              : prev,
          );
          setAgySessions((prev) =>
            prev.map((item) =>
              item.sessionId === event.sessionId
                ? {
                    ...item,
                    status: event.error ? 'error' : 'idle',
                    lastError: event.error,
                    pendingPermissionCount:
                      event.waitingPermissionCount === 0 ? 0 : item.pendingPermissionCount,
                    pendingPermissions:
                      event.waitingPermissionCount === 0 ? [] : item.pendingPermissions,
                    updatedAt: event.finishedAt,
                  }
                : item,
            ),
          );
          if (event.waitingPermissionCount === 0) {
            setAgyPendingBySession((prev) => {
              if (!(event.sessionId in prev)) {
                return prev;
              }
              const next = { ...prev };
              delete next[event.sessionId];
              return next;
            });
          }
          break;
        }
        case 'agy_message_delta':
        case 'agy_tool_call': {
          setAgySessions((prev) => {
            let changed = false;
            const next = prev.map((item) => {
              if (item.sessionId !== event.sessionId || item.status !== 'idle') {
                return item;
              }
              changed = true;
              return { ...item, status: 'running' as const };
            });
            return changed ? next : prev;
          });
          break;
        }
        default:
          assertNever(event, 'Unhandled AgyPushEvent');
      }
    });
    return unsubscribe;
  }, [api, loadAgyMonitor]);

  // Real-time mobile bridge push subscription (stays active even while popover is closed)
  useEffect(() => {
    const unsubscribe = api.onMobileBridgeEvent((event: MobileBridgePushEvent) => {
      switch (event.type) {
        case 'drop_created': {
          const item = event.item;
          setDropsState((prev) =>
            prev.status === 'ready'
              ? { status: 'ready', data: upsertDropItems(prev.data, [item]) }
              : prev,
          );

          if (item.direction === 'mobile_to_mac') {
            if (!openRef.current) {
              setUnreadIds((prev) => (prev.includes(item.id) ? prev : [...prev, item.id]));
            }
            if (item.kind === 'file' || item.kind === 'image') {
              const name = item.fileName?.trim() || item.title.trim() || '文件';
              onNotify(`收到手机${item.kind === 'image' ? '图片' : '文件'}：${truncateLabel(name, 34)}`, 'emerald', {
                action: item.savedPath
                  ? {
                      label: '在 Finder 显示',
                      onClick: () => void handleRevealDropFile(item.id),
                    }
                  : undefined,
              });
            } else if (item.kind === 'url') {
              const label = truncateLabel(item.title || item.text || '链接', 36);
              onNotify(`收到手机链接：${label}`, 'emerald', {
                action: item.text
                  ? {
                      label: '复制',
                      onClick: () => void handleCopyDrop(item),
                    }
                  : undefined,
              });
            } else {
              const label = truncateLabel(item.title || item.text || '文本', 36);
              onNotify(`收到手机文本：${label}`, 'emerald', {
                action: item.text
                  ? {
                      label: '复制',
                      onClick: () => void handleCopyDrop(item),
                    }
                  : undefined,
              });
            }
          }
          break;
        }
        case 'drop_deleted': {
          const deletedId = event.id;
          setDropsState((prev) =>
            prev.status === 'ready'
              ? { status: 'ready', data: prev.data.filter((item) => item.id !== deletedId) }
              : prev,
          );
          setUnreadIds((prev) => prev.filter((id) => id !== deletedId));
          break;
        }
        case 'clipboard_changed':
        case 'companion_status_changed':
        case 'preferences_updated':
        case 'tunnels_updated':
          // Handled by main process, App shell, or mobile clients
          break;
        default:
          assertNever(event, 'Unhandled MobileBridgePushEvent');
      }
    });
    return unsubscribe;
  }, [api, handleCopyDrop, handleRevealDropFile, onNotify]);

  // Refresh status, AGY monitor & drops whenever popover opens (or companion transitions to configured while open)
  useEffect(() => {
    if (!open) {
      dragDepthRef.current = 0;
      setIsDragActive(false);
      return;
    }
    setUnreadIds([]);
    void onRefreshCompanionStatus();
    void loadAgyMonitor();
  }, [open, onRefreshCompanionStatus, loadAgyMonitor]);

  useEffect(() => {
    if (!open || !isCompanionConfigured) {
      return;
    }
    void loadDrops();
  }, [open, isCompanionConfigured, loadDrops]);

  const handleDismiss = useCallback((reason: DismissReason): void => {
    setOpen(false);
    if (reason === 'escape') {
      triggerRef.current?.focus();
    }
  }, []);

  useDismissableLayer({
    open,
    containerRef,
    onDismiss: handleDismiss,
  });

  const handleToggle = useCallback((): void => {
    setOpen((prev) => !prev);
  }, []);

  const handleOpenSettingsClick = useCallback((): void => {
    setOpen(false);
    onOpenCompanionSettings();
  }, [onOpenCompanionSettings]);

  const handleManualRefresh = useCallback((): void => {
    if (refreshingRef.current) {
      return;
    }
    void onRefreshCompanionStatus();
    void loadAgyMonitor();
    void loadDrops();
  }, [loadAgyMonitor, loadDrops, onRefreshCompanionStatus]);

  const handleSendClipboard = useCallback(async (): Promise<void> => {
    if (sendingClipboardRef.current) {
      return;
    }
    sendingClipboardRef.current = true;
    setSendingClipboard(true);
    try {
      const res = await api.sendMobileDropClipboard();
      if (!mountedRef.current) {
        return;
      }
      if (res.ok) {
        setDropsState((prev) =>
          prev.status === 'ready'
            ? { status: 'ready', data: upsertDropItems(prev.data, [res.item]) }
            : { status: 'ready', data: [res.item] },
        );
        const msg =
          res.item.kind === 'image'
            ? '已发送当前剪贴板图片至手机'
            : res.item.kind === 'url'
              ? '已发送当前剪贴板链接至手机'
              : '已发送当前剪贴板内容至手机';
        onNotify(msg, 'emerald');
      } else {
        const tone: StatusTone = res.message.includes('为空') ? 'amber' : 'crimson';
        onNotify(res.message, tone);
      }
    } catch (error: unknown) {
      onNotify(getErrorMessage(error, '发送当前剪贴板失败'), 'crimson');
    } finally {
      sendingClipboardRef.current = false;
      if (mountedRef.current) {
        setSendingClipboard(false);
      }
    }
  }, [api, onNotify]);

  const handleBatchSendOutcome = useCallback(
    (res: Awaited<ReturnType<SpacefoldDeskApi['sendMobileDropFiles']>>): void => {
      if (!res.ok) {
        if (!res.canceled) {
          onNotify(res.message, 'crimson');
        }
        return;
      }
      if (res.items.length > 0) {
        setDropsState((prev) =>
          prev.status === 'ready'
            ? { status: 'ready', data: upsertDropItems(prev.data, res.items) }
            : { status: 'ready', data: upsertDropItems([], res.items) },
        );
      }
      if (res.failed.length === 0 && res.items.length > 0) {
        const first = res.items[0];
        const summary =
          res.items.length === 1 && first
            ? `已发送至手机：${truncateLabel(first.fileName ?? first.title, 32)}`
            : `已发送 ${res.items.length} 个文件至手机`;
        onNotify(summary, 'emerald');
      } else if (res.items.length > 0 && res.failed.length > 0) {
        const firstReason = res.failed[0]?.message ?? '部分文件读取失败';
        onNotify(
          `已发送 ${res.items.length} 个文件，${res.failed.length} 个失败：${firstReason}`,
          'amber',
        );
      } else if (res.failed.length > 0) {
        onNotify(res.failed[0]?.message ?? '发送文件失败', 'crimson');
      }
    },
    [onNotify],
  );

  const handlePickAndSendFiles = useCallback(async (): Promise<void> => {
    if (sendingFilesRef.current) {
      return;
    }
    sendingFilesRef.current = true;
    setSendingFiles(true);
    try {
      const res = await api.pickAndSendMobileDropFiles();
      if (!mountedRef.current) {
        return;
      }
      handleBatchSendOutcome(res);
    } catch (error: unknown) {
      onNotify(getErrorMessage(error, '选择并发送文件失败'), 'crimson');
    } finally {
      sendingFilesRef.current = false;
      if (mountedRef.current) {
        setSendingFiles(false);
      }
    }
  }, [api, handleBatchSendOutcome, onNotify]);

  const handleSendDroppedPaths = useCallback(
    async (filePaths: readonly string[]): Promise<void> => {
      if (sendingFilesRef.current || filePaths.length === 0) {
        return;
      }
      sendingFilesRef.current = true;
      setSendingFiles(true);
      try {
        const capped = filePaths.slice(0, MAX_FILES_PER_DROP);
        if (filePaths.length > MAX_FILES_PER_DROP) {
          onNotify(`单次最多发送 ${MAX_FILES_PER_DROP} 个文件，已截取前 ${MAX_FILES_PER_DROP} 个`, 'amber');
        }
        const res = await api.sendMobileDropFiles({ filePaths: [...capped] });
        if (!mountedRef.current) {
          return;
        }
        handleBatchSendOutcome(res);
      } catch (error: unknown) {
        onNotify(getErrorMessage(error, '发送拖放文件失败'), 'crimson');
      } finally {
        sendingFilesRef.current = false;
        if (mountedRef.current) {
          setSendingFiles(false);
        }
      }
    },
    [api, handleBatchSendOutcome, onNotify],
  );

  const handleDragEnter = useCallback((event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current += 1;
    setIsDragActive(true);
  }, []);

  const handleDragOver = useCallback((event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'copy';
    }
  }, []);

  const handleDragLeave = useCallback((event: DragEvent<HTMLDivElement>): void => {
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsDragActive(false);
    }
  }, []);

  const handleDrop = useCallback(
    (event: DragEvent<HTMLDivElement>): void => {
      event.preventDefault();
      event.stopPropagation();
      dragDepthRef.current = 0;
      setIsDragActive(false);

      if (sendingFilesRef.current) {
        return;
      }

      const files = Array.from(event.dataTransfer?.files ?? []);
      if (files.length > 0) {
        const resolvedPaths: string[] = [];
        const seen = new Set<string>();
        for (const file of files) {
          const path = api.getPathForDroppedFile(file)?.trim();
          if (path && !seen.has(path)) {
            seen.add(path);
            resolvedPaths.push(path);
          }
        }
        if (resolvedPaths.length > 0) {
          void handleSendDroppedPaths(resolvedPaths);
          return;
        }
      }

      const getData =
        event.dataTransfer && typeof event.dataTransfer.getData === 'function'
          ? (type: string): string => event.dataTransfer.getData(type)
          : null;
      const droppedUri = getData ? getData('text/uri-list').trim() : '';
      const droppedText = getData ? getData('text/plain').trim() : '';
      const fallbackText =
        droppedUri && !droppedUri.startsWith('#') ? droppedUri.split(/\r?\n/)[0]?.trim() ?? '' : droppedText;
      if (fallbackText) {
        setDraftText(fallbackText);
        onNotify('已填入拖入的文本/链接，点击发送即可', 'neutral');
        return;
      }

      onNotify('未能读取本地文件路径，请使用「选择文件」按钮', 'amber');
    },
    [api, handleSendDroppedPaths, onNotify],
  );

  const submitDraftText = useCallback(async (): Promise<void> => {
    const trimmed = draftText.trim();
    if (!trimmed || sendingTextRef.current) {
      return;
    }
    sendingTextRef.current = true;
    setSendingText(true);
    try {
      const kind = isHttpUrlText(trimmed) ? 'url' : 'text';
      const res = await api.sendMobileDropText({ text: trimmed, kind });
      if (!mountedRef.current) {
        return;
      }
      if (res.ok) {
        setDraftText('');
        setDropsState((prev) =>
          prev.status === 'ready'
            ? { status: 'ready', data: upsertDropItems(prev.data, [res.item]) }
            : { status: 'ready', data: [res.item] },
        );
        onNotify(kind === 'url' ? '已发送链接至手机' : '已发送文本至手机', 'emerald');
      } else {
        onNotify(res.message, 'crimson');
      }
    } catch (error: unknown) {
      onNotify(getErrorMessage(error, '发送文本失败'), 'crimson');
    } finally {
      sendingTextRef.current = false;
      if (mountedRef.current) {
        setSendingText(false);
      }
    }
  }, [api, draftText, onNotify]);

  const handleTextFormSubmit = useCallback(
    (event: FormEvent<HTMLFormElement>): void => {
      event.preventDefault();
      void submitDraftText();
    },
    [submitDraftText],
  );

  const handleTextareaKeyDown = useCallback(
    (event: KeyboardEvent<HTMLTextAreaElement>): void => {
      if (event.nativeEvent.isComposing) {
        return;
      }
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        void submitDraftText();
      }
    },
    [submitDraftText],
  );

  const activeAgySessions = agySessions.filter((session) => {
    const perms = agyPendingBySession[session.sessionId] ?? [];
    return (
      session.status === 'running' ||
      session.status === 'waiting_permission' ||
      session.pendingPermissionCount > 0 ||
      perms.length > 0
    );
  });
  const agyWaitingPermissionCount = Math.max(
    agyStatus?.waitingPermissionCount ?? 0,
    activeAgySessions.reduce((acc, session) => {
      const perms = agyPendingBySession[session.sessionId] ?? [];
      return acc + Math.max(session.pendingPermissionCount, perms.length);
    }, 0),
  );

  const shortcutLabel = formatShortcutLabel(sendClipboardShortcut);
  const unreadCount = unreadIds.length;
  const triggerDot = resolveTriggerStatusDot(companionStatus);
  const triggerAriaLabel =
    agyWaitingPermissionCount > 0
      ? `传手机，${agyWaitingPermissionCount} 项 AGY 待审批`
      : unreadCount > 0
        ? `传手机，${unreadCount} 条未读新投送`
        : activeAgySessions.length > 0
          ? `传手机，${activeAgySessions.length} 个 AGY 活跃会话`
          : triggerDot
            ? `传手机，${triggerDot.label}`
            : '传手机';
  const triggerTitle =
    agyWaitingPermissionCount > 0
      ? `传手机 · ${agyWaitingPermissionCount} 项移动端 AGY 权限待审批`
      : unreadCount > 0
        ? `传手机 · ${unreadCount} 条来自手机的新内容`
        : activeAgySessions.length > 0
          ? `传手机 · ${activeAgySessions.length} 个移动端 AGY 会话运行中`
          : triggerDot
            ? `传手机 · ${triggerDot.label} · ${shortcutLabel} 全局发剪贴板`
            : `传手机 · 跨端拖放文件与随手传（${shortcutLabel} 发剪贴板）`;

  const trimmedDraft = draftText.trim();
  const draftLooksLikeUrl = trimmedDraft.length > 0 && isHttpUrlText(trimmedDraft);

  return (
    <div ref={containerRef} className="relative sf-no-drag">
      <button
        ref={triggerRef}
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={triggerAriaLabel}
        title={triggerTitle}
        onClick={handleToggle}
        className={`relative inline-flex h-7 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-all duration-150 select-none sf-no-drag ${
          open
            ? 'border-[var(--sf-border-strong)] bg-sf-elevated text-sf-text'
            : 'border-transparent bg-transparent text-sf-muted hover:bg-sf-accent-soft hover:text-sf-text'
        }`}
      >
        <CosmicIcon glyph="deviceMobile" size={14} className="shrink-0" />
        <span>传手机</span>
        {agyWaitingPermissionCount > 0 ? (
          <span
            data-testid="mobile-bridge-agy-badge"
            className="inline-flex h-4 min-w-[16px] items-center justify-center rounded-full bg-sf-amber px-1 text-[10px] font-semibold leading-none text-sf-on-accent sf-tabular"
          >
            {agyWaitingPermissionCount > 99 ? '99+' : agyWaitingPermissionCount}
          </span>
        ) : unreadCount > 0 ? (
          <span
            data-testid="mobile-bridge-unread-badge"
            className="inline-flex h-4 min-w-[16px] items-center justify-center rounded-full bg-sf-emerald px-1 text-[10px] font-semibold leading-none text-sf-on-accent sf-tabular"
          >
            {unreadCount > 99 ? '99+' : unreadCount}
          </span>
        ) : activeAgySessions.length > 0 ? (
          <SpacefoldOrb size={12} tone="emerald" />
        ) : triggerDot ? (
          <span
            data-testid="mobile-bridge-status-dot"
            aria-hidden="true"
            className={`h-1.5 w-1.5 shrink-0 rounded-full ${triggerDot.className}`}
          />
        ) : null}
      </button>

      {open ? (
        <div
          role="dialog"
          aria-label="传手机 · 随手传面板"
          data-testid="mobile-bridge-popover"
          className="sf-popover absolute right-0 top-full z-40 mt-2 flex max-h-[calc(100vh-64px)] w-[388px] max-w-[calc(100vw-32px)] flex-col overflow-hidden rounded-2xl border border-[var(--sf-border-strong)] p-3.5 shadow-sf-glass"
        >
          {/* Header */}
          <div className="flex shrink-0 items-center justify-between gap-2 pb-2.5 border-b border-[var(--sf-border-subtle)]">
            <div className="flex min-w-0 items-center gap-2">
              <CosmicIcon glyph="deviceMobile" size={15} className="shrink-0 text-sf-text" />
              <span className="truncate text-xs font-semibold tracking-tight text-sf-text">
                传手机
              </span>
              {renderCompanionHeaderPill(companionStatus)}
            </div>

            <div className="flex shrink-0 items-center gap-1">
              {isCompanionConfigured ? (
                <SpacefoldButton
                  variant="ghost"
                  size="xs"
                  icon="orbitalSync"
                  loading={refreshing}
                  aria-label="刷新随手传记录"
                  title="刷新收发记录"
                  onClick={handleManualRefresh}
                />
              ) : null}
              <SpacefoldButton
                variant="ghost"
                size="xs"
                icon="astrolabe"
                aria-label="打开手机联机设置"
                title="手机联机设置"
                onClick={handleOpenSettingsClick}
              />
            </div>
          </div>

          {/* Scrollable Body (prevents 640px window height clipping) */}
          <div className="min-h-0 flex-1 overflow-y-auto pr-0.5">
            {/* Compact Mobile AGY Active Sessions Monitor (silently collapses to zero footprint when empty) */}
            {activeAgySessions.length > 0 ? (
              <section
                aria-label="移动端 AGY 活跃会话"
                data-testid="mobile-agy-active-section"
                className="mt-3 space-y-2 border-b border-[var(--sf-border-subtle)] pb-3"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <CosmicIcon glyph="antigravity" size={13} className="shrink-0 text-sf-text" />
                    <span className="truncate text-[11px] font-semibold text-sf-text">
                      移动端 AGY 活跃会话
                    </span>
                  </div>
                  <StatusPill
                    tone={agyWaitingPermissionCount > 0 ? 'amber' : 'emerald'}
                    indicator={agyWaitingPermissionCount > 0 ? 'pulse' : 'dot'}
                  >
                    {agyWaitingPermissionCount > 0
                      ? `${agyWaitingPermissionCount} 项待审批`
                      : `${activeAgySessions.length} 个运行中`}
                  </StatusPill>
                </div>
                <ul className="space-y-2">
                  {activeAgySessions.map((session) => {
                    const perms = agyPendingBySession[session.sessionId] ?? [];
                    return (
                      <AgyActiveSessionCard
                        key={session.sessionId}
                        session={session}
                        permissions={perms}
                        canceling={cancelingAgyIds.has(session.sessionId)}
                        respondingPermissionIds={respondingPermIds}
                        onCancelSession={handleCancelAgySession}
                        onRespondPermission={handleRespondAgyPermission}
                      />
                    );
                  })}
                </ul>
              </section>
            ) : null}

            {/* Body: Unconfigured / Loading Companion vs Configured Active Panel */}
          {companionStatus === null ? (
            <EmptyErrorState
              kind="loading"
              variant="bare"
              size="sm"
              title="正在检测移动端伴侣状态…"
              className="py-6"
            />
          ) : !companionStatus.enabled ? (
            <EmptyErrorState
              kind="action"
              variant="bare"
              size="sm"
              glyph="deviceMobile"
              title="移动端伴侣服务未开启"
              description={`前往「手机联机」设置开启仅限 Tailnet 的伴侣服务并配对手机后，即可拖放文件、支持 ${shortcutLabel} 全局一键发剪贴板与收发文字链接。`}
              className="py-6"
              actions={
                <SpacefoldButton
                  variant="primary"
                  size="xs"
                  icon="astrolabe"
                  onClick={handleOpenSettingsClick}
                >
                  前往开启伴侣服务
                </SpacefoldButton>
              }
            />
          ) : companionStatus.pairedDevices.length === 0 ? (
            <EmptyErrorState
              kind="action"
              variant="bare"
              size="sm"
              glyph="deviceMobile"
              title="尚未配对手机设备"
              description={`在「手机联机」设置中生成 6 位配对码或二维码，扫码配对后即可开始传手机（亦支持全局热键 ${shortcutLabel} 一键发剪贴板）。`}
              className="py-6"
              actions={
                <SpacefoldButton
                  variant="primary"
                  size="xs"
                  icon="quantumKey"
                  onClick={handleOpenSettingsClick}
                >
                  前往配对手机
                </SpacefoldButton>
              }
            />
          ) : (
            <div className="mt-3 space-y-3">
              {/* Tailnet offline hint if enabled & paired but listener not running yet */}
              {!companionStatus.running ? (
                <div className="flex items-center justify-between gap-2 rounded-xl border border-sf-amber/20 bg-[var(--sf-amber-soft)] px-2.5 py-2 text-[11px] text-sf-amber">
                  <span className="min-w-0 truncate">
                    {companionStatus.error ?? '等待 Tailnet 100.x 就绪，发送内容将先暂存本地'}
                  </span>
                  <button
                    type="button"
                    onClick={handleOpenSettingsClick}
                    className="shrink-0 font-medium underline underline-offset-2 hover:opacity-80"
                  >
                    检查设置
                  </button>
                </div>
              ) : null}

              {/* Drag-and-Drop File Zone + Quick Actions */}
              <div
                data-testid="mobile-bridge-dropzone"
                onDragEnter={handleDragEnter}
                onDragOver={handleDragOver}
                onDragLeave={handleDragLeave}
                onDrop={handleDrop}
                className={`rounded-xl border border-dashed p-3 transition-colors duration-150 ${
                  isDragActive
                    ? 'border-sf-emerald bg-[var(--sf-emerald-soft)]'
                    : 'border-[var(--sf-border-strong)] bg-sf-recessed'
                }`}
              >
                <div className="flex items-center gap-2.5">
                  <span
                    className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border ${
                      isDragActive
                        ? 'border-sf-emerald/30 bg-[var(--sf-emerald-soft)] text-sf-emerald'
                        : 'border-[var(--sf-border)] bg-sf-elevated text-sf-muted'
                    }`}
                  >
                    <CosmicIcon glyph="fileUpload" size={15} />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="text-xs font-medium text-sf-text">
                      {isDragActive ? '松开鼠标立即发送到手机' : '拖放文件到此，或一键发送'}
                    </p>
                    <p className="mt-0.5 text-[10.5px] text-sf-muted">
                      单文件上限 100 MB · 全局热键{' '}
                      <kbd
                        data-testid="mobile-bridge-shortcut-hint"
                        className="rounded border border-[var(--sf-border-strong)] bg-sf-elevated px-1 py-0.5 font-mono text-[10px] text-sf-text"
                      >
                        {shortcutLabel}
                      </kbd>{' '}
                      一键发剪贴板
                    </p>
                  </div>
                </div>

                <div className="mt-2.5 grid grid-cols-2 gap-2">
                  <SpacefoldButton
                    variant="secondary"
                    size="xs"
                    icon="fileUpload"
                    loading={sendingFiles}
                    onClick={() => void handlePickAndSendFiles()}
                    className="w-full"
                  >
                    选择文件
                  </SpacefoldButton>
                  <SpacefoldButton
                    variant="secondary"
                    size="xs"
                    icon="clipboard"
                    loading={sendingClipboard}
                    title={`发送当前剪贴板（全局热键 ${shortcutLabel}）`}
                    onClick={() => void handleSendClipboard()}
                    className="w-full"
                  >
                    发当前剪贴板
                  </SpacefoldButton>
                </div>
              </div>

              {/* Quick Text / URL Input */}
              <form onSubmit={handleTextFormSubmit} className="space-y-1.5">
                <div className="rounded-xl border border-[var(--sf-border)] bg-sf-recessed p-2 focus-within:border-[var(--sf-border-strong)]">
                  <textarea
                    rows={2}
                    value={draftText}
                    disabled={sendingText}
                    onChange={(event) => setDraftText(event.target.value)}
                    onKeyDown={handleTextareaKeyDown}
                    placeholder="输入文本或粘贴链接发送给手机…"
                    aria-label="发送文本或链接到手机"
                    className="w-full resize-none bg-transparent text-xs leading-relaxed text-sf-text placeholder:text-sf-muted/75 focus:outline-none disabled:opacity-50"
                  />
                  <div className="mt-1 flex items-center justify-between gap-2">
                    <span className="text-[10.5px] text-sf-muted">
                      {draftLooksLikeUrl ? '已识别为链接 · Enter 发送' : 'Enter 发送 · Shift+Enter 换行'}
                    </span>
                    <SpacefoldButton
                      type="submit"
                      variant="primary"
                      size="xs"
                      icon="paperSend"
                      loading={sendingText}
                      disabled={!trimmedDraft || sendingText}
                    >
                      发送
                    </SpacefoldButton>
                  </div>
                </div>
              </form>

              {/* History List */}
              <div className="space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-medium text-sf-muted">收发历史</span>
                  {dropsState.status === 'ready' && dropsState.data.length > 0 ? (
                    <span className="text-[10.5px] text-sf-muted sf-tabular">
                      共 {dropsState.data.length} 条
                    </span>
                  ) : null}
                </div>

                {dropsState.status === 'idle' || dropsState.status === 'loading' ? (
                  <EmptyErrorState
                    kind="loading"
                    variant="bare"
                    size="sm"
                    title="正在加载收发记录…"
                    className="py-5"
                  />
                ) : dropsState.status === 'error' ? (
                  <EmptyErrorState
                    kind="error"
                    variant="bare"
                    size="sm"
                    title="加载收发记录失败"
                    description={dropsState.message}
                    className="py-5"
                    actions={
                      <SpacefoldButton
                        variant="secondary"
                        size="xs"
                        icon="orbitalSync"
                        loading={refreshing}
                        onClick={handleManualRefresh}
                      >
                        重试
                      </SpacefoldButton>
                    }
                  />
                ) : dropsState.data.length === 0 ? (
                  <EmptyErrorState
                    kind="empty"
                    variant="bare"
                    size="sm"
                    glyph="deviceMobile"
                    title="暂无随手传记录"
                    description="拖放文件、发当前剪贴板或发送文本/链接，手机收发记录会实时同步显示在这里。"
                    className="py-5"
                  />
                ) : (
                  <ul
                    aria-label="随手传收发历史列表"
                    className="max-h-[248px] space-y-1.5 overflow-y-auto pr-0.5"
                  >
                    {dropsState.data.map((item) => (
                      <DropHistoryRow
                        key={item.id}
                        item={item}
                        deleting={deletingIds.has(item.id)}
                        revealing={revealingIds.has(item.id)}
                        onCopy={handleCopyDrop}
                        onOpenUrl={handleOpenDropUrl}
                        onReveal={handleRevealDropFile}
                        onDelete={handleDeleteDrop}
                      />
                    ))}
                  </ul>
                )}
              </div>
            </div>
          )}
          </div>
        </div>
      ) : null}
    </div>
  );
});
