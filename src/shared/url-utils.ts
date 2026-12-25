/**
 * Returns true only for absolute `http:` or `https:` URLs parsed by the standard WHATWG URL parser.
 * Rejects `javascript:`, `data:`, `file:`, relative paths, and malformed inputs.
 */
export function isSafeHttpUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}
