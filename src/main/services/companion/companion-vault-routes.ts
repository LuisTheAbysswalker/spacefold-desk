import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  VAULT_MAX_SYNC_BODY_BYTES,
  VaultClaimUnlockHandoffRequestSchema,
  VaultSyncRequestBodySchema,
  formatFirstZodIssue,
} from '../../../shared/types';
import {
  readJsonBodyOrRespond,
  sendJson,
  type PasswordVaultCompanionLike,
} from './companion-types';

/**
 * Handles all authenticated `/api/v1/vault*` endpoints (envelope fetch, E2EE LWW sync, and
 * single-use ephemeral mobile QR unlock handoff claim).
 */
export async function handleCompanionVaultRoutes(
  passwordVault: PasswordVaultCompanionLike | undefined,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  pathname: string,
): Promise<boolean> {
  if (pathname === '/api/v1/vault' && method === 'GET') {
    if (!passwordVault) {
      sendJson(res, 503, {
        ok: false,
        error: 'vault_unavailable',
        message: '密码库服务尚未初始化',
      });
      return true;
    }
    const envelope = passwordVault.getEnvelope();
    sendJson(res, 200, {
      ok: true,
      available: envelope !== null,
      envelope,
    });
    return true;
  }

  if (pathname === '/api/v1/vault/sync' && method === 'POST') {
    if (!passwordVault) {
      req.resume();
      sendJson(res, 503, {
        ok: false,
        error: 'vault_unavailable',
        message: '密码库服务尚未初始化',
      });
      return true;
    }
    const body = await readJsonBodyOrRespond(req, res, false, VAULT_MAX_SYNC_BODY_BYTES);
    if (body === undefined) return true;
    const parsed = VaultSyncRequestBodySchema.safeParse(body);
    if (!parsed.success) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: `密码库同步参数无效: ${formatFirstZodIssue(parsed.error)}`,
      });
      return true;
    }
    const syncResult = await passwordVault.syncEnvelope(parsed.data.envelope, {
      replace: parsed.data.replace === true,
    });
    if (syncResult.ok) {
      sendJson(res, 200, {
        ok: true,
        envelope: syncResult.envelope,
        merged: syncResult.merged,
        replaced: syncResult.replaced,
      });
      return true;
    }
    if ('conflict' in syncResult) {
      if (syncResult.conflict === 'vault_id_mismatch') {
        sendJson(res, 409, {
          ok: false,
          error: 'vault_id_mismatch',
          conflict: 'vault_id_mismatch',
          remoteVaultId: syncResult.remoteVaultId,
          remoteKeyEpoch: syncResult.remoteKeyEpoch,
          message: syncResult.message,
        });
        return true;
      }
      sendJson(res, 409, {
        ok: false,
        error: 'vault_key_epoch_stale',
        conflict: 'vault_key_epoch_stale',
        envelope: syncResult.envelope,
        message: syncResult.message,
      });
      return true;
    }
    sendJson(res, 400, {
      ok: false,
      error: syncResult.error,
      message: syncResult.message,
    });
    return true;
  }

  if (pathname === '/api/v1/vault/handoff/claim' && method === 'POST') {
    if (!passwordVault) {
      req.resume();
      sendJson(res, 503, {
        ok: false,
        error: 'vault_unavailable',
        message: '密码库服务尚未初始化',
      });
      return true;
    }
    const body = await readJsonBodyOrRespond(req, res, false, 4 * 1024);
    if (body === undefined) return true;
    const parsed = VaultClaimUnlockHandoffRequestSchema.safeParse(body);
    if (!parsed.success) {
      sendJson(res, 400, {
        ok: false,
        error: 'invalid_request',
        message: `扫码授权参数无效: ${formatFirstZodIssue(parsed.error)}`,
      });
      return true;
    }
    if (!passwordVault.claimUnlockHandoff) {
      sendJson(res, 503, {
        ok: false,
        error: 'vault_unavailable',
        message: '当前密码库服务不支持扫码授权',
      });
      return true;
    }
    const claimResult = passwordVault.claimUnlockHandoff(parsed.data.sessionId);
    if (claimResult.ok) {
      sendJson(res, 200, claimResult);
      return true;
    }
    sendJson(res, claimResult.error === 'handoff_expired' ? 410 : 400, claimResult);
    return true;
  }

  return false;
}
