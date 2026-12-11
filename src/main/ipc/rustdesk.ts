import { clipboard, shell } from 'electron';
import { z } from 'zod';
import { IPC_CHANNELS } from '../../shared/ipc-channels';
import {
  MacPrivacyPaneSchema,
  UpdateRustDeskAccessConfigInputSchema,
  type ActionResult,
  type RustDeskAccessConfig,
  type RustDeskLaunchResult,
  type RustDeskStatus,
  type UpdateRustDeskAccessConfigResult,
} from '../../shared/types';
import type { MainServiceContainer } from '../bootstrap';
import { validateExternalUrl } from '../services/net-validation';
import { defaultRustDeskConfigPath } from '../services/rustdesk';
import { handleTrustedIpc } from './origin-guard';

const NonEmptyStringSchema = z.string().trim().min(1).max(256);
const ClipboardTextSchema = z.string().max(100_000);
const ExternalUrlSchema = z.string().min(1).max(4096);

export function registerRustDeskIpc(container: MainServiceContainer): void {
  handleTrustedIpc(IPC_CHANNELS.RUSTDESK_GET_STATUS, async (): Promise<RustDeskStatus> => {
    if (!container.rustDeskService) {
      return {
        engine: 'none',
        installed: false,
        embeddedBundled: false,
        embeddedDaemonInstalled: false,
        systemAppDetected: false,
        appPath: null,
        serviceRunning: false,
        port21118Listening: false,
        screenRecordingGranted: null,
        accessibilityGranted: null,
        directIpHint: '',
      };
    }
    return container.rustDeskService.getStatus();
  });

  handleTrustedIpc(
    IPC_CHANNELS.RUSTDESK_GET_ACCESS_CONFIG,
    async (): Promise<RustDeskAccessConfig> => {
      if (!container.rustDeskService) {
        return {
          directServerEnabled: false,
          ipWhitelist: [],
          configPath: defaultRustDeskConfigPath(),
          fileExists: false,
        };
      }
      return container.rustDeskService.getAccessConfig();
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.RUSTDESK_UPDATE_ACCESS_CONFIG,
    async (_ev, rawInput: unknown): Promise<UpdateRustDeskAccessConfigResult> => {
      const parsed = UpdateRustDeskAccessConfigInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        return {
          ok: false,
          message: parsed.error.issues[0]?.message ?? '远控访问配置参数无效',
        };
      }
      if (!container.rustDeskService) {
        return { ok: false, message: 'RustDesk 服务未初始化' };
      }
      return container.rustDeskService.updateAccessConfig(parsed.data);
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.RUSTDESK_LAUNCH,
    async (_ev, rawIp: unknown): Promise<RustDeskLaunchResult> => {
      const parsed = NonEmptyStringSchema.safeParse(rawIp);
      if (!parsed.success) return { ok: false, message: 'IP 参数无效' };
      if (!container.rustDeskService) return { ok: false, message: 'RustDesk 服务未初始化' };
      return container.rustDeskService.launchRemoteDesktop(parsed.data);
    },
  );

  handleTrustedIpc(IPC_CHANNELS.RUSTDESK_INSTALL_HOST, async (): Promise<ActionResult> => {
    if (!container.rustDeskService) return { ok: false, message: 'RustDesk 服务未初始化' };
    return container.rustDeskService.installEmbeddedHost();
  });

  handleTrustedIpc(IPC_CHANNELS.RUSTDESK_UNINSTALL_HOST, async (): Promise<ActionResult> => {
    if (!container.rustDeskService) return { ok: false, message: 'RustDesk 服务未初始化' };
    return container.rustDeskService.uninstallEmbeddedHost();
  });

  handleTrustedIpc(IPC_CHANNELS.RUSTDESK_RESTART_HOST, async (): Promise<ActionResult> => {
    if (!container.rustDeskService) return { ok: false, message: 'RustDesk 服务未初始化' };
    return container.rustDeskService.restartHost();
  });

  handleTrustedIpc(
    IPC_CHANNELS.RUSTDESK_OPEN_PRIVACY_SETTINGS,
    async (_ev, rawPane: unknown): Promise<ActionResult> => {
      const parsed = MacPrivacyPaneSchema.safeParse(rawPane);
      if (!parsed.success) return { ok: false, message: '隐私设置面板参数无效' };
      if (!container.rustDeskService) return { ok: false, message: 'RustDesk 服务未初始化' };
      return container.rustDeskService.openMacPrivacySettings(parsed.data);
    },
  );

  handleTrustedIpc(IPC_CHANNELS.RUSTDESK_REVEAL_HOST_APP, async (): Promise<ActionResult> => {
    if (!container.rustDeskService) return { ok: false, message: 'RustDesk 服务未初始化' };
    return container.rustDeskService.revealHostAppInFinder();
  });

  handleTrustedIpc(
    IPC_CHANNELS.OPEN_EXTERNAL_URL,
    async (_ev, rawUrl: unknown): Promise<ActionResult> => {
      const parsed = ExternalUrlSchema.safeParse(rawUrl);
      if (!parsed.success) return { ok: false, message: 'URL 参数无效' };
      const validated = validateExternalUrl(parsed.data);
      if (!validated.ok) return validated;
      try {
        await shell.openExternal(validated.url);
        return { ok: true };
      } catch (err: unknown) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : '打开外部链接失败',
        };
      }
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.COPY_TO_CLIPBOARD,
    async (_ev, rawText: unknown): Promise<ActionResult> => {
      const parsed = ClipboardTextSchema.safeParse(rawText);
      if (!parsed.success) return { ok: false, message: '剪贴板文本无效' };
      clipboard.writeText(parsed.data);
      return { ok: true };
    },
  );
}
