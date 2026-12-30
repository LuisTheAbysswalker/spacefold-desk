import { memo, useCallback, useState, type ReactElement } from 'react';
import {
  DEFAULT_SLACK_AGY_EFFORT,
  DEFAULT_SLACK_AGY_MODEL,
  type SlackSyncHours,
} from '../../../shared/constants';
import type {
  DeskPreferences,
  DesktopUpdateStatus,
  MacKeepAwakeInput,
  MacPrivacyPane,
  MacSystemStatus,
  MobileCompanionStatus,
  MobilePairingResult,
  RustDeskAccessConfig,
  RustDeskStatus,
  SlackAgyConfigInput,
  SlackDoctorResult,
  SlackListenerState,
  SlackPreferencesPatch,
  TailscaleDaemonInfo,
  TailscaleState,
  ThemeMode,
  UiAppearancePatch,
  UpdateRustDeskAccessConfigInput,
  UpdateRustDeskAccessConfigResult,
} from '../../../shared/types';
import {
  CosmicIcon,
  ShortcutKeys,
  SpacefoldButton,
  SpacefoldModal,
  type CosmicGlyph,
} from '../../components/ui';
import { assertNever, type AsyncState } from '../../lib/exhaustive';
import { GeneralSettingsSection } from './sections/GeneralSettingsSection';
import { MobileCompanionSettingsSection } from './sections/MobileCompanionSettingsSection';
import { NetworkSettingsSection } from './sections/NetworkSettingsSection';
import { RemoteSettingsSection } from './sections/RemoteSettingsSection';
import { SlackSettingsSection } from './sections/SlackSettingsSection';

export type SettingsSection = 'general' | 'network' | 'remote' | 'mobile' | 'slack';

export interface SettingsViewProps {
  readonly preferences: DeskPreferences;
  readonly tailscaleState: TailscaleState | { readonly status: 'loading' };
  readonly daemonInfo: TailscaleDaemonInfo | null;
  readonly rustDeskStatus: RustDeskStatus | null;
  readonly rustDeskAccessConfig?: RustDeskAccessConfig | null;
  readonly slackListenerState: SlackListenerState;
  readonly localImConnected?: boolean;
  readonly localImUrl?: string;
  readonly startingLocalIm?: boolean;
  readonly slackDoctorState?: AsyncState<SlackDoctorResult> | { readonly status: 'idle' };
  readonly slackDoctorCheckedAt?: number | null;
  readonly activeSection?: SettingsSection;
  readonly onChangeSection?: (section: SettingsSection) => void;
  readonly busyDaemonAction: boolean;
  readonly busyRustDeskAction: boolean;
  readonly busyRustDeskAccessConfig?: boolean;
  readonly onChangeTheme: (theme: ThemeMode) => Promise<void>;
  readonly onUpdateAppearance?: (patch: UiAppearancePatch) => Promise<void>;
  readonly onChangeSshFontSize?: (size: number) => Promise<void>;
  readonly onSetVaultQuickAccessShortcut?: (shortcut: string) => Promise<void>;
  readonly onRefreshAll: () => Promise<void>;
  readonly onInstallEmbeddedDaemon: () => Promise<void>;
  readonly onUninstallEmbeddedDaemon: () => Promise<void>;
  readonly onStartTailscaleLogin: () => Promise<void>;
  readonly onSetTailscaleConnected: (connected: boolean) => Promise<void>;
  readonly onInstallEmbeddedRustDeskHost: () => Promise<void>;
  readonly onRestartRustDeskHost: () => Promise<void>;
  readonly onUninstallEmbeddedRustDeskHost: () => Promise<void>;
  readonly onUpdateRustDeskAccessConfig?: (
    input: UpdateRustDeskAccessConfigInput,
  ) => Promise<UpdateRustDeskAccessConfigResult>;
  readonly onOpenMacPrivacySettings: (pane: MacPrivacyPane) => Promise<void>;
  readonly onRevealRustDeskHostInFinder?: () => Promise<void>;
  readonly onRunSlackDoctor: () => Promise<SlackDoctorResult>;
  readonly onStartLocalIm?: () => Promise<void>;
  readonly onRestartSlackListener?: () => Promise<void>;
  readonly onChangeSlackSyncHours?: (hours: SlackSyncHours) => Promise<void>;
  readonly onChangeSlackAgyConfig?: (input: SlackAgyConfigInput) => Promise<void>;
  readonly onUpdateSlackSettings?: (patch: SlackPreferencesPatch) => Promise<void>;
  readonly mobileCompanionStatus?: MobileCompanionStatus | null;
  readonly macSystemStatus?: MacSystemStatus | null;
  readonly macSystemError?: string | null;
  readonly busyKeepAwake?: boolean;
  readonly busyWakeDisplay?: boolean;
  readonly onSetMobileCompanionEnabled?: (enabled: boolean) => Promise<void>;
  readonly onCreateMobilePairingSession?: () => Promise<MobilePairingResult | null>;
  readonly onRevokeMobileDevice?: (deviceId: string) => Promise<void>;
  readonly onRevokeAllMobileDevices?: () => Promise<void>;
  readonly onCopyMobilePairingCode?: (code: string) => Promise<void>;
  readonly onSetMacKeepAwake?: (input: MacKeepAwakeInput) => Promise<void>;
  readonly onWakeMacDisplay?: () => Promise<void>;
  readonly onRefreshMacSystemStatus?: () => Promise<void>;
  readonly desktopUpdateStatus?: DesktopUpdateStatus | null;
  readonly onCheckDesktopUpdates?: () => Promise<void>;
  readonly onInstallDesktopUpdate?: () => Promise<void>;
  readonly onCancelDesktopUpdate?: () => Promise<void>;
  readonly onSetDesktopUpdateFeedUrl?: (feedUrl: string) => Promise<void>;
  readonly onOpenExternalUrl?: (url: string) => Promise<void>;
}

interface SectionMeta {
  readonly id: SettingsSection;
  readonly label: string;
  readonly subtitle: string;
  readonly glyph: CosmicGlyph;
}

const SECTION_META: Readonly<Record<SettingsSection, SectionMeta>> = {
  general: { id: 'general', label: '外观与通用', subtitle: '主题 · 字号 · 应用更新', glyph: 'eclipseTheme' },
  network: { id: 'network', label: 'Tailnet 网络', subtitle: 'utun 守护 · 登录状态', glyph: 'daemonShield' },
  remote: { id: 'remote', label: '远程桌面核心', subtitle: 'RustDesk :21118 · 权限', glyph: 'portalDisplay' },
  mobile: { id: 'mobile', label: '手机联机', subtitle: '伴侣配对 · ⌘⇧D · 防休眠', glyph: 'deviceMobile' },
  slack: { id: 'slack', label: 'Slack 与 AGY', subtitle: 'local-im-agent 托管 · AGY · 自检', glyph: 'slackInbox' },
};

const SECTION_ORDER: readonly SettingsSection[] = ['general', 'network', 'remote', 'mobile', 'slack'];

function healthDotClass(
  section: SettingsSection,
  tailscaleState: SettingsViewProps['tailscaleState'],
  rustDeskStatus: RustDeskStatus | null,
  slackListenerState: SlackListenerState,
  mobileCompanionStatus: MobileCompanionStatus | null | undefined,
  desktopUpdateStatus: DesktopUpdateStatus | null | undefined,
): string | null {
  switch (section) {
    case 'general':
      return desktopUpdateStatus?.updateAvailable ? 'bg-sf-amber' : null;
    case 'network':
      if (tailscaleState.status === 'ready') return 'bg-sf-emerald';
      if (tailscaleState.status === 'error' || tailscaleState.status === 'not_installed') {
        return 'bg-sf-crimson';
      }
      return 'bg-sf-amber';
    case 'remote':
      return rustDeskStatus?.port21118Listening &&
        rustDeskStatus.screenRecordingGranted === true &&
        rustDeskStatus.accessibilityGranted === true
        ? 'bg-sf-emerald'
        : 'bg-sf-amber';
    case 'mobile':
      if (!mobileCompanionStatus || !mobileCompanionStatus.enabled) {
        return 'bg-sf-muted';
      }
      if (mobileCompanionStatus.running && mobileCompanionStatus.pairedDevices.length > 0) {
        return 'bg-sf-emerald';
      }
      return 'bg-sf-amber';
    case 'slack':
      if (slackListenerState.status === 'connected') return 'bg-sf-emerald';
      if (slackListenerState.status === 'error') return 'bg-sf-crimson';
      return 'bg-sf-amber';
    default:
      return assertNever(section, 'Unhandled SettingsSection');
  }
}

function resolveTabTitle(
  sec: SectionMeta,
  mobileCompanionStatus: MobileCompanionStatus | null | undefined,
): string {
  if (sec.id !== 'mobile') {
    return sec.subtitle;
  }
  if (!mobileCompanionStatus || !mobileCompanionStatus.enabled) {
    return `${sec.subtitle} · 未开启`;
  }
  if (mobileCompanionStatus.running) {
    return `${sec.subtitle} · 已配对 ${mobileCompanionStatus.pairedDevices.length} 台`;
  }
  return `${sec.subtitle} · 等待 Tailnet`;
}

export const SettingsView = memo(function SettingsView(props: SettingsViewProps): ReactElement {
  const [localSection, setLocalSection] = useState<SettingsSection>(props.activeSection ?? 'general');
  const [refreshing, setRefreshing] = useState<boolean>(false);
  const [confirmUninstallRdOpen, setConfirmUninstallRdOpen] = useState<boolean>(false);

  const currentSection: SettingsSection = props.activeSection ?? localSection;
  const activeSectionMeta = SECTION_META[currentSection];

  const { onChangeSection } = props;
  const selectSection = useCallback(
    (next: SettingsSection): void => {
      setLocalSection(next);
      onChangeSection?.(next);
    },
    [onChangeSection],
  );

  const handleOpenMobileSettings = useCallback((): void => {
    selectSection('mobile');
  }, [selectSection]);

  const handleRefresh = async (): Promise<void> => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      await props.onRefreshAll();
    } finally {
      setRefreshing(false);
    }
  };

  const renderSectionContent = (): ReactElement => {
    switch (currentSection) {
      case 'general':
        return (
          <GeneralSettingsSection
            theme={props.preferences.theme}
            darkPreset={props.preferences.darkPreset}
            darkBgColor={props.preferences.darkBgColor}
            darkFgColor={props.preferences.darkFgColor}
            uiFontFamily={props.preferences.uiFontFamily}
            uiZoomFactor={props.preferences.uiZoomFactor}
            sshFontSize={props.preferences.sshFontSize}
            trayShortcut={props.preferences.trayShortcut}
            sendClipboardShortcut={props.preferences.sendClipboardShortcut}
            vaultQuickAccessShortcut={props.preferences.vaultQuickAccessShortcut}
            onChangeTheme={props.onChangeTheme}
            onUpdateAppearance={props.onUpdateAppearance}
            onChangeSshFontSize={props.onChangeSshFontSize}
            onSetVaultQuickAccessShortcut={props.onSetVaultQuickAccessShortcut}
            desktopUpdateStatus={props.desktopUpdateStatus}
            onCheckDesktopUpdates={props.onCheckDesktopUpdates}
            onInstallDesktopUpdate={props.onInstallDesktopUpdate}
            onCancelDesktopUpdate={props.onCancelDesktopUpdate}
            onSetDesktopUpdateFeedUrl={props.onSetDesktopUpdateFeedUrl}
            onOpenExternalUrl={props.onOpenExternalUrl}
          />
        );
      case 'network':
        return (
          <NetworkSettingsSection
            tailscaleState={props.tailscaleState}
            daemonInfo={props.daemonInfo}
            refreshing={refreshing}
            busyDaemonAction={props.busyDaemonAction}
            onRefresh={handleRefresh}
            onInstallEmbeddedDaemon={props.onInstallEmbeddedDaemon}
            onUninstallEmbeddedDaemon={props.onUninstallEmbeddedDaemon}
            onStartTailscaleLogin={props.onStartTailscaleLogin}
            onSetTailscaleConnected={props.onSetTailscaleConnected}
          />
        );
      case 'remote':
        return (
          <RemoteSettingsSection
            rustDeskStatus={props.rustDeskStatus}
            rustDeskAccessConfig={props.rustDeskAccessConfig}
            tailscaleState={props.tailscaleState}
            refreshing={refreshing}
            busyRustDeskAction={props.busyRustDeskAction}
            busyRustDeskAccessConfig={props.busyRustDeskAccessConfig}
            onRefresh={handleRefresh}
            onInstallEmbeddedRustDeskHost={props.onInstallEmbeddedRustDeskHost}
            onRestartRustDeskHost={props.onRestartRustDeskHost}
            onRequestUninstallEmbeddedRustDeskHost={() => setConfirmUninstallRdOpen(true)}
            onUpdateRustDeskAccessConfig={props.onUpdateRustDeskAccessConfig}
            onOpenMacPrivacySettings={props.onOpenMacPrivacySettings}
            onRevealRustDeskHostInFinder={props.onRevealRustDeskHostInFinder}
          />
        );
      case 'mobile':
        return (
          <MobileCompanionSettingsSection
            mobileCompanionStatus={props.mobileCompanionStatus}
            sendClipboardShortcut={props.preferences.sendClipboardShortcut}
            macSystemStatus={props.macSystemStatus}
            macSystemError={props.macSystemError}
            busyKeepAwake={props.busyKeepAwake}
            busyWakeDisplay={props.busyWakeDisplay}
            onSetMobileCompanionEnabled={props.onSetMobileCompanionEnabled}
            onCreateMobilePairingSession={props.onCreateMobilePairingSession}
            onRevokeMobileDevice={props.onRevokeMobileDevice}
            onRevokeAllMobileDevices={props.onRevokeAllMobileDevices}
            onCopyMobilePairingCode={props.onCopyMobilePairingCode}
            onSetMacKeepAwake={props.onSetMacKeepAwake}
            onWakeMacDisplay={props.onWakeMacDisplay}
            onRefreshMacSystemStatus={props.onRefreshMacSystemStatus}
            onOpenMacPrivacySettings={props.onOpenMacPrivacySettings}
          />
        );
      case 'slack':
        return (
          <SlackSettingsSection
            slackSyncHours={props.preferences.slackSyncHours}
            slackAgyModel={props.preferences.slackAgyModel ?? DEFAULT_SLACK_AGY_MODEL}
            slackAgyEffort={props.preferences.slackAgyEffort ?? DEFAULT_SLACK_AGY_EFFORT}
            slackAgyStylePrompt={props.preferences.slackAgyStylePrompt ?? ''}
            slackMutedChannelIds={props.preferences.slackMutedChannelIds ?? []}
            slackMutedChannelNames={props.preferences.slackMutedChannelNames ?? {}}
            slackMutedBotIds={props.preferences.slackMutedBotIds ?? []}
            slackAllowedBotIds={props.preferences.slackAllowedBotIds ?? []}
            slackNotifyDmOnly={props.preferences.slackNotifyDmOnly ?? false}
            slackDndStart={props.preferences.slackDndStart ?? ''}
            slackDndEnd={props.preferences.slackDndEnd ?? ''}
            slackListenerState={props.slackListenerState}
            localImConnected={props.localImConnected}
            localImUrl={props.localImUrl ?? props.preferences.localImUrl}
            startingLocalIm={props.startingLocalIm}
            slackDoctorState={props.slackDoctorState}
            slackDoctorCheckedAt={props.slackDoctorCheckedAt}
            onRunSlackDoctor={props.onRunSlackDoctor}
            onStartLocalIm={props.onStartLocalIm}
            onRestartSlackListener={props.onRestartSlackListener}
            onOpenExternalUrl={props.onOpenExternalUrl}
            onChangeSlackSyncHours={props.onChangeSlackSyncHours}
            onChangeSlackAgyConfig={props.onChangeSlackAgyConfig}
            onUpdateSlackSettings={props.onUpdateSlackSettings}
            onOpenMobileSettings={handleOpenMobileSettings}
          />
        );
      default:
        return assertNever(currentSection, 'Unhandled SettingsSection');
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col overflow-hidden">
      {/* Top Horizontal Module Tab Bar (avoids double-sidebar clutter) */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--sf-border-subtle)] bg-[var(--sf-topbar)] px-5 py-2.5 backdrop-blur-md">
        <div
          role="tablist"
          aria-label="系统设置模块"
          className="flex items-center gap-1.5 overflow-x-auto"
        >
          {SECTION_ORDER.map((secId) => {
            const sec = SECTION_META[secId];
            const active = currentSection === sec.id;
            const dotClass = healthDotClass(
              sec.id,
              props.tailscaleState,
              props.rustDeskStatus,
              props.slackListenerState,
              props.mobileCompanionStatus,
              props.desktopUpdateStatus,
            );
            const mobilePairedCount =
              sec.id === 'mobile' && props.mobileCompanionStatus?.enabled
                ? props.mobileCompanionStatus.pairedDevices.length
                : null;
            return (
              <button
                key={sec.id}
                type="button"
                role="tab"
                aria-selected={active}
                title={resolveTabTitle(sec, props.mobileCompanionStatus)}
                onClick={() => selectSection(sec.id)}
                className={`inline-flex shrink-0 items-center gap-2 rounded-lg border px-3 py-1.5 text-xs font-medium transition-all duration-150 ${
                  active
                    ? 'border-[var(--sf-border-strong)] bg-sf-accent-soft text-sf-text shadow-[inset_0_1px_0_rgba(255,255,255,0.06)]'
                    : 'border-transparent text-sf-muted hover:bg-sf-recessed hover:text-sf-text'
                }`}
              >
                <CosmicIcon
                  glyph={sec.glyph}
                  size={14}
                  className={`shrink-0 ${active ? 'text-sf-text' : 'text-sf-muted'}`}
                />
                <span>{sec.label}</span>
                {mobilePairedCount !== null && mobilePairedCount > 0 ? (
                  <span
                    data-testid="settings-mobile-paired-count"
                    className="rounded-full bg-sf-recessed px-1.5 py-0.5 text-[10px] leading-none text-sf-muted sf-tabular"
                  >
                    {mobilePairedCount}
                  </span>
                ) : null}
                {dotClass ? (
                  <span aria-hidden="true" className={`h-1.5 w-1.5 shrink-0 rounded-full ${dotClass}`} />
                ) : null}
              </button>
            );
          })}
        </div>

        <div className="flex shrink-0 items-center gap-2.5">
          <span className="hidden text-[11px] text-sf-muted lg:inline">
            <ShortcutKeys
              shortcut={activeSectionMeta.subtitle}
              formatted
              className="font-normal"
            />
          </span>
          <SpacefoldButton
            variant="secondary"
            size="sm"
            icon="orbitalSync"
            loading={refreshing}
            onClick={() => void handleRefresh()}
          >
            刷新状态
          </SpacefoldButton>
        </div>
      </div>

      {/* Centered Single-Column Focused Module Content */}
      <div className="flex-1 overflow-y-auto px-6 py-5">
        <div className="mx-auto max-w-4xl pb-6">{renderSectionContent()}</div>
      </div>

      {/* Confirmation dialog before uninstalling embedded RustDesk core */}
      {confirmUninstallRdOpen ? (
        <SpacefoldModal
          title="确认卸载 Spacefold 内置远控核心？"
          subtitle="将移除 SpacefoldHost.app 及其 LaunchDaemon / LaunchAgent"
          busy={props.busyRustDeskAction}
          onClose={() => {
            if (!props.busyRustDeskAction) setConfirmUninstallRdOpen(false);
          }}
          maxWidthClass="max-w-md"
          footer={
            <>
              <SpacefoldButton
                variant="ghost"
                size="sm"
                disabled={props.busyRustDeskAction}
                onClick={() => setConfirmUninstallRdOpen(false)}
              >
                取消
              </SpacefoldButton>
              <SpacefoldButton
                variant="danger"
                size="sm"
                icon="trash"
                loading={props.busyRustDeskAction}
                onClick={() => {
                  void props.onUninstallEmbeddedRustDeskHost().finally(() => {
                    setConfirmUninstallRdOpen(false);
                  });
                }}
              >
                确认卸载
              </SpacefoldButton>
            </>
          }
        >
          <div className="space-y-2.5 text-xs leading-relaxed text-sf-muted">
            <p className="text-sf-text">
              此操作需要管理员提权，卸载后将立即停止本机 <code className="font-mono">:21118</code>{' '}
              远程桌面被控监听服务。
            </p>
            <p>卸载后可随时重新点击「安装内置远控核心」恢复本机被控能力。</p>
          </div>
        </SpacefoldModal>
      ) : null}
    </div>
  );
});
