import { randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { MobilePairingSession } from '../../../shared/types';
import { sha256Digest, sha256Hex, writeFileAtomic0600 } from '../service-utils';
import {
  LAST_USED_PERSIST_THROTTLE_MS,
  MAX_PAIR_FAILURES,
  MAX_RATE_LIMIT_TRACKED_IPS,
  PAIRING_TTL_MS,
  PairRequestBodySchema,
  StoredDevicesFileSchema,
  normalizeClientIpKey,
  readJsonBodyOrRespond,
  sendJson,
  type ActivePairingState,
  type StoredMobileDeviceRecord,
} from './companion-types';

export function loadPairedDevicesSync(
  devicesFilePath: string,
): Map<string, StoredMobileDeviceRecord> {
  try {
    const raw = readFileSync(devicesFilePath, 'utf8');
    const parsedJson: unknown = JSON.parse(raw);
    const parsed = StoredDevicesFileSchema.safeParse(parsedJson);
    if (!parsed.success) {
      return new Map();
    }
    return new Map(parsed.data.devices.map((item) => [item.id, item]));
  } catch {
    return new Map();
  }
}

export async function persistPairedDevicesAtomic(
  devicesFilePath: string,
  devices: ReadonlyMap<string, StoredMobileDeviceRecord>,
): Promise<void> {
  const snapshot = Array.from(devices.values());
  const payload = `${JSON.stringify({ version: 1, devices: snapshot }, null, 2)}\n`;
  await writeFileAtomic0600(devicesFilePath, payload);
}

export function buildMobilePairingSession(params: {
  readonly host: string;
  readonly port: number;
  readonly macName: string;
  readonly nowMs: number;
}): MobilePairingSession {
  const code = String(randomInt(100000, 1000000));
  const expiresAt = params.nowMs + PAIRING_TTL_MS;
  const uri =
    `spacefold-pair://v1?host=${encodeURIComponent(params.host)}` +
    `&port=${params.port}` +
    `&code=${code}` +
    `&name=${encodeURIComponent(params.macName)}`;

  return {
    code,
    host: params.host,
    port: params.port,
    macName: params.macName,
    uri,
    expiresAt,
  };
}

export function checkPairRateLimit(params: {
  readonly pairRateHits: Map<string, number[]>;
  readonly rawIp: string;
  readonly nowMs: number;
  readonly windowMs: number;
  readonly maxHits: number;
}): boolean {
  const { pairRateHits, rawIp, nowMs, windowMs, maxHits } = params;
  const key = normalizeClientIpKey(rawIp);
  const cutoff = nowMs - windowMs;

  const existing = pairRateHits.get(key) ?? [];
  const recent = existing.filter((ts) => ts > cutoff);
  if (recent.length >= maxHits) {
    pairRateHits.set(key, recent);
    return false;
  }

  recent.push(nowMs);
  pairRateHits.set(key, recent);

  if (pairRateHits.size > MAX_RATE_LIMIT_TRACKED_IPS) {
    for (const [entryKey, hits] of pairRateHits) {
      const active = hits.filter((ts) => ts > cutoff);
      if (active.length === 0) {
        pairRateHits.delete(entryKey);
      } else {
        pairRateHits.set(entryKey, active);
      }
      if (pairRateHits.size <= MAX_RATE_LIMIT_TRACKED_IPS) {
        break;
      }
    }
  }

  return true;
}

export function authenticateDeviceBearer(params: {
  readonly req: IncomingMessage;
  readonly devices: ReadonlyMap<string, StoredMobileDeviceRecord>;
  readonly lastUsedPersistedAt: Map<string, number>;
  readonly nowMs: number;
  readonly onPersistDevices: () => void;
}): StoredMobileDeviceRecord | null {
  const rawAuth = params.req.headers.authorization;
  if (typeof rawAuth !== 'string') {
    return null;
  }
  const match = /^Bearer\s+(\S+)$/.exec(rawAuth.trim());
  const token = match?.[1];
  if (!token || token.length < 16 || token.length > 256) {
    return null;
  }

  const candidateDigest = sha256Digest(token);
  let matched: StoredMobileDeviceRecord | null = null;
  for (const record of params.devices.values()) {
    const storedDigest = Buffer.from(record.tokenHash, 'hex');
    if (
      storedDigest.length === candidateDigest.length &&
      timingSafeEqual(candidateDigest, storedDigest)
    ) {
      matched = record;
    }
  }

  if (matched) {
    matched.lastUsedAt = params.nowMs;
    const lastPersisted = params.lastUsedPersistedAt.get(matched.id) ?? 0;
    if (params.nowMs - lastPersisted >= LAST_USED_PERSIST_THROTTLE_MS) {
      params.lastUsedPersistedAt.set(matched.id, params.nowMs);
      params.onPersistDevices();
    }
  }

  return matched;
}

export interface CompanionPairRouteDeps {
  readonly checkRateLimit: (clientIp: string) => boolean;
  readonly pruneExpiredPairing: () => void;
  readonly getActivePairing: () => ActivePairingState | null;
  readonly clearActivePairing: () => void;
  readonly getMacName: () => string;
  readonly now: () => number;
  readonly devices: Map<string, StoredMobileDeviceRecord>;
  readonly lastUsedPersistedAt: Map<string, number>;
  readonly persistDevices: () => Promise<void>;
}

export async function handleCompanionPairRequest(
  deps: CompanionPairRouteDeps,
  req: IncomingMessage,
  res: ServerResponse,
  clientIp: string,
): Promise<void> {
  if (!deps.checkRateLimit(clientIp)) {
    sendJson(res, 429, {
      ok: false,
      error: 'rate_limited',
      message: '配对请求过于频繁，请稍后重试',
    });
    return;
  }

  const body = await readJsonBodyOrRespond(req, res, false);
  if (body === undefined) return;

  const parsed = PairRequestBodySchema.safeParse(body);
  if (!parsed.success) {
    sendJson(res, 400, {
      ok: false,
      error: 'invalid_request',
      message: parsed.error.issues[0]?.message ?? '配对参数无效',
    });
    return;
  }

  deps.pruneExpiredPairing();
  const current = deps.getActivePairing();
  if (!current) {
    sendJson(res, 400, {
      ok: false,
      error: 'pairing_expired',
      message: '当前没有有效的配对会话或配对码已过期，请在 Mac 端重新生成',
    });
    return;
  }

  const providedBuf = Buffer.from(parsed.data.code, 'utf8');
  const expectedBuf = Buffer.from(current.session.code, 'utf8');
  const codeMatches =
    providedBuf.length === expectedBuf.length && timingSafeEqual(providedBuf, expectedBuf);

  if (!codeMatches) {
    current.failedAttempts += 1;
    if (current.failedAttempts >= MAX_PAIR_FAILURES) {
      deps.clearActivePairing();
      sendJson(res, 400, {
        ok: false,
        error: 'pairing_burned',
        message: '配对码连续输错 5 次已自动作废，请在 Mac 端重新生成',
      });
      return;
    }
    const remaining = MAX_PAIR_FAILURES - current.failedAttempts;
    sendJson(res, 400, {
      ok: false,
      error: 'invalid_code',
      message: `配对码错误（剩余 ${remaining} 次机会）`,
    });
    return;
  }

  // Consume pairing session synchronously BEFORE any await to prevent concurrent double-consumption
  deps.clearActivePairing();

  const deviceId = randomUUID();
  const deviceToken = randomBytes(32).toString('hex');
  const nowMs = deps.now();
  const record: StoredMobileDeviceRecord = {
    id: deviceId,
    name: parsed.data.deviceName,
    tokenHash: sha256Hex(deviceToken),
    createdAt: nowMs,
    lastUsedAt: nowMs,
  };

  deps.devices.set(deviceId, record);
  deps.lastUsedPersistedAt.set(deviceId, nowMs);
  try {
    await deps.persistDevices();
  } catch {
    deps.devices.delete(deviceId);
    deps.lastUsedPersistedAt.delete(deviceId);
    sendJson(res, 500, {
      ok: false,
      error: 'persist_failed',
      message: '保存配对设备凭据失败',
    });
    return;
  }

  sendJson(res, 200, {
    ok: true,
    deviceId,
    deviceToken,
    macName: deps.getMacName(),
    protocolVersion: 1,
  });
}
