import { IPC_CHANNELS } from '../../shared/ipc-channels';
import {
  DesktopUpdateFeedUrlInputSchema,
  type ActionResult,
  type DesktopUpdateStatus,
} from '../../shared/types';
import type { MainServiceContainer } from '../bootstrap';
import { handleTrustedIpc } from './origin-guard';

export function registerDesktopUpdaterIpc(container: MainServiceContainer): void {
  handleTrustedIpc(
    IPC_CHANNELS.DESKTOP_UPDATE_GET_STATUS,
    async (): Promise<DesktopUpdateStatus> => {
      if (!container.desktopUpdateService) {
        throw new Error('桌面更新服务尚未初始化');
      }
      return container.desktopUpdateService.getStatus();
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.DESKTOP_UPDATE_CHECK,
    async (): Promise<DesktopUpdateStatus> => {
      if (!container.desktopUpdateService) {
        throw new Error('桌面更新服务尚未初始化');
      }
      return container.desktopUpdateService.checkForUpdates();
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.DESKTOP_UPDATE_INSTALL,
    async (): Promise<ActionResult> => {
      if (!container.desktopUpdateService) {
        return { ok: false, message: '桌面更新服务尚未初始化' };
      }
      return container.desktopUpdateService.installUpdate();
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.DESKTOP_UPDATE_CANCEL,
    async (): Promise<ActionResult> => {
      if (!container.desktopUpdateService) {
        return { ok: false, message: '桌面更新服务尚未初始化' };
      }
      return container.desktopUpdateService.cancelUpdate();
    },
  );

  handleTrustedIpc(
    IPC_CHANNELS.DESKTOP_UPDATE_SET_FEED_URL,
    async (_ev, rawFeedUrl: unknown): Promise<DesktopUpdateStatus> => {
      if (!container.desktopUpdateService) {
        throw new Error('桌面更新服务尚未初始化');
      }
      const parsed = DesktopUpdateFeedUrlInputSchema.safeParse(rawFeedUrl);
      if (!parsed.success) {
        throw new Error(parsed.error.issues[0]?.message ?? '更新源地址无效');
      }
      const updated = container.desktopUpdateService.setCustomFeedUrl(parsed.data);
      if (!updated.ok) {
        throw new Error(updated.message);
      }
      await container.preferencesStore.setDesktopUpdateFeedUrl(updated.normalizedUrl);
      return updated.status;
    },
  );
}
