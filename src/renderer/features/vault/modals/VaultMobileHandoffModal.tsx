import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import type { VaultCreateUnlockHandoffResult } from '../../../../shared/types';
import { CosmicIcon, SpacefoldButton, SpacefoldModal } from '../../../components/ui';
import { encodeQrMatrix, qrMatrixToSvgPath } from '../../../lib/qr-svg';

export interface VaultMobileHandoffModalProps {
  readonly consumedSessionId: string | null;
  readonly onCreateHandoff: () => Promise<VaultCreateUnlockHandoffResult>;
  readonly onCancelHandoff: (sessionId?: string) => Promise<void>;
  readonly onClose: () => void;
}

interface ActiveHandoffSessionUi {
  readonly sessionId: string;
  readonly qrUri: string;
  readonly expiresAt: number;
  readonly ttlMs: number;
}

export function VaultMobileHandoffModal({
  consumedSessionId,
  onCreateHandoff,
  onCancelHandoff,
  onClose,
}: VaultMobileHandoffModalProps): ReactElement {
  const [session, setSession] = useState<ActiveHandoffSessionUi | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const sessionIdRef = useRef<string | null>(null);
  const consumedRef = useRef<boolean>(false);
  const mountedRef = useRef<boolean>(true);
  const onCreateRef = useRef(onCreateHandoff);
  const onCancelRef = useRef(onCancelHandoff);
  onCreateRef.current = onCreateHandoff;
  onCancelRef.current = onCancelHandoff;

  const isConsumed = Boolean(session && consumedSessionId === session.sessionId);
  consumedRef.current = isConsumed;

  const generateSession = useCallback(async (): Promise<void> => {
    setLoading(true);
    setErrorText(null);
    try {
      const res = await onCreateRef.current();
      if (!mountedRef.current) return;
      if (!res.ok) {
        setSession(null);
        sessionIdRef.current = null;
        setErrorText(res.message);
        return;
      }
      sessionIdRef.current = res.sessionId;
      setSession({
        sessionId: res.sessionId,
        qrUri: res.qrUri,
        expiresAt: res.expiresAt,
        ttlMs: res.ttlMs,
      });
      setNowMs(Date.now());
    } catch (err: unknown) {
      if (!mountedRef.current) return;
      setSession(null);
      sessionIdRef.current = null;
      setErrorText(err instanceof Error ? err.message : '生成手机授权二维码失败');
    } finally {
      if (mountedRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void generateSession();
    return () => {
      mountedRef.current = false;
      const activeId = sessionIdRef.current;
      if (activeId && !consumedRef.current) {
        void onCancelRef.current(activeId);
      }
    };
  }, [generateSession]);

  useEffect(() => {
    if (!session || isConsumed) {
      return undefined;
    }
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 500);
    return () => window.clearInterval(timer);
  }, [isConsumed, session]);

  const remainingMs = session ? Math.max(0, session.expiresAt - nowMs) : 0;
  const remainingSec = Math.ceil(remainingMs / 1000);
  const expired = Boolean(session && !isConsumed && remainingMs <= 0);
  const progressPct =
    session && session.ttlMs > 0
      ? Math.max(0, Math.min(100, Math.round((remainingMs / session.ttlMs) * 100)))
      : 0;

  const qrMatrix = useMemo(() => {
    if (!session || expired || isConsumed) return null;
    try {
      return encodeQrMatrix(session.qrUri);
    } catch {
      return null;
    }
  }, [expired, isConsumed, session]);

  const handleClose = useCallback(() => {
    const activeId = sessionIdRef.current;
    if (activeId && !consumedRef.current) {
      void onCancelRef.current(activeId);
      sessionIdRef.current = null;
    }
    onClose();
  }, [onClose]);

  return (
    <SpacefoldModal
      onClose={handleClose}
      title="扫码授权手机免密解锁"
      subtitle="60 秒阅后即焚 · 仅限已配对设备 · 零明文落盘"
      maxWidthClass="max-w-md"
      footer={
        <>
          {!isConsumed ? (
            <SpacefoldButton
              variant="secondary"
              size="sm"
              icon="orbitalSync"
              data-testid="vault-handoff-regenerate-btn"
              disabled={loading}
              onClick={() => void generateSession()}
            >
              {expired ? '重新生成二维码' : '刷新二维码'}
            </SpacefoldButton>
          ) : null}
          <SpacefoldButton
            variant={isConsumed ? 'primary' : 'ghost'}
            size="sm"
            onClick={handleClose}
          >
            {isConsumed ? '完成' : '取消并作废'}
          </SpacefoldButton>
        </>
      }
    >
      <div className="space-y-4">
        {loading ? (
          <div className="flex flex-col items-center justify-center gap-3 py-8 text-xs text-sf-muted">
            <CosmicIcon glyph="orbitalSync" size={24} className="text-sf-accent" />
            <span>正在生成一次性临时加密授权码…</span>
          </div>
        ) : errorText ? (
          <div
            role="alert"
            className="rounded-xl border border-sf-crimson-border bg-sf-crimson-soft px-3.5 py-3 text-xs text-sf-crimson"
          >
            {errorText}
          </div>
        ) : isConsumed ? (
          <div
            data-testid="vault-handoff-consumed-state"
            className="flex flex-col items-center gap-3 rounded-2xl border border-sf-emerald-border bg-sf-emerald-soft px-4 py-6 text-center"
          >
            <div className="flex h-11 w-11 items-center justify-center rounded-full bg-sf-emerald/20 text-sf-emerald">
              <CosmicIcon glyph="checkMark" size={22} />
            </div>
            <div className="space-y-1">
              <p className="text-sm font-semibold text-sf-text">手机已完成扫码解锁</p>
              <p className="text-xs leading-relaxed text-sf-muted">
                一次性加密会话已立即从 Mac 内存销毁，刚才的二维码已彻底作废。
              </p>
            </div>
          </div>
        ) : expired ? (
          <div
            data-testid="vault-handoff-expired-state"
            className="flex flex-col items-center gap-3 rounded-2xl border border-sf-amber-border bg-sf-amber-soft px-4 py-6 text-center"
          >
            <CosmicIcon glyph="snoozeClock" size={24} className="text-sf-amber" />
            <div className="space-y-1">
              <p className="text-sm font-semibold text-sf-text">授权二维码已过期</p>
              <p className="text-xs text-sf-muted">
                临时加密会话已自动清零失效，点击下方「重新生成二维码」即可再扫。
              </p>
            </div>
          </div>
        ) : qrMatrix ? (
          <>
            <div className="flex flex-col items-center gap-3">
              <div
                data-testid="vault-mobile-handoff-qr"
                className="rounded-2xl border border-[var(--sf-border)] bg-white p-3.5 shadow-sm"
              >
                <svg
                  viewBox={`0 0 ${qrMatrix.size + 8} ${qrMatrix.size + 8}`}
                  className="h-52 w-52"
                  role="img"
                  aria-label="Spacefold 手机免密解锁一次性二维码"
                >
                  <rect width={qrMatrix.size + 8} height={qrMatrix.size + 8} fill="#ffffff" />
                  <path d={qrMatrixToSvgPath(qrMatrix, 4)} fill="#0b0d14" />
                </svg>
              </div>
              <div className="w-full space-y-1.5">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-sf-muted">有效倒计时（扫码一次即刻销毁）</span>
                  <span className="font-mono font-semibold text-sf-text">{remainingSec}s</span>
                </div>
                <div className="h-1.5 w-full overflow-hidden rounded-full bg-sf-recessed">
                  <div
                    className="h-full rounded-full bg-sf-emerald transition-all duration-300"
                    style={{ width: `${progressPct}%` }}
                  />
                </div>
              </div>
            </div>

            <div className="space-y-1.5 rounded-xl border border-[var(--sf-border)] bg-sf-recessed px-3.5 py-2.5 text-[11.5px] leading-relaxed text-sf-muted">
              <p className="font-medium text-sf-text">手机端操作步骤：</p>
              <p>1. 打开 Android 端 Spacefold → 底部「密码库」页；</p>
              <p>2. 点击「扫 Mac 码免密解锁」对准此二维码；</p>
              <p>3. 自动拉取并解锁后，顺手验证指纹即可永久免输主密码。</p>
            </div>
          </>
        ) : null}
      </div>
    </SpacefoldModal>
  );
}
