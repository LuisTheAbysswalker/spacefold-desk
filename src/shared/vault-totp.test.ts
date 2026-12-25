import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { analyzeVaultHealth, getVaultHealthIssueIds } from './vault-health';
import {
  decodeBase32Secret,
  formatTotpCode,
  generateTotpCode,
  isValidBase32Secret,
  normalizeBase32Secret,
  parseOtpAuthUri,
  type VaultTotpAlgorithm,
} from './vault-totp';
import {
  VaultOpenMacPasswordsInputSchema,
  VaultUpsertEntryInputSchema,
  type VaultEntryPayload,
} from './vault-types';
import { parseTotpQrPayload } from '../renderer/features/vault/qr-image-decoder';

// Official RFC 6238 Appendix B test seeds (ASCII "1234567890..." encoded in RFC 4648 Base32)
const RFC6238_SHA1_SECRET_B32 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; // 20 bytes
const RFC6238_SHA256_SECRET_B32 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZA'; // 32 bytes
const RFC6238_SHA512_SECRET_B32 =
  'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQGEZDGNA'; // 64 bytes

function nodeCryptoTotpReference(
  secretB32: string,
  nowMs: number,
  algorithm: VaultTotpAlgorithm,
  digits: 6 | 8,
  period = 30,
): string {
  const key = decodeBase32Secret(secretB32);
  if (!key) throw new Error('bad test key');
  const counter = BigInt(Math.floor(Math.floor(nowMs / 1000) / period));
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(counter, 0);
  const algName = algorithm === 'SHA512' ? 'sha512' : algorithm === 'SHA256' ? 'sha256' : 'sha1';
  const hmac = createHmac(algName, Buffer.from(key)).update(buf).digest();
  const offset = (hmac[hmac.length - 1] ?? 0) & 0x0f;
  const binCode =
    (((hmac[offset] ?? 0) & 0x7f) << 24) |
    (((hmac[offset + 1] ?? 0) & 0xff) << 16) |
    (((hmac[offset + 2] ?? 0) & 0xff) << 8) |
    ((hmac[offset + 3] ?? 0) & 0xff);
  const mod = digits === 8 ? 100_000_000 : 1_000_000;
  return String((binCode >>> 0) % mod).padStart(digits, '0');
}

function makeHealthEntry(overrides: Partial<VaultEntryPayload> = {}): VaultEntryPayload {
  return {
    id: 'entry-1',
    title: 'Sample Entry',
    category: 'web_app',
    username: 'alice',
    password: 'Strong-Unique-Password-2026!#',
    peerIds: [],
    peerHosts: [],
    urls: [],
    appPackages: [],
    totp: null,
    customFields: [],
    tags: [],
    favorite: false,
    notes: '',
    autoSubmit: true,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe('RFC 6238 TOTP Engine (Pure-TS synchronous HMAC-SHA1/SHA256/SHA512)', () => {
  it('matches every RFC 6238 Appendix B vector for SHA1, SHA256, and SHA512 (8-digit & 6-digit)', () => {
    const vectors: ReadonlyArray<{
      readonly timeSec: number;
      readonly sha1: string;
      readonly sha256: string;
      readonly sha512: string;
    }> = [
      { timeSec: 59, sha1: '94287082', sha256: '46119246', sha512: '90693936' },
      { timeSec: 1111111109, sha1: '07081804', sha256: '68084774', sha512: '25091201' },
      { timeSec: 1111111111, sha1: '14050471', sha256: '67062674', sha512: '99943326' },
      { timeSec: 1234567890, sha1: '89005924', sha256: '91819424', sha512: '93441116' },
      { timeSec: 2000000000, sha1: '69279037', sha256: '90698825', sha512: '38618901' },
      { timeSec: 20000000000, sha1: '65353130', sha256: '77737706', sha512: '47863826' },
    ];

    for (const v of vectors) {
      const nowMs = v.timeSec * 1000;

      const r1 = generateTotpCode(
        { secret: RFC6238_SHA1_SECRET_B32, digits: 8, period: 30, algorithm: 'SHA1' },
        nowMs,
      );
      expect(r1.code).toBe(v.sha1);
      expect(r1.code).toBe(nodeCryptoTotpReference(RFC6238_SHA1_SECRET_B32, nowMs, 'SHA1', 8));

      const r256 = generateTotpCode(
        { secret: RFC6238_SHA256_SECRET_B32, digits: 8, period: 30, algorithm: 'SHA256' },
        nowMs,
      );
      expect(r256.code).toBe(v.sha256);
      expect(r256.code).toBe(
        nodeCryptoTotpReference(RFC6238_SHA256_SECRET_B32, nowMs, 'SHA256', 8),
      );

      const r512 = generateTotpCode(
        { secret: RFC6238_SHA512_SECRET_B32, digits: 8, period: 30, algorithm: 'SHA512' },
        nowMs,
      );
      expect(r512.code).toBe(v.sha512);
      expect(r512.code).toBe(
        nodeCryptoTotpReference(RFC6238_SHA512_SECRET_B32, nowMs, 'SHA512', 8),
      );
    }

    // Exact 6-digit vector at T = 59000ms + countdown metadata check
    const sha1Six = generateTotpCode(
      { secret: RFC6238_SHA1_SECRET_B32, digits: 6, period: 30, algorithm: 'SHA1' },
      59_000,
    );
    expect(sha1Six.code).toBe('287082');
    expect(sha1Six.remainingSeconds).toBe(1);
    expect(sha1Six.period).toBe(30);
    expect(sha1Six.counter).toBe(1);
    expect(formatTotpCode(sha1Six.code)).toBe('287 082');
    expect(formatTotpCode('94287082')).toBe('9428 7082');
  });

  it('parses otpauth://totp/... URIs, normalizes raw Base32 secrets, and rejects malformed inputs', () => {
    const uriRes = parseOtpAuthUri(
      'otpauth://totp/GitHub:alice%40example.com?secret=gezd-gnbv%20gy3t-qojq-gezd-gnbv-gy3t-qojq&issuer=GitHub&algorithm=SHA-256&digits=8&period=60',
    );
    expect(uriRes.ok).toBe(true);
    if (uriRes.ok) {
      expect(uriRes.config).toEqual({
        secret: RFC6238_SHA1_SECRET_B32,
        issuer: 'GitHub',
        account: 'alice@example.com',
        digits: 8,
        period: 60,
        algorithm: 'SHA256',
      });
    }

    // Raw Base32 with lowercase, spaces, hyphens, and trailing padding
    const rawRes = parseOtpAuthUri('jbsw-y3dp ehpk 3pxp====');
    expect(rawRes.ok).toBe(true);
    if (rawRes.ok) {
      expect(rawRes.config).toEqual({
        secret: 'JBSWY3DPEHPK3PXP',
        issuer: '',
        account: '',
        digits: 6,
        period: 30,
        algorithm: 'SHA1',
      });
    }

    // Rejects invalid Base32 characters (0, 1, 8, 9), interior '=', short secrets, hotp, and bad params
    expect(normalizeBase32Secret('AB=CD===')).toBe('');
    expect(isValidBase32Secret('INVALID0189SECRET')).toBe(false);
    expect(isValidBase32Secret('SHORTSECRET')).toBe(false);
    expect(parseOtpAuthUri('INVALID0189SECRET').ok).toBe(false);
    expect(parseOtpAuthUri('otpauth://hotp/Test?secret=JBSWY3DPEHPK3PXP').ok).toBe(false);
    expect(parseOtpAuthUri('https://example.com/totp').ok).toBe(false);
    expect(
      parseOtpAuthUri('otpauth://totp/Test?secret=JBSWY3DPEHPK3PXP&algorithm=MD5').ok,
    ).toBe(false);
    expect(
      parseOtpAuthUri('otpauth://totp/Test?secret=JBSWY3DPEHPK3PXP&digits=7').ok,
    ).toBe(false);
    expect(
      parseOtpAuthUri('otpauth://totp/Test?secret=JBSWY3DPEHPK3PXP&period=5').ok,
    ).toBe(false);
  });
});

describe('analyzeVaultHealth', () => {
  it('returns 100 for empty or fully strong unique entries and counts TOTP coverage', () => {
    expect(analyzeVaultHealth([])).toEqual({
      score: 100,
      totalEntries: 0,
      weakIds: [],
      reusedIds: [],
      reusedGroupCount: 0,
      totpCount: 0,
    });

    const strongReport = analyzeVaultHealth([
      makeHealthEntry({
        id: 'e1',
        password: 'Alpha-Strong-9876!Unique',
        totp: {
          secret: RFC6238_SHA1_SECRET_B32,
          issuer: 'GitHub',
          account: 'lu',
          digits: 6,
          period: 30,
          algorithm: 'SHA1',
        },
      }),
      makeHealthEntry({
        id: 'e2',
        password: 'Beta-Another-4321@Secret',
      }),
    ]);

    expect(strongReport.score).toBe(100);
    expect(strongReport.weakIds).toEqual([]);
    expect(strongReport.reusedIds).toEqual([]);
    expect(strongReport.reusedGroupCount).toBe(0);
    expect(strongReport.totpCount).toBe(1);
  });

  it('detects weak passwords and reused password groups without exposing raw secrets', () => {
    const report = analyzeVaultHealth([
      makeHealthEntry({ id: 'weak-short', password: 'short1!' }),
      makeHealthEntry({ id: 'weak-low-entropy', password: 'aaaaaaaaaaaaaa' }),
      makeHealthEntry({ id: 'reused-a', password: 'Shared-Strong-Password!99' }),
      makeHealthEntry({ id: 'reused-b', password: 'Shared-Strong-Password!99' }),
      makeHealthEntry({ id: 'healthy-one', password: 'Completely-Unique-Pass!2026' }),
    ]);

    expect(report.totalEntries).toBe(5);
    expect(report.weakIds).toEqual(['weak-short', 'weak-low-entropy']);
    expect(report.reusedIds).toEqual(['reused-a', 'reused-b']);
    expect(report.reusedGroupCount).toBe(1);
    expect(report.score).toBeLessThan(80);
    expect(report.score).toBeGreaterThanOrEqual(0);

    const issues = getVaultHealthIssueIds(report);
    expect(Array.from(issues).sort()).toEqual([
      'reused-a',
      'reused-b',
      'weak-low-entropy',
      'weak-short',
    ]);

    // Never leaks raw password strings in report serialization
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain('Shared-Strong-Password!99');
    expect(serialized).not.toContain('short1!');
  });
});

describe('VaultOpenMacPasswordsInputSchema', () => {
  it('accepts omitted input and valid otpauth://totp URIs, and rejects other schemes or control chars', () => {
    expect(VaultOpenMacPasswordsInputSchema.safeParse(undefined).success).toBe(true);
    expect(VaultOpenMacPasswordsInputSchema.safeParse({}).success).toBe(true);
    expect(
      VaultOpenMacPasswordsInputSchema.safeParse({
        otpauthUri:
          'otpauth://totp/Spacefold%20Desk:Vault?secret=JBSWY3DPEHPK3PXP&issuer=Spacefold%20Desk',
      }).success,
    ).toBe(true);

    expect(
      VaultOpenMacPasswordsInputSchema.safeParse({
        otpauthUri: 'https://example.com/phish',
      }).success,
    ).toBe(false);
    expect(
      VaultOpenMacPasswordsInputSchema.safeParse({
        otpauthUri: 'file:///System/Applications/Calculator.app',
      }).success,
    ).toBe(false);
    expect(
      VaultOpenMacPasswordsInputSchema.safeParse({
        otpauthUri: 'otpauth://hotp/Test?secret=JBSWY3DPEHPK3PXP',
      }).success,
    ).toBe(false);
    expect(
      VaultOpenMacPasswordsInputSchema.safeParse({
        otpauthUri: 'otpauth://totp/Test?secret=JBSWY3DPEHPK3PXP\nfoo',
      }).success,
    ).toBe(false);
    expect(
      VaultOpenMacPasswordsInputSchema.safeParse({
        otpauthUri: 'otpauth://totp/Spacefold Desk:Vault?secret=JBSWY3DPEHPK3PXP',
      }).success,
    ).toBe(false);
  });
});

describe('Pure-2FA entries, nextCode preview & QR payload parser', () => {
  it('computes accurate nextCode for counter + 1', () => {
    const nowMs = 1_700_000_005_000;
    const snap = generateTotpCode(
      { secret: RFC6238_SHA1_SECRET_B32, digits: 6, period: 30, algorithm: 'SHA1' },
      nowMs,
    );
    const nextSnap = generateTotpCode(
      { secret: RFC6238_SHA1_SECRET_B32, digits: 6, period: 30, algorithm: 'SHA1' },
      nowMs + 30_000,
    );
    expect(snap.nextCode).toBe(nextSnap.code);
  });

  it('allows passwordless pure-2FA entries in VaultUpsertEntryInputSchema while rejecting empty password + null totp', () => {
    const pureTotp = VaultUpsertEntryInputSchema.safeParse({
      title: 'GitHub 2FA',
      category: 'web_app',
      username: 'lu@example.com',
      password: '',
      totp: {
        secret: 'JBSWY3DPEHPK3PXP',
        issuer: 'GitHub',
        account: 'lu@example.com',
        digits: 6,
        period: 30,
        algorithm: 'SHA1',
      },
    });
    expect(pureTotp.success).toBe(true);

    const neither = VaultUpsertEntryInputSchema.safeParse({
      title: 'Empty',
      category: 'web_app',
      password: '',
      totp: null,
    });
    expect(neither.success).toBe(false);
  });

  it('excludes pure-2FA entries with empty passwords from weak-password health penalties', () => {
    const report = analyzeVaultHealth([
      makeHealthEntry({
        id: 'pure-2fa-1',
        password: '',
        totp: {
          secret: 'JBSWY3DPEHPK3PXP',
          issuer: 'GitHub',
          account: 'lu@example.com',
          digits: 6,
          period: 30,
          algorithm: 'SHA1',
        },
      }),
      makeHealthEntry({
        id: 'strong-1',
        password: 'Alpha-Super-Strong!9876',
      }),
    ]);
    expect(report.score).toBe(100);
    expect(report.weakIds).toEqual([]);
    expect(report.reusedIds).toEqual([]);
    expect(report.totpCount).toBe(1);

    // Vault containing ONLY pure-2FA entries also scores 100
    const totpOnlyReport = analyzeVaultHealth([
      makeHealthEntry({
        id: 'pure-2fa-only',
        password: '',
        totp: {
          secret: 'JBSWY3DPEHPK3PXP',
          issuer: 'AWS',
          account: 'root',
          digits: 6,
          period: 30,
          algorithm: 'SHA1',
        },
      }),
    ]);
    expect(totpOnlyReport.score).toBe(100);
    expect(totpOnlyReport.weakIds).toEqual([]);
    expect(totpOnlyReport.totpCount).toBe(1);
  });

  it('parseTotpQrPayload accepts otpauth://totp/ and rejects non-TOTP QR payloads', () => {
    const ok = parseTotpQrPayload(
      'otpauth://totp/Cloudflare:lu@example.com?secret=JBSWY3DPEHPK3PXP&issuer=Cloudflare',
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.config.issuer).toBe('Cloudflare');
      expect(ok.config.account).toBe('lu@example.com');
    }

    const bad = parseTotpQrPayload('https://example.com/not-totp');
    expect(bad.ok).toBe(false);
  });
});
