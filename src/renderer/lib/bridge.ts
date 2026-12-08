import type {
  RustDeskEngine,
  SpacefoldDeskApi,
  TailscaleEngine,
  TailscalePeer,
} from '../../shared/types';
import { assertNever } from './exhaustive';

declare global {
  interface Window {
    spacefoldDesk?: SpacefoldDeskApi;
  }
}

export type BridgeState =
  | { readonly status: 'available'; readonly api: SpacefoldDeskApi }
  | { readonly status: 'unavailable'; readonly reason: string };

export function getBridgeState(): BridgeState {
  if (typeof window === 'undefined' || !window.spacefoldDesk) {
    return {
      status: 'unavailable',
      reason:
        '未检测到 Spacefold Desk 桌面桥接接口（window.spacefoldDesk）。请在 Electron 桌面端中启动本应用，而非纯浏览器预览。',
    };
  }
  return {
    status: 'available',
    api: window.spacefoldDesk,
  };
}

export function getErrorMessage(error: unknown, fallback = '操作失败，请稍后重试'): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  if (typeof error === 'string' && error.trim().length > 0) {
    return error;
  }
  return fallback;
}

export function formatEngineLabel(engine: TailscaleEngine): string {
  switch (engine) {
    case 'embedded-daemon':
      return 'Spacefold 内置守护';
    case 'system':
      return '系统 Tailscale';
    case 'none':
      return '未检测到引擎';
    default:
      return assertNever(engine, 'Unhandled TailscaleEngine');
  }
}

export function formatRustDeskEngineLabel(engine: RustDeskEngine): string {
  switch (engine) {
    case 'embedded-host':
      return 'Spacefold 内置核心';
    case 'system':
      return '系统 RustDesk';
    case 'none':
      return '未安装';
    default:
      return assertNever(engine, 'Unhandled RustDeskEngine');
  }
}

export type DeviceGlyphKind = 'deviceMac' | 'deviceDesktop' | 'deviceMobile' | 'deviceServer';

export function resolveDeviceGlyph(osRaw: string): DeviceGlyphKind {
  const os = osRaw.trim().toLowerCase();
  if (os.includes('mac') || os.includes('darwin')) {
    return 'deviceMac';
  }
  if (os.includes('ios') || os.includes('android') || os.includes('iphone') || os.includes('ipad')) {
    return 'deviceMobile';
  }
  if (os.includes('win')) {
    return 'deviceDesktop';
  }
  return 'deviceServer';
}

export function getPeerDisplayName(
  peer: TailscalePeer,
  alias?: string,
): { readonly primary: string; readonly secondary: string | null } {
  const cleanAlias = alias?.trim() ?? '';
  if (cleanAlias.length > 0) {
    return {
      primary: cleanAlias,
      secondary: peer.hostName,
    };
  }
  return {
    primary: peer.hostName || peer.ip,
    secondary: peer.dnsName ? peer.dnsName.replace(/\.$/, '') : null,
  };
}

export function formatRelativeTime(timestampMs: number, nowMs: number = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((nowMs - timestampMs) / 1000));
  if (diffSec < 45) {
    return '刚刚';
  }
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) {
    return `${diffMin} 分钟前`;
  }
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) {
    return `${diffHour} 小时前`;
  }
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 30) {
    return `${diffDay} 天前`;
  }
  const d = new Date(timestampMs);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${mm}-${dd}`;
}

export function formatSnoozeUntil(timestampMs: number | null): string {
  if (timestampMs === null) {
    return '已延后';
  }
  const d = new Date(timestampMs);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  if (sameDay) {
    return `延后至 ${hh}:${mm}`;
  }
  const month = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `延后至 ${month}-${day} ${hh}:${mm}`;
}

export function createClientId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}
