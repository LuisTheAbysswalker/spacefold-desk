/**
 * Pure-TypeScript, zero-dependency, synchronous RFC 4648 Base32 & RFC 6238 TOTP implementation.
 * Runs identically in Electron Main (Node.js), Renderer (Browser/React 1s countdown), and Vitest
 * without async SubtleCrypto jitter or external npm dependencies.
 */

export type VaultTotpAlgorithm = 'SHA1' | 'SHA256' | 'SHA512';

export interface VaultTotpConfigLike {
  readonly secret: string;
  readonly issuer?: string;
  readonly account?: string;
  readonly digits?: 6 | 8;
  readonly period?: number;
  readonly algorithm?: VaultTotpAlgorithm;
}

export interface NormalizedVaultTotpConfig {
  readonly secret: string;
  readonly issuer: string;
  readonly account: string;
  readonly digits: 6 | 8;
  readonly period: number;
  readonly algorithm: VaultTotpAlgorithm;
}

export interface TotpCodeSnapshot {
  readonly code: string;
  readonly nextCode: string;
  readonly remainingSeconds: number;
  readonly period: number;
  readonly expiresAtMs: number;
  readonly counter: number;
}

export type ParseOtpAuthResult =
  | { readonly ok: true; readonly config: NormalizedVaultTotpConfig }
  | { readonly ok: false; readonly message: string };

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const BASE32_LOOKUP = new Int8Array(128).fill(-1);
for (let i = 0; i < BASE32_ALPHABET.length; i += 1) {
  BASE32_LOOKUP[BASE32_ALPHABET.charCodeAt(i)] = i;
}

const INVALID_BASE32_MOD8 = new Set([1, 3, 6]);
const MIN_SECRET_CHARS = 16;
const MAX_SECRET_CHARS = 256;
const MIN_PERIOD_SECONDS = 15;
const MAX_PERIOD_SECONDS = 120;

/**
 * Strips whitespace, hyphens, and valid trailing `=` padding, returning uppercase Base32.
 * Returns empty string if interior `=` padding is present so callers reject malformed input.
 */
export function normalizeBase32Secret(raw: string): string {
  const compact = raw.replace(/[\s-]+/g, '').toUpperCase();
  if (compact.length === 0) {
    return '';
  }
  const firstPad = compact.indexOf('=');
  if (firstPad >= 0) {
    for (let i = firstPad; i < compact.length; i += 1) {
      if (compact.charCodeAt(i) !== 61) {
        return '';
      }
    }
    return compact.slice(0, firstPad);
  }
  return compact;
}

/**
 * Encodes raw bytes as uppercase RFC 4648 Base32 without `=` padding.
 * Trailing padding bits in the final 5-bit symbol are always zero.
 */
export function encodeBase32Bytes(bytes: Uint8Array): string {
  if (bytes.length === 0) {
    return '';
  }
  let out = '';
  let bits = 0;
  let value = 0;
  for (let i = 0; i < bytes.length; i += 1) {
    value = (value << 8) | (bytes[i] ?? 0);
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += BASE32_ALPHABET[(value >>> bits) & 0x1f]!;
      value &= (1 << bits) - 1;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 0x1f]!;
  }
  return out;
}

/**
 * Strictly decodes unpadded RFC 4648 Base32 (`A-Z2-7` only) and rejects non-zero trailing
 * padding bits so single-character typos in final symbols fail closed.
 */
export function decodeBase32Strict(cleanedUppercase: string): Uint8Array | null {
  if (
    cleanedUppercase.length === 0 ||
    INVALID_BASE32_MOD8.has(cleanedUppercase.length % 8)
  ) {
    return null;
  }
  const outputLen = Math.floor((cleanedUppercase.length * 5) / 8);
  if (outputLen <= 0) {
    return null;
  }
  const bytes = new Uint8Array(outputLen);
  let bits = 0;
  let value = 0;
  let index = 0;
  for (let i = 0; i < cleanedUppercase.length; i += 1) {
    const code = cleanedUppercase.charCodeAt(i);
    if (code >= 128) {
      return null;
    }
    const digit = BASE32_LOOKUP[code] ?? -1;
    if (digit < 0) {
      return null;
    }
    value = (value << 5) | digit;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes[index] = (value >>> bits) & 0xff;
      index += 1;
      value &= (1 << bits) - 1;
    }
  }
  if (bits > 0 && value !== 0) {
    return null;
  }
  return bytes;
}

/**
 * Decodes an RFC 4648 Base32 secret into raw key bytes, returning `null` if malformed.
 */
export function decodeBase32Secret(raw: string): Uint8Array | null {
  const cleaned = normalizeBase32Secret(raw);
  if (cleaned.length === 0 || INVALID_BASE32_MOD8.has(cleaned.length % 8)) {
    return null;
  }
  const outputLen = Math.floor((cleaned.length * 5) / 8);
  if (outputLen <= 0) {
    return null;
  }
  const bytes = new Uint8Array(outputLen);
  let bits = 0;
  let value = 0;
  let index = 0;
  for (let i = 0; i < cleaned.length; i += 1) {
    const code = cleaned.charCodeAt(i);
    if (code >= 128) {
      return null;
    }
    const digit = BASE32_LOOKUP[code] ?? -1;
    if (digit < 0) {
      return null;
    }
    value = (value << 5) | digit;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes[index] = (value >>> bits) & 0xff;
      index += 1;
    }
  }
  return bytes;
}

export function isValidBase32Secret(raw: string): boolean {
  const normalized = normalizeBase32Secret(raw);
  if (normalized.length < MIN_SECRET_CHARS || normalized.length > MAX_SECRET_CHARS) {
    return false;
  }
  return decodeBase32Secret(normalized) !== null;
}

// ---------------------------------------------------------------------------
// Pure-TS SHA-1, SHA-256, SHA-512 & HMAC
// ---------------------------------------------------------------------------

function rotl32(x: number, n: number): number {
  return ((x << n) | (x >>> (32 - n))) >>> 0;
}

function rotr32(x: number, n: number): number {
  return ((x >>> n) | (x << (32 - n))) >>> 0;
}

function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function sha1(message: Uint8Array): Uint8Array {
  const msgLen = message.length;
  const totalLen = Math.ceil((msgLen + 9) / 64) * 64;
  const padded = new Uint8Array(totalLen);
  padded.set(message, 0);
  padded[msgLen] = 0x80;
  const view = new DataView(padded.buffer, padded.byteOffset, padded.byteLength);
  view.setBigUint64(totalLen - 8, BigInt(msgLen) * 8n, false);

  let h0 = 0x67452301;
  let h1 = 0xefcdab89;
  let h2 = 0x98badcfe;
  let h3 = 0x10325476;
  let h4 = 0xc3d2e1f0;
  const w = new Uint32Array(80);

  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 80; i += 1) {
      const xorVal =
        ((w[i - 3] ?? 0) ^ (w[i - 8] ?? 0) ^ (w[i - 14] ?? 0) ^ (w[i - 16] ?? 0)) >>> 0;
      w[i] = rotl32(xorVal, 1);
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;

    for (let i = 0; i < 80; i += 1) {
      let f: number;
      let k: number;
      if (i < 20) {
        f = ((b & c) | (~b & d)) >>> 0;
        k = 0x5a827999;
      } else if (i < 40) {
        f = (b ^ c ^ d) >>> 0;
        k = 0x6ed9eba1;
      } else if (i < 60) {
        f = ((b & c) | (b & d) | (c & d)) >>> 0;
        k = 0x8f1bbcdc;
      } else {
        f = (b ^ c ^ d) >>> 0;
        k = 0xca62c1d6;
      }
      const temp = (rotl32(a, 5) + f + e + k + (w[i] ?? 0)) >>> 0;
      e = d;
      d = c;
      c = rotl32(b, 30);
      b = a;
      a = temp;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
  }

  const out = new Uint8Array(20);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  return out;
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function sha256(message: Uint8Array): Uint8Array {
  const msgLen = message.length;
  const totalLen = Math.ceil((msgLen + 9) / 64) * 64;
  const padded = new Uint8Array(totalLen);
  padded.set(message, 0);
  padded[msgLen] = 0x80;
  const view = new DataView(padded.buffer, padded.byteOffset, padded.byteLength);
  view.setBigUint64(totalLen - 8, BigInt(msgLen) * 8n, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15] ?? 0;
      const w2 = w[i - 2] ?? 0;
      const s0 = (rotr32(w15, 7) ^ rotr32(w15, 18) ^ (w15 >>> 3)) >>> 0;
      const s1 = (rotr32(w2, 17) ^ rotr32(w2, 19) ^ (w2 >>> 10)) >>> 0;
      w[i] = ((w[i - 16] ?? 0) + s0 + (w[i - 7] ?? 0) + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const s1 = (rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const temp1 = (h + s1 + ch + (SHA256_K[i] ?? 0) + (w[i] ?? 0)) >>> 0;
      const s0 = (rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, h0, false);
  outView.setUint32(4, h1, false);
  outView.setUint32(8, h2, false);
  outView.setUint32(12, h3, false);
  outView.setUint32(16, h4, false);
  outView.setUint32(20, h5, false);
  outView.setUint32(24, h6, false);
  outView.setUint32(28, h7, false);
  return out;
}

const MASK64 = 0xffffffffffffffffn;

function rotr64(x: bigint, n: bigint): bigint {
  return ((x >> n) | ((x << (64n - n)) & MASK64)) & MASK64;
}

const SHA512_K: readonly bigint[] = [
  0x428a2f98d728ae22n, 0x7137449123ef65cdn, 0xb5c0fbcfec4d3b2fn, 0xe9b5dba58189dbbcn,
  0x3956c25bf348b538n, 0x59f111f1b605d019n, 0x923f82a4af194f9bn, 0xab1c5ed5da6d8118n,
  0xd807aa98a3030242n, 0x12835b0145706fben, 0x243185be4ee4b28cn, 0x550c7dc3d5ffb4e2n,
  0x72be5d74f27b896fn, 0x80deb1fe3b1696b1n, 0x9bdc06a725c71235n, 0xc19bf174cf692694n,
  0xe49b69c19ef14ad2n, 0xefbe4786384f25e3n, 0x0fc19dc68b8cd5b5n, 0x240ca1cc77ac9c65n,
  0x2de92c6f592b0275n, 0x4a7484aa6ea6e483n, 0x5cb0a9dcbd41fbd4n, 0x76f988da831153b5n,
  0x983e5152ee66dfabn, 0xa831c66d2db43210n, 0xb00327c898fb213fn, 0xbf597fc7beef0ee4n,
  0xc6e00bf33da88fc2n, 0xd5a79147930aa725n, 0x06ca6351e003826fn, 0x142929670a0e6e70n,
  0x27b70a8546d22ffcn, 0x2e1b21385c26c926n, 0x4d2c6dfc5ac42aedn, 0x53380d139d95b3dfn,
  0x650a73548baf63den, 0x766a0abb3c77b2a8n, 0x81c2c92e47edaee6n, 0x92722c851482353bn,
  0xa2bfe8a14cf10364n, 0xa81a664bbc423001n, 0xc24b8b70d0f89791n, 0xc76c51a30654be30n,
  0xd192e819d6ef5218n, 0xd69906245565a910n, 0xf40e35855771202an, 0x106aa07032bbd1b8n,
  0x19a4c116b8d2d0c8n, 0x1e376c085141ab53n, 0x2748774cdf8eeb99n, 0x34b0bcb5e19b48a8n,
  0x391c0cb3c5c95a63n, 0x4ed8aa4ae3418acbn, 0x5b9cca4f7763e373n, 0x682e6ff3d6b2b8a3n,
  0x748f82ee5defb2fcn, 0x78a5636f43172f60n, 0x84c87814a1f0ab72n, 0x8cc702081a6439ecn,
  0x90befffa23631e28n, 0xa4506cebde82bde9n, 0xbef9a3f7b2c67915n, 0xc67178f2e372532bn,
  0xca273eceea26619cn, 0xd186b8c721c0c207n, 0xeada7dd6cde0eb1en, 0xf57d4f7fee6ed178n,
  0x06f067aa72176fban, 0x0a637dc5a2c898a6n, 0x113f9804bef90daen, 0x1b710b35131c471bn,
  0x28db77f523047d84n, 0x32caab7b40c72493n, 0x3c9ebe0a15c9bebcn, 0x431d67c49c100d4cn,
  0x4cc5d4becb3e42b6n, 0x597f299cfc657e2an, 0x5fcb6fab3ad6faecn, 0x6c44198c4a475817n,
];

function sha512(message: Uint8Array): Uint8Array {
  const msgLen = message.length;
  const totalLen = Math.ceil((msgLen + 17) / 128) * 128;
  const padded = new Uint8Array(totalLen);
  padded.set(message, 0);
  padded[msgLen] = 0x80;
  const view = new DataView(padded.buffer, padded.byteOffset, padded.byteLength);
  view.setBigUint64(totalLen - 16, 0n, false);
  view.setBigUint64(totalLen - 8, BigInt(msgLen) * 8n, false);

  let h0 = 0x6a09e667f3bcc908n;
  let h1 = 0xbb67ae8584caa73bn;
  let h2 = 0x3c6ef372fe94f82bn;
  let h3 = 0xa54ff53a5f1d36f1n;
  let h4 = 0x510e527fade682d1n;
  let h5 = 0x9b05688c2b3e6c1fn;
  let h6 = 0x1f83d9abfb41bd6bn;
  let h7 = 0x5be0cd19137e2179n;
  const w: bigint[] = new Array<bigint>(80).fill(0n);

  for (let offset = 0; offset < totalLen; offset += 128) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getBigUint64(offset + i * 8, false);
    }
    for (let i = 16; i < 80; i += 1) {
      const w15 = w[i - 15] ?? 0n;
      const w2 = w[i - 2] ?? 0n;
      const s0 = rotr64(w15, 1n) ^ rotr64(w15, 8n) ^ (w15 >> 7n);
      const s1 = rotr64(w2, 19n) ^ rotr64(w2, 61n) ^ (w2 >> 6n);
      w[i] = ((w[i - 16] ?? 0n) + s0 + (w[i - 7] ?? 0n) + s1) & MASK64;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 80; i += 1) {
      const s1 = rotr64(e, 14n) ^ rotr64(e, 18n) ^ rotr64(e, 41n);
      const ch = (e & f) ^ ((~e & MASK64) & g);
      const temp1 = (h + s1 + ch + (SHA512_K[i] ?? 0n) + (w[i] ?? 0n)) & MASK64;
      const s0 = rotr64(a, 28n) ^ rotr64(a, 34n) ^ rotr64(a, 39n);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) & MASK64;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) & MASK64;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) & MASK64;
    }

    h0 = (h0 + a) & MASK64;
    h1 = (h1 + b) & MASK64;
    h2 = (h2 + c) & MASK64;
    h3 = (h3 + d) & MASK64;
    h4 = (h4 + e) & MASK64;
    h5 = (h5 + f) & MASK64;
    h6 = (h6 + g) & MASK64;
    h7 = (h7 + h) & MASK64;
  }

  const out = new Uint8Array(64);
  const outView = new DataView(out.buffer);
  outView.setBigUint64(0, h0, false);
  outView.setBigUint64(8, h1, false);
  outView.setBigUint64(16, h2, false);
  outView.setBigUint64(24, h3, false);
  outView.setBigUint64(32, h4, false);
  outView.setBigUint64(40, h5, false);
  outView.setBigUint64(48, h6, false);
  outView.setBigUint64(56, h7, false);
  return out;
}

function computeHmac(
  algorithm: VaultTotpAlgorithm,
  key: Uint8Array,
  message: Uint8Array,
): Uint8Array {
  const hashFn = algorithm === 'SHA512' ? sha512 : algorithm === 'SHA256' ? sha256 : sha1;
  const blockSize = algorithm === 'SHA512' ? 128 : 64;
  const keyBlock = new Uint8Array(blockSize);
  const effectiveKey = key.length > blockSize ? hashFn(key) : key;
  keyBlock.set(effectiveKey, 0);

  const oKeyPad = new Uint8Array(blockSize);
  const iKeyPad = new Uint8Array(blockSize);
  for (let i = 0; i < blockSize; i += 1) {
    const byte = keyBlock[i] ?? 0;
    oKeyPad[i] = byte ^ 0x5c;
    iKeyPad[i] = byte ^ 0x36;
  }

  const innerDigest = hashFn(concatBytes(iKeyPad, message));
  const result = hashFn(concatBytes(oKeyPad, innerDigest));
  keyBlock.fill(0);
  oKeyPad.fill(0);
  iKeyPad.fill(0);
  return result;
}

// ---------------------------------------------------------------------------
// RFC 6238 TOTP Generation & `otpauth://totp/...` Parser
// ---------------------------------------------------------------------------

export function generateTotpCode(
  config: VaultTotpConfigLike,
  nowMs: number = Date.now(),
): TotpCodeSnapshot {
  const period = config.period ?? 30;
  const digits = config.digits ?? 6;
  const algorithm: VaultTotpAlgorithm = config.algorithm ?? 'SHA1';

  if (!Number.isInteger(period) || period < MIN_PERIOD_SECONDS || period > MAX_PERIOD_SECONDS) {
    throw new Error(`TOTP 周期无效（须在 ${MIN_PERIOD_SECONDS}–${MAX_PERIOD_SECONDS} 秒之间）`);
  }
  if (digits !== 6 && digits !== 8) {
    throw new Error('TOTP 位数仅支持 6 位或 8 位');
  }
  const keyBytes = decodeBase32Secret(config.secret);
  if (!keyBytes) {
    throw new Error('TOTP Base32 密钥格式无效');
  }

  const epochSeconds = Math.floor(nowMs / 1000);
  const counter = Math.floor(epochSeconds / period);
  const elapsed = ((epochSeconds % period) + period) % period;
  const remainingSeconds = period - elapsed;
  const expiresAtMs = (counter + 1) * period * 1000;

  const computeForCounter = (stepCounter: number): string => {
    const counterBytes = new Uint8Array(8);
    const counterView = new DataView(counterBytes.buffer);
    counterView.setBigUint64(0, BigInt(Math.max(0, stepCounter)), false);
    const digest = computeHmac(algorithm, keyBytes, counterBytes);
    const offset = (digest[digest.length - 1] ?? 0) & 0x0f;
    const binCode =
      (((digest[offset] ?? 0) & 0x7f) << 24) |
      (((digest[offset + 1] ?? 0) & 0xff) << 16) |
      (((digest[offset + 2] ?? 0) & 0xff) << 8) |
      ((digest[offset + 3] ?? 0) & 0xff);
    const mod = digits === 8 ? 100_000_000 : 1_000_000;
    return String((binCode >>> 0) % mod).padStart(digits, '0');
  };

  try {
    const code = computeForCounter(counter);
    const nextCode = computeForCounter(counter + 1);
    return {
      code,
      nextCode,
      remainingSeconds,
      period,
      expiresAtMs,
      counter,
    };
  } finally {
    keyBytes.fill(0);
  }
}

export function formatTotpCode(code: string): string {
  const digitsOnly = code.replace(/\s+/g, '');
  if (digitsOnly.length === 6) {
    return `${digitsOnly.slice(0, 3)} ${digitsOnly.slice(3)}`;
  }
  if (digitsOnly.length === 8) {
    return `${digitsOnly.slice(0, 4)} ${digitsOnly.slice(4)}`;
  }
  return digitsOnly;
}

function parseTotpAlgorithm(raw: string | null): VaultTotpAlgorithm | null {
  if (raw === null || raw.trim().length === 0) {
    return 'SHA1';
  }
  const normalized = raw
    .trim()
    .toUpperCase()
    .replace(/^HMAC[-_]?/, '')
    .replace(/[-_]/g, '');
  if (normalized === 'SHA1') return 'SHA1';
  if (normalized === 'SHA256') return 'SHA256';
  if (normalized === 'SHA512') return 'SHA512';
  return null;
}

/**
 * Parses either an `otpauth://totp/...` URI or a raw Base32 secret string into a validated TOTP config.
 */
export function parseOtpAuthUri(rawInput: string): ParseOtpAuthResult {
  const trimmed = rawInput.trim();
  if (trimmed.length === 0) {
    return { ok: false, message: '请输入 otpauth://totp/... 链接或 Base32 密钥' };
  }

  // Raw Base32 secret path (no URI scheme)
  if (!trimmed.includes('://')) {
    const normalizedSecret = normalizeBase32Secret(trimmed);
    if (
      normalizedSecret.length < MIN_SECRET_CHARS ||
      normalizedSecret.length > MAX_SECRET_CHARS ||
      decodeBase32Secret(normalizedSecret) === null
    ) {
      return {
        ok: false,
        message: 'Base32 密钥无效（需为 16–256 位 A–Z / 2–7 字符）',
      };
    }
    return {
      ok: true,
      config: {
        secret: normalizedSecret,
        issuer: '',
        account: '',
        digits: 6,
        period: 30,
        algorithm: 'SHA1',
      },
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, message: 'otpauth URI 格式无效' };
  }

  if (parsed.protocol.toLowerCase() !== 'otpauth:') {
    return { ok: false, message: '仅支持 otpauth://totp/... 协议或原始 Base32 密钥' };
  }
  if (parsed.hostname.toLowerCase() !== 'totp') {
    return { ok: false, message: `暂不支持 otpauth://${parsed.hostname}，仅支持基于时间的 TOTP` };
  }

  const rawSecret = parsed.searchParams.get('secret') ?? '';
  const normalizedSecret = normalizeBase32Secret(rawSecret);
  if (
    normalizedSecret.length < MIN_SECRET_CHARS ||
    normalizedSecret.length > MAX_SECRET_CHARS ||
    decodeBase32Secret(normalizedSecret) === null
  ) {
    return { ok: false, message: 'otpauth URI 中缺少有效的 Base32 secret 参数（至少 16 位）' };
  }

  const algorithm = parseTotpAlgorithm(parsed.searchParams.get('algorithm'));
  if (!algorithm) {
    return { ok: false, message: '不支持的 TOTP 哈希算法（仅支持 SHA1 / SHA256 / SHA512）' };
  }

  const digitsParam = parsed.searchParams.get('digits');
  let digits: 6 | 8 = 6;
  if (digitsParam !== null && digitsParam.trim().length > 0) {
    const parsedDigits = Number(digitsParam.trim());
    if (parsedDigits === 6 || parsedDigits === 8) {
      digits = parsedDigits;
    } else {
      return { ok: false, message: 'TOTP digits 参数仅支持 6 或 8' };
    }
  }

  const periodParam = parsed.searchParams.get('period');
  let period = 30;
  if (periodParam !== null && periodParam.trim().length > 0) {
    const parsedPeriod = Number(periodParam.trim());
    if (
      !Number.isInteger(parsedPeriod) ||
      parsedPeriod < MIN_PERIOD_SECONDS ||
      parsedPeriod > MAX_PERIOD_SECONDS
    ) {
      return {
        ok: false,
        message: `TOTP period 参数须为 ${MIN_PERIOD_SECONDS}–${MAX_PERIOD_SECONDS} 之间的整数`,
      };
    }
    period = parsedPeriod;
  }

  let decodedLabel = parsed.pathname.replace(/^\/+/, '');
  try {
    decodedLabel = decodeURIComponent(decodedLabel);
  } catch {
    // Keep raw pathname if percent-encoding is malformed
  }

  let labelIssuer = '';
  let account = decodedLabel.trim();
  const colonIdx = decodedLabel.indexOf(':');
  if (colonIdx >= 0) {
    labelIssuer = decodedLabel.slice(0, colonIdx).trim();
    account = decodedLabel.slice(colonIdx + 1).trim();
  }
  const queryIssuer = (parsed.searchParams.get('issuer') ?? '').trim();
  const issuer = (queryIssuer || labelIssuer).slice(0, 128);

  return {
    ok: true,
    config: {
      secret: normalizedSecret,
      issuer,
      account: account.slice(0, 128),
      digits,
      period,
      algorithm,
    },
  };
}
