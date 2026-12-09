import { app, ipcMain, type IpcMainInvokeEvent } from 'electron';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isPathInsideRoot } from '../services/safe-file-preview';

export interface TrustedIpcUrlOptions {
  /** Application root containing `dist-renderer/index.html`. */
  readonly appRoot?: string;
  /** Explicit `dist-renderer` directory override (takes precedence over `appRoot`). */
  readonly distRendererDir?: string;
  /** Explicit dev server URL override (falls back to VITE_DEV_SERVER_URL / SPACEFOLD_DEV_URL). */
  readonly devServerUrl?: string | null;
  /** Explicit packaged-app override (defaults to `app.isPackaged`). */
  readonly isPackaged?: boolean;
}

const ALLOWED_DEV_HOSTNAMES = new Set(['localhost', '127.0.0.1']);
const ALLOWED_DEV_PROTOCOLS = new Set(['http:', 'https:']);

let configuredAppRoot: string | null = null;
let configuredDevServerUrl: string | null | undefined;
let configuredIsPackaged: boolean | undefined;

/**
 * Configures process-wide trusted origin defaults during main process bootstrap.
 */
export function configureTrustedIpcOrigin(options: {
  appRoot?: string;
  devServerUrl?: string | null;
  isPackaged?: boolean;
}): void {
  if (options.appRoot !== undefined) {
    configuredAppRoot = resolve(options.appRoot);
  }
  if ('devServerUrl' in options) {
    configuredDevServerUrl = options.devServerUrl;
  }
  if ('isPackaged' in options) {
    configuredIsPackaged = options.isPackaged;
  }
}

/**
 * Parses and validates an explicitly configured local development server URL.
 * Only `http:` / `https:` on `localhost` or `127.0.0.1` (without credentials) are accepted.
 */
export function parseTrustedDevServerOrigin(rawDevUrl: string | undefined | null): string | null {
  if (typeof rawDevUrl !== 'string') {
    return null;
  }
  const trimmed = rawDevUrl.trim();
  if (trimmed.length === 0) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (!ALLOWED_DEV_PROTOCOLS.has(parsed.protocol)) {
    return null;
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return null;
  }
  if (!ALLOWED_DEV_HOSTNAMES.has(parsed.hostname.toLowerCase())) {
    return null;
  }
  return parsed.origin;
}

function tryRealpath(targetPath: string): string | null {
  try {
    return realpathSync(targetPath);
  } catch {
    return null;
  }
}

function resolveDefaultAppRoot(): string {
  if (configuredAppRoot !== null) {
    return configuredAppRoot;
  }
  return resolve(__dirname, '..');
}

function isRunningPackaged(options?: TrustedIpcUrlOptions): boolean {
  if (options && typeof options.isPackaged === 'boolean') {
    return options.isPackaged;
  }
  if (configuredIsPackaged !== undefined) {
    return configuredIsPackaged;
  }
  return Boolean(app?.isPackaged);
}

function resolveConfiguredDevServerUrl(options?: TrustedIpcUrlOptions): string | null {
  if (isRunningPackaged(options)) {
    return null;
  }
  if (options && 'devServerUrl' in options) {
    return options.devServerUrl ?? null;
  }
  if (configuredDevServerUrl !== undefined) {
    return configuredDevServerUrl;
  }
  const viteUrl = process.env.VITE_DEV_SERVER_URL?.trim();
  if (viteUrl) {
    return viteUrl;
  }
  const spacefoldUrl = process.env.SPACEFOLD_DEV_URL?.trim();
  if (spacefoldUrl) {
    return spacefoldUrl;
  }
  return null;
}

function isTrustedFileUrl(parsed: URL, distRendererDir: string): boolean {
  // Reject non-local file hosts such as file://evil.com/...
  if (parsed.hostname !== '' && parsed.hostname.toLowerCase() !== 'localhost') {
    return false;
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return false;
  }

  let candidatePath: string;
  try {
    // Strip query/hash when converting to a filesystem path
    const pathOnlyUrl = new URL(parsed.pathname, 'file://');
    candidatePath = resolve(fileURLToPath(pathOnlyUrl));
  } catch {
    return false;
  }

  const normalizedDistDir = resolve(distRendererDir);
  const expectedIndexPath = resolve(normalizedDistDir, 'index.html');

  const checkMatch = (cand: string, distDir: string, indexPath: string): boolean => {
    if (cand === distDir || !isPathInsideRoot(cand, distDir)) {
      return false;
    }
    return cand === indexPath;
  };

  // Prefer realpath checks when files exist on disk (handles macOS /var -> /private/var and defeats symlink escapes)
  const realCandidate = tryRealpath(candidatePath);
  const realDistDir = tryRealpath(normalizedDistDir);
  if (realCandidate !== null && realDistDir !== null) {
    const realIndexPath = tryRealpath(expectedIndexPath) ?? resolve(realDistDir, 'index.html');
    return checkMatch(realCandidate, realDistDir, realIndexPath);
  }

  return checkMatch(candidatePath, normalizedDistDir, expectedIndexPath);
}

/**
 * Verifies that a senderFrame or navigation URL belongs strictly to either:
 * 1. The app's bundled `file://.../dist-renderer/index.html` inside `dist-renderer`, OR
 * 2. An explicitly configured local dev server origin (`localhost` / `127.0.0.1`).
 *
 * Fails closed (`false`) on empty, malformed, cross-origin, or unexpected URLs.
 */
export function isTrustedIpcUrl(
  rawUrl: string | undefined | null,
  options?: TrustedIpcUrlOptions,
): boolean {
  if (typeof rawUrl !== 'string') {
    return false;
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0) {
    return false;
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  if (parsed.protocol === 'file:') {
    const distDir =
      options?.distRendererDir !== undefined
        ? resolve(options.distRendererDir)
        : resolve(options?.appRoot ?? resolveDefaultAppRoot(), 'dist-renderer');
    return isTrustedFileUrl(parsed, distDir);
  }

  if (ALLOWED_DEV_PROTOCOLS.has(parsed.protocol)) {
    if (parsed.username !== '' || parsed.password !== '') {
      return false;
    }
    const trustedDevOrigin = parseTrustedDevServerOrigin(resolveConfiguredDevServerUrl(options));
    if (trustedDevOrigin === null) {
      return false;
    }
    return parsed.origin === trustedDevOrigin;
  }

  return false;
}

export interface IpcEventWithSenderFrame {
  readonly senderFrame?: { readonly url?: string | null } | null;
}

/**
 * Asserts that an IPC invoke event originated from a trusted renderer frame.
 * Throws (fail-closed) when the frame is missing or untrusted.
 */
export function assertTrustedIpcEvent(
  event: IpcEventWithSenderFrame | undefined | null,
  channel: string,
  options?: TrustedIpcUrlOptions,
): void {
  const senderUrl = event?.senderFrame?.url;
  if (!isTrustedIpcUrl(senderUrl, options)) {
    throw new Error(`Rejected untrusted IPC invocation on channel "${channel}"`);
  }
}

/**
 * Registers an `ipcMain.handle` listener guarded by strict senderFrame origin verification.
 */
export function handleTrustedIpc<TArgs extends unknown[], TResult>(
  channel: string,
  handler: (event: IpcMainInvokeEvent, ...args: TArgs) => Promise<TResult> | TResult,
  options?: TrustedIpcUrlOptions,
): void {
  ipcMain.handle(channel, async (event, ...args) => {
    assertTrustedIpcEvent(event, channel, options);
    return await handler(event, ...(args as TArgs));
  });
}
