import { useCallback, useEffect, useState, type Dispatch, type RefObject, type SetStateAction } from 'react';
import type { LocalImServiceStatus, LocalImStatus } from '../../../shared/local-im-types';
import type { SpacefoldDeskApi } from '../../../shared/types';
import type { StatusTone } from '../../components/ui';
import { getErrorMessage } from '../../lib/bridge';

export interface UseImServiceLifecycleOptions {
  readonly api: SpacefoldDeskApi;
  readonly mountedRef: RefObject<boolean>;
  readonly hydrateChats: (preferredSelectChatId?: string | null) => Promise<void>;
  readonly setErrorBanner: Dispatch<SetStateAction<string | null>>;
  readonly onNotify: (message: string, tone: StatusTone) => void;
}

export function useImServiceLifecycle({
  api,
  mountedRef,
  hydrateChats,
  setErrorBanner,
  onNotify,
}: UseImServiceLifecycleOptions) {
  const [status, setStatus] = useState<LocalImStatus | null>(null);
  const [serviceStatus, setServiceStatus] = useState<LocalImServiceStatus | null>(null);
  const [serviceActionBusy, setServiceActionBusy] = useState(false);
  const [initialLoading, setInitialLoading] = useState(true);
  const [reconnecting, setReconnecting] = useState(false);

  // Initial bootstrap load
  useEffect(() => {
    let active = true;
    setInitialLoading(true);
    void api.im
      .getServiceStatus?.()
      .then((svc) => {
        if (active) {
          setServiceStatus(svc);
        }
      })
      .catch(() => undefined);
    void api.im
      .getStatus()
      .then(async (initialStatus) => {
        if (!active) return;
        setStatus(initialStatus);
        if (initialStatus.connected) {
          await hydrateChats();
        }
      })
      .catch((error: unknown) => {
        if (!active) return;
        setErrorBanner(getErrorMessage(error, '读取 Agent IM 状态失败'));
      })
      .finally(() => {
        if (active) {
          setInitialLoading(false);
        }
      });
    return () => {
      active = false;
    };
  }, [api.im, hydrateChats, setErrorBanner]);

  const handleReconnect = useCallback(async (): Promise<void> => {
    if (reconnecting) return;
    setReconnecting(true);
    setErrorBanner(null);
    try {
      const next = await api.im.reconnect();
      if (!mountedRef.current) return;
      setStatus(next);
      if (next.connected) {
        onNotify('已重新连接本地 Agent IM 引擎', 'emerald');
        await hydrateChats();
      } else {
        onNotify(next.error || '未能连接到 local-im-agent，请检查服务是否启动', 'amber');
      }
    } catch (error: unknown) {
      if (mountedRef.current) {
        onNotify(getErrorMessage(error, '重连 Agent IM 失败'), 'crimson');
      }
    } finally {
      if (mountedRef.current) {
        setReconnecting(false);
      }
    }
  }, [api.im, hydrateChats, mountedRef, onNotify, reconnecting, setErrorBanner]);

  const handlePickProjectDir = useCallback(async (): Promise<LocalImServiceStatus | null> => {
    if (!api.im.pickProjectDir) return null;
    try {
      const res = await api.im.pickProjectDir();
      if (res.canceled) {
        return null;
      }
      if (mountedRef.current) {
        setServiceStatus(res.service);
      }
      if (!res.service.projectValid && res.service.projectError) {
        onNotify(res.service.projectError, 'amber');
      } else {
        onNotify('已绑定 local-im-agent 项目目录', 'emerald');
      }
      return res.service;
    } catch (error: unknown) {
      onNotify(getErrorMessage(error, '选择项目目录失败'), 'crimson');
      return null;
    }
  }, [api.im, mountedRef, onNotify]);

  const handleStartService = useCallback(async (): Promise<void> => {
    if (!api.im.startService || serviceActionBusy) return;
    setServiceActionBusy(true);
    setErrorBanner(null);
    try {
      const res = await api.im.startService();
      if (!mountedRef.current) return;
      if (res.service) {
        setServiceStatus(res.service);
      }
      if (res.ok) {
        if (res.status) {
          setStatus(res.status);
        }
        onNotify(res.message ?? '已启动本地 Agent IM 服务', 'emerald');
        if (res.status?.connected) {
          await hydrateChats();
        }
      } else {
        setErrorBanner(res.message);
        onNotify(res.message, 'crimson');
      }
    } catch (error: unknown) {
      const msg = getErrorMessage(error, '启动本地 Agent IM 服务失败');
      if (mountedRef.current) {
        setErrorBanner(msg);
      }
      onNotify(msg, 'crimson');
    } finally {
      if (mountedRef.current) {
        setServiceActionBusy(false);
      }
    }
  }, [api.im, hydrateChats, mountedRef, onNotify, serviceActionBusy, setErrorBanner]);

  const handlePickAndStartService = useCallback(async (): Promise<void> => {
    const picked = await handlePickProjectDir();
    if (!picked || !picked.projectValid) {
      return;
    }
    await handleStartService();
  }, [handlePickProjectDir, handleStartService]);

  return {
    status,
    setStatus,
    serviceStatus,
    setServiceStatus,
    serviceActionBusy,
    initialLoading,
    reconnecting,
    handleReconnect,
    handlePickProjectDir,
    handleStartService,
    handlePickAndStartService,
  };
}
