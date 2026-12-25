import { useMemo, type ReactElement } from 'react';
import { CosmicIcon, SpacefoldButton, StatusPill } from '../../components/ui';
import { encodeQrMatrix, qrMatrixToSvgPath } from '../../lib/qr-svg';
import { evaluatePasswordStrength } from './vault-ui-utils';

export function VaultEyeIcon({ visible }: { readonly visible: boolean }): ReactElement {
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

export function VaultStarIcon({
  filled,
  size = 14,
  strokeWidth = 1.6,
  className = 'shrink-0',
}: {
  readonly filled: boolean;
  readonly size?: number;
  readonly strokeWidth?: number;
  readonly className?: string;
}): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={filled ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
    </svg>
  );
}

export function VaultStrengthMeter({ password }: { readonly password: string }): ReactElement {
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

export interface EmergencyKitData {
  readonly recoveryKey: string;
  readonly qrUri: string;
  readonly createdAt?: number;
}

export function VaultQrCodeBox({
  value,
  label,
  testId,
  size = 152,
}: {
  readonly value: string;
  readonly label: string;
  readonly testId?: string;
  readonly size?: number;
}): ReactElement {
  const qrRender = useMemo(() => {
    try {
      const matrix = encodeQrMatrix(value);
      return {
        ok: true as const,
        size: matrix.size,
        path: qrMatrixToSvgPath(matrix),
      };
    } catch {
      return { ok: false as const };
    }
  }, [value]);

  return (
    <div
      data-testid={testId}
      className="inline-flex shrink-0 items-center justify-center rounded-xl bg-white p-2.5 shadow-sm"
    >
      {qrRender.ok ? (
        <svg
          role="img"
          aria-label={label}
          width={size}
          height={size}
          viewBox={`-4 -4 ${qrRender.size + 8} ${qrRender.size + 8}`}
          shapeRendering="crispEdges"
        >
          <rect
            x={-4}
            y={-4}
            width={qrRender.size + 8}
            height={qrRender.size + 8}
            fill="#FFFFFF"
          />
          <path d={qrRender.path} fill="#000000" />
        </svg>
      ) : (
        <div
          style={{ width: size, height: size }}
          className="flex items-center justify-center text-center text-[11px] text-sf-crimson"
        >
          二维码生成失败
        </div>
      )}
    </div>
  );
}

export function downloadEmergencyKitTxt(params: {
  readonly recoveryKey: string;
  readonly qrUri: string;
  readonly vaultId: string | null;
  readonly keyEpoch: number;
  readonly createdAt?: number;
}): void {
  const createdIso = new Date(params.createdAt ?? Date.now()).toISOString();
  const lines = [
    '============================================================',
    'Spacefold Vault — Emergency Recovery Kit (256-bit E2EE)',
    '============================================================',
    '',
    `Vault ID : ${params.vaultId ?? 'unknown'}`,
    `Key Epoch: v${params.keyEpoch}`,
    `Generated: ${createdIso}`,
    '',
    'Emergency Recovery Key:',
    params.recoveryKey,
    '',
    'QR Recovery URI:',
    params.qrUri,
    '',
    'IMPORTANT:',
    '- Store this Emergency Kit offline (printed paper or hardware vault).',
    '- Anyone with this Recovery Key AND your encrypted .sfvault file can reset the Master Password.',
    '- Spacefold never stores or transmits this plaintext Recovery Key.',
    '',
  ];
  const blob = new Blob([lines.join('\n')], { type: 'text/plain;charset=utf-8' });
  const objectUrl = URL.createObjectURL(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = objectUrl;
    anchor.download = `spacefold-vault-emergency-kit-${(params.vaultId ?? 'vault').slice(0, 8)}.txt`;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

export function VaultEmergencyKitCard({
  kit,
  vaultId,
  keyEpoch,
  onCopySecret,
}: {
  readonly kit: EmergencyKitData;
  readonly vaultId: string | null;
  readonly keyEpoch: number;
  readonly onCopySecret: (text: string, label: string) => Promise<void>;
}): ReactElement {
  return (
    <div
      data-testid="vault-emergency-kit-card"
      className="space-y-3 rounded-xl border border-sf-amber/35 bg-[var(--sf-amber-soft)] p-3.5"
    >
      <div className="flex items-start gap-2 text-xs text-sf-amber">
        <CosmicIcon glyph="warning" size={15} className="mt-0.5 shrink-0" />
        <p className="leading-relaxed font-medium">
          应急恢复码仅展示一次，关闭窗口后无法再次查看。请立即离线抄写、使用手机扫码保存或下载 .txt
          急救包。
        </p>
      </div>

      <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
        <VaultQrCodeBox
          value={kit.qrUri}
          label="应急恢复码二维码"
          testId="vault-recovery-qr"
          size={144}
        />

        <div className="min-w-0 flex-1 space-y-2.5">
          <div className="space-y-1">
            <span className="block text-[11px] font-medium text-sf-muted">
              256-bit 应急恢复码（SFVK）
            </span>
            <code
              data-testid="vault-recovery-key-display"
              className="block break-all rounded-lg border border-[var(--sf-border)] bg-sf-surface px-2.5 py-2 font-mono text-[11.5px] leading-relaxed text-sf-text select-all"
            >
              {kit.recoveryKey}
            </code>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <SpacefoldButton
              variant="secondary"
              size="xs"
              icon="holoCopy"
              onClick={() => void onCopySecret(kit.recoveryKey, '应急恢复码')}
            >
              一键复制恢复码
            </SpacefoldButton>
            <SpacefoldButton
              variant="secondary"
              size="xs"
              onClick={() =>
                downloadEmergencyKitTxt({
                  recoveryKey: kit.recoveryKey,
                  qrUri: kit.qrUri,
                  vaultId,
                  keyEpoch,
                  createdAt: kit.createdAt,
                })
              }
            >
              下载 .txt 急救包
            </SpacefoldButton>
          </div>
        </div>
      </div>
    </div>
  );
}
