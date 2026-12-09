import { isIP } from 'node:net';

const SSH_USERNAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const ALLOWED_EXTERNAL_PROTOCOLS = new Set(['http:', 'https:', 'rustdesk:', 'slack:']);

/**
 * Strictly validates an IPv4 or IPv6 literal.
 * Rejects whitespace, hostnames, leading dashes, or embedded metacharacters.
 */
export function isValidIpAddress(value: string): boolean {
  if (value.length === 0 || value.length > 64) {
    return false;
  }
  if (value !== value.trim()) {
    return false;
  }
  if (value.startsWith('-') || value.includes('%') || /\s/.test(value)) {
    return false;
  }
  return isIP(value) !== 0;
}

/**
 * Formats an IP address for URLs (wrapping IPv6 literals in brackets).
 */
export function formatIpForUrl(ip: string): string {
  return isIP(ip) === 6 ? `[${ip}]` : ip;
}

/**
 * Strictly validates an SSH username (no leading dash, shell metacharacters, or spaces).
 */
export function isValidSshUsername(username: string): boolean {
  return SSH_USERNAME_RE.test(username);
}

/**
 * Normalizes a URL path for local/remote HTTP port presets.
 * Rejects control characters or protocol-relative redirects ("//evil").
 */
export function normalizeHttpPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0) {
    return '';
  }
  if (/[\r\n\0]/.test(trimmed)) {
    throw new Error('Path contains invalid control characters');
  }
  const withLeadingSlash = trimmed.startsWith('/') ? trimmed : `/${trimmed}`;
  if (withLeadingSlash.startsWith('//')) {
    throw new Error('Protocol-relative path is not allowed');
  }
  return withLeadingSlash;
}

/**
 * Validates an external URL against the safe protocol allowlist.
 */
export function validateExternalUrl(rawUrl: string): { ok: true; url: string } | { ok: false; message: string } {
  const trimmed = rawUrl.trim();
  if (trimmed.length === 0 || trimmed.length > 4096) {
    return { ok: false, message: 'URL 长度不合法' };
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, message: 'URL 格式无效' };
  }
  if (!ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol)) {
    return { ok: false, message: `不允许打开协议: ${parsed.protocol}` };
  }
  return { ok: true, url: parsed.toString() };
}

/**
 * Single-quotes a string safely for POSIX sh.
 */
export function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * Escapes a string safely for inclusion inside an AppleScript double-quoted string literal.
 * Strips CR, LF, and NUL characters so line breaks can never break out of the literal.
 */
export function escapeAppleScriptString(value: string): string {
  return value
    .replace(/[\r\n\0]/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"');
}
