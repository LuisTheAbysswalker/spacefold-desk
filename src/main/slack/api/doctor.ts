import type { SlackDoctorResult } from '../../../shared/types';
import { formatDisplayHomePath, redactSlackTokens, type SlackEnvConfig } from '../env';
import { SlackHttpClient } from './http-client';
import {
  RECOMMENDED_USER_SCOPES,
  REQUIRED_USER_SCOPES,
  type FetchLike,
} from './schemas';

/**
 * Read-only Slack Inbox diagnostic check (never exposes any token values).
 */
export async function runSlackDoctor(params: {
  env: SlackEnvConfig;
  dbOk: boolean;
  externalListenerRunning: boolean;
  fetchImpl?: FetchLike;
}): Promise<SlackDoctorResult> {
  const { env, dbOk, externalListenerRunning, fetchImpl } = params;

  let userAuthOk = false;
  let socketModeOk = false;
  let userLabel: string | undefined;
  let team: string | undefined;
  let missingRequiredScopes: string[] = [...REQUIRED_USER_SCOPES];
  let missingRecommendedScopes: string[] = [...RECOMMENDED_USER_SCOPES];
  const errors: string[] = [];

  const displayEnvPath = formatDisplayHomePath(env.envFilePath);

  if (!env.envFileExists && !env.appToken && !env.userToken) {
    errors.push(`未找到凭据配置文件: ${displayEnvPath}`);
  }
  if (!env.userTokenValid) {
    errors.push('SLACK_USER_TOKEN 缺失或格式不正确（需以 xoxp- 或 xoxe.xoxp- 开头）');
  }
  if (!env.appTokenValid) {
    errors.push('SLACK_APP_TOKEN 缺失或格式不正确（需以 xapp- 开头）');
  }

  if (env.userTokenValid && env.userToken) {
    const client = new SlackHttpClient({ userToken: env.userToken, fetchImpl });
    const authRes = await client.authTest();
    if (authRes.ok) {
      userAuthOk = true;
      userLabel = authRes.identity.userLabel;
      team = authRes.identity.team;
      const scopeSet = new Set(authRes.identity.scopes);
      missingRequiredScopes = REQUIRED_USER_SCOPES.filter((s) => !scopeSet.has(s));
      missingRecommendedScopes = RECOMMENDED_USER_SCOPES.filter((s) => !scopeSet.has(s));
    } else {
      errors.push(`auth.test 失败: ${redactSlackTokens(authRes.error)}`);
    }

    if (env.appTokenValid && env.appToken) {
      const sockRes = await client.openSocketConnection(env.appToken);
      if (sockRes.ok) {
        socketModeOk = true;
      } else {
        errors.push(`apps.connections.open 失败: ${redactSlackTokens(sockRes.error)}`);
      }
    }
  } else if (env.appTokenValid && env.appToken) {
    const dummyClient = new SlackHttpClient({ userToken: env.appToken, fetchImpl });
    const sockRes = await dummyClient.openSocketConnection(env.appToken);
    if (sockRes.ok) {
      socketModeOk = true;
    } else {
      errors.push(`apps.connections.open 失败: ${redactSlackTokens(sockRes.error)}`);
    }
  }

  if (!dbOk) {
    errors.push('本地 SQLite 待办数据库不可写');
  }

  const ok =
    userAuthOk &&
    socketModeOk &&
    dbOk &&
    missingRequiredScopes.length === 0 &&
    !externalListenerRunning;

  return {
    ok,
    envFilePath: displayEnvPath,
    envFileExists: env.envFileExists,
    dbOk,
    userAuthOk,
    socketModeOk,
    externalListenerRunning,
    userLabel,
    team,
    missingRequiredScopes,
    missingRecommendedScopes,
    error: errors.length > 0 ? redactSlackTokens(errors.join('；')) : undefined,
  };
}
