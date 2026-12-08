import { useEffect, useState, type ReactElement } from 'react';
import {
  DEFAULT_DESKTOP_UPDATE_FEED_URL,
  type DesktopUpdateStatus,
  type ThemeMode,
} from '../../../../shared/types';
import {
  CosmicIcon,
  GlassCard,
  SpacefoldButton,
  SpacefoldOrb,
  SpacefoldProgressBar,
  StatusPill,
} from '../../../components/ui';
import { formatRelativeTime } from '../../../lib/bridge';

export interface GeneralSettingsSectionProps {
  readonly theme: ThemeMode;
  readonly sshFontSize: number;
  readonly onChangeTheme: (theme: ThemeMode) => Promise<void>;
  readonly onChangeSshFontSize?: (size: number) => Promise<void>;
  readonly desktopUpdateStatus?: DesktopUpdateStatus | null;
  readonly onCheckDesktopUpdates?: () => Promise<void>;
  readonly onInstallDesktopUpdate?: () => Promise<void>;
  readonly onCancelDesktopUpdate?: () => Promise<void>;
  readonly onSetDesktopUpdateFeedUrl?: (feedUrl: string) => Promise<void>;
  readonly onOpenExternalUrl?: (url: string) => Promise<void>;
}

const THEME_OPTIONS: readonly {
  readonly id: ThemeMode;
  readonly label: string;
  readonly desc: string;
}[] = [
  { id: 'dark', label: '深空暗夜', desc: '液态黑曜磨砂 + 3D 银白虫洞' },
  { id: 'light', label: '星昼浅色', desc: '通透瓷白磨砂 + 水墨黑曜奇点' },
  { id: 'system', label: '跟随系统', desc: '随 macOS 外观自动实时过渡' },
];

function formatBytesCompact(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes) || bytes <= 0) {
    return '';
  }
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function GeneralSettingsSection({
  theme,
  sshFontSize,
  onChangeTheme,
  onChangeSshFontSize,
  desktopUpdateStatus,
  onCheckDesktopUpdates,
  onInstallDesktopUpdate,
  onCancelDesktopUpdate,
  onSetDesktopUpdateFeedUrl,
  onOpenExternalUrl,
}: GeneralSettingsSectionProps): ReactElement {
  const [feedEditorOpen, setFeedEditorOpen] = useState(false);
  const [feedDraft, setFeedDraft] = useState(desktopUpdateStatus?.customFeedUrl ?? '');
  const [savingFeed, setSavingFeed] = useState(false);

  const currentCustomFeed = desktopUpdateStatus?.customFeedUrl ?? '';
  useEffect(() => {
    setFeedDraft(currentCustomFeed);
  }, [currentCustomFeed]);

  const phase = desktopUpdateStatus?.phase ?? 'idle';
  const isChecking = phase === 'checking';
  const isDownloading = phase === 'downloading';
  const isVerifying = phase === 'verifying';
  const isInstalling = phase === 'installing';
  const isBusyUpdating = isChecking || isDownloading || isVerifying || isInstalling;

  const statusTone =
    phase === 'available'
      ? 'amber'
      : phase === 'up_to_date'
        ? 'emerald'
        : phase === 'error'
          ? 'crimson'
          : 'neutral';

  const statusLabel =
    phase === 'checking'
      ? '检查中'
      : phase === 'available'
        ? `新版本 v${desktopUpdateStatus?.latestVersion ?? ''}`
        : phase === 'up_to_date'
          ? '已是最新'
          : phase === 'downloading'
            ? desktopUpdateStatus?.percent !== null && desktopUpdateStatus?.percent !== undefined
              ? `下载中 ${desktopUpdateStatus.percent}%`
              : '下载中'
            : phase === 'verifying'
              ? '校验验签中'
              : phase === 'installing'
                ? '安装重启中'
                : phase === 'error'
                  ? '检查失败'
                  : '未检查';

  const handleSaveFeed = async (nextUrl: string): Promise<void> => {
    if (!onSetDesktopUpdateFeedUrl || savingFeed) return;
    setSavingFeed(true);
    try {
      await onSetDesktopUpdateFeedUrl(nextUrl);
      if (nextUrl.trim().length === 0) {
        setFeedDraft('');
      }
    } finally {
      setSavingFeed(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Appearance Theme Card */}
      <GlassCard
        variant="surface"
        padding="md"
        header={
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <CosmicIcon glyph="eclipseTheme" size={16} />
              <h2 className="text-xs font-semibold text-sf-text">外观与主题</h2>
            </div>
            <span className="text-[11px] text-sf-muted">
              与 Spacefold 移动端 100% 同源 3D 虫洞双色美学
            </span>
          </div>
        }
      >
        <div
          className="grid grid-cols-1 gap-2.5 sm:grid-cols-3"
          role="radiogroup"
          aria-label="外观主题选择"
        >
          {THEME_OPTIONS.map((option) => {
            const selected = theme === option.id;
            return (
              <button
                key={option.id}
                type="button"
                role="radio"
                aria-checked={selected}
                onClick={() => void onChangeTheme(option.id)}
                className={`flex flex-col items-start rounded-xl border p-3.5 text-left transition-all duration-150 ${
                  selected
                    ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text shadow-[inset_0_1px_0_rgba(255,255,255,0.08)]'
                    : 'border-[var(--sf-border-subtle)] bg-sf-recessed text-sf-text/85 hover:border-[var(--sf-border)] hover:bg-sf-accent-soft'
                }`}
              >
                <div className="flex w-full items-center justify-between gap-2">
                  <span className="text-xs font-semibold">{option.label}</span>
                  {selected ? (
                    <span aria-hidden="true" className="h-2 w-2 rounded-full bg-sf-accent" />
                  ) : null}
                </div>
                <span className="mt-1 text-[11px] text-sf-muted">{option.desc}</span>
              </button>
            );
          })}
        </div>
      </GlassCard>

      {/* Terminal Typography & Defaults Card */}
      <GlassCard
        variant="surface"
        padding="md"
        header={
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <CosmicIcon glyph="cosmicTerminal" size={16} />
              <h2 className="text-xs font-semibold text-sf-text">SSH 终端偏好</h2>
            </div>
            <span className="font-mono text-[11px] text-sf-muted sf-tabular">
              当前 {sshFontSize}px
            </span>
          </div>
        }
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <p className="text-xs font-medium text-sf-text">终端默认字体大小</p>
            <p className="mt-0.5 text-[11px] text-sf-muted">
              适用于内置 xterm.js PTY 终端会话（范围 10px–24px），也可在终端顶部栏实时微调。
            </p>
          </div>
          <div className="flex items-center gap-1.5">
            <SpacefoldButton
              variant="secondary"
              size="xs"
              disabled={!onChangeSshFontSize || sshFontSize <= 10}
              aria-label="减小默认终端字号"
              onClick={() => void onChangeSshFontSize?.(Math.max(10, sshFontSize - 1))}
            >
              A-
            </SpacefoldButton>
            <span className="min-w-[42px] text-center font-mono text-xs font-semibold text-sf-text sf-tabular">
              {sshFontSize}px
            </span>
            <SpacefoldButton
              variant="secondary"
              size="xs"
              disabled={!onChangeSshFontSize || sshFontSize >= 24}
              aria-label="增大默认终端字号"
              onClick={() => void onChangeSshFontSize?.(Math.min(24, sshFontSize + 1))}
            >
              A+
            </SpacefoldButton>
          </div>
        </div>
      </GlassCard>

      {/* Desktop Self-Updater Card (GitHub Releases + Incremental App Patch) */}
      <GlassCard
        variant="surface"
        padding="md"
        header={
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <CosmicIcon glyph="orbitalSync" size={16} />
              <h2 className="text-xs font-semibold text-sf-text">应用更新（GitHub Releases）</h2>
            </div>
            <StatusPill tone={statusTone} indicator={isBusyUpdating ? 'pulse' : 'dot'}>
              {statusLabel}
            </StatusPill>
          </div>
        }
      >
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0 space-y-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-semibold text-sf-text font-mono">
                  当前版本 v{desktopUpdateStatus?.currentVersion ?? '0.1.0'}
                </span>
                {desktopUpdateStatus?.updateAvailable && desktopUpdateStatus.selectedMode ? (
                  <span className="rounded-md border border-[var(--sf-border)] bg-sf-recessed px-1.5 py-0.5 text-[10px] font-medium text-sf-muted">
                    {desktopUpdateStatus.selectedMode === 'app_patch'
                      ? `轻量热更 · ${formatBytesCompact(desktopUpdateStatus.downloadSizeBytes)}`
                      : `完整包 · ${formatBytesCompact(desktopUpdateStatus.downloadSizeBytes)}`}
                  </span>
                ) : null}
                {desktopUpdateStatus?.checkedAt ? (
                  <span className="text-[11px] text-sf-muted">
                    上次检查：{formatRelativeTime(desktopUpdateStatus.checkedAt)}
                  </span>
                ) : null}
              </div>
              <p className="text-[11px] text-sf-muted">
                {desktopUpdateStatus?.error
                  ? desktopUpdateStatus.error
                  : desktopUpdateStatus?.message ??
                    '通过 SHA-256 校验从公开 GitHub Releases 拉取更新，支持业务层轻量增量秒更与整包升级。'}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {isDownloading ? (
                <SpacefoldButton
                  variant="secondary"
                  size="xs"
                  onClick={() => void onCancelDesktopUpdate?.()}
                >
                  取消下载
                </SpacefoldButton>
              ) : (
                <>
                  {desktopUpdateStatus?.updateAvailable ? (
                    <SpacefoldButton
                      variant="primary"
                      size="xs"
                      disabled={isBusyUpdating || !desktopUpdateStatus.isPackagedApp}
                      loading={isVerifying || isInstalling}
                      onClick={() => void onInstallDesktopUpdate?.()}
                    >
                      立即更新并重启
                    </SpacefoldButton>
                  ) : null}
                  <SpacefoldButton
                    variant="secondary"
                    size="xs"
                    disabled={isBusyUpdating}
                    loading={isChecking}
                    onClick={() => void onCheckDesktopUpdates?.()}
                  >
                    检查更新
                  </SpacefoldButton>
                </>
              )}
              {onOpenExternalUrl ? (
                <SpacefoldButton
                  variant="ghost"
                  size="xs"
                  onClick={() =>
                    void onOpenExternalUrl(
                      desktopUpdateStatus?.releasesPageUrl ??
                        'https://github.com/LuisTheAbysswalker/spacefold-desk/releases',
                    )
                  }
                >
                  发布页
                </SpacefoldButton>
              ) : null}
            </div>
          </div>

          {isDownloading || isVerifying || isInstalling ? (
            <div className="space-y-1.5">
              <SpacefoldProgressBar
                active={isVerifying || isInstalling || desktopUpdateStatus?.percent === null}
                value={
                  isDownloading &&
                  desktopUpdateStatus?.percent !== null &&
                  desktopUpdateStatus?.percent !== undefined
                    ? desktopUpdateStatus.percent / 100
                    : undefined
                }
                tone="neutral"
              />
              {isDownloading && desktopUpdateStatus?.totalBytes ? (
                <p className="text-right font-mono text-[10px] text-sf-muted sf-tabular">
                  {formatBytesCompact(desktopUpdateStatus.downloadedBytes)} /{' '}
                  {formatBytesCompact(desktopUpdateStatus.totalBytes)}
                </p>
              ) : null}
            </div>
          ) : null}

          {desktopUpdateStatus?.updateAvailable && desktopUpdateStatus.releaseNotes.trim() ? (
            <div className="rounded-xl border border-[var(--sf-border-subtle)] bg-sf-recessed px-3 py-2.5 text-[11px] leading-relaxed text-sf-text/90 whitespace-pre-wrap">
              {desktopUpdateStatus.releaseNotes.trim()}
            </div>
          ) : null}

          {desktopUpdateStatus?.updateAvailable && !desktopUpdateStatus.isPackagedApp ? (
            <p className="text-[11px] text-sf-amber">
              当前为开发运行模式，打包后的 Spacefold Desk.app 才支持自动原地替换；也可直接点右侧「发布页」下载。
            </p>
          ) : null}

          {/* Feed URL disclosure */}
          <div className="border-t border-[var(--sf-border-subtle)] pt-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="truncate font-mono text-[10.5px] text-sf-muted">
                更新源：
                {currentCustomFeed
                  ? currentCustomFeed
                  : 'GitHub Releases (Public 默认)'}
              </span>
              {onSetDesktopUpdateFeedUrl ? (
                <button
                  type="button"
                  onClick={() => setFeedEditorOpen((prev) => !prev)}
                  className="shrink-0 text-[11px] font-medium text-sf-text/80 underline-offset-2 hover:text-sf-text hover:underline"
                >
                  {feedEditorOpen ? '收起更新源' : '自定义更新源'}
                </button>
              ) : null}
            </div>

            {feedEditorOpen && onSetDesktopUpdateFeedUrl ? (
              <div className="mt-2.5 flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  aria-label="自定义桌面更新源 URL"
                  value={feedDraft}
                  onChange={(e) => setFeedDraft(e.target.value)}
                  placeholder={DEFAULT_DESKTOP_UPDATE_FEED_URL}
                  className="min-w-[220px] flex-1 rounded-lg border border-[var(--sf-border)] bg-sf-recessed px-2.5 py-1.5 font-mono text-[11px] text-sf-text placeholder:text-sf-muted/60 focus:border-[var(--sf-border-strong)] focus:outline-none"
                />
                <SpacefoldButton
                  variant="secondary"
                  size="xs"
                  loading={savingFeed}
                  disabled={savingFeed}
                  onClick={() => void handleSaveFeed(feedDraft)}
                >
                  保存
                </SpacefoldButton>
                {currentCustomFeed ? (
                  <SpacefoldButton
                    variant="ghost"
                    size="xs"
                    disabled={savingFeed}
                    onClick={() => void handleSaveFeed('')}
                  >
                    恢复默认
                  </SpacefoldButton>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      </GlassCard>

      {/* Minimal Brand Signature Footer */}
      <GlassCard
        variant="surface"
        padding="sm"
        className="flex items-center justify-between gap-3"
      >
        <div className="flex items-center gap-3 min-w-0">
          <SpacefoldOrb ambient size={34} />
          <div className="min-w-0">
            <p className="text-xs font-semibold text-sf-text tracking-tight">
              Spacefold Desk v{desktopUpdateStatus?.currentVersion ?? '0.1.0'}
            </p>
            <p className="text-[11px] text-sf-muted truncate">
              Tailnet · Embedded RustDesk Core · Embedded SSH PTY · Slack Todo Inbox · Mobile Companion
            </p>
          </div>
        </div>
        <span className="shrink-0 text-[11px] font-mono text-sf-muted/75">
          WebGL2 · Obsidian Glass
        </span>
      </GlassCard>
    </div>
  );
}
