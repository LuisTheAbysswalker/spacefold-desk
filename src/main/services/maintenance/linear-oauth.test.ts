import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  LinearOAuthService,
  MaintenanceSecretStore,
  isTrustedLinearHttpsUrl,
  type FetchLike,
} from './index';
import { renderOAuthCallbackHtml } from './linear-oauth';
import type { SafeStorageLike } from '../preferences';

function createFakeSafeStorage(available = true): SafeStorageLike {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (plain: string) => Buffer.from(`enc:${plain}`, 'utf8'),
    decryptString: (buf: Buffer) => {
      const str = buf.toString('utf8');
      if (!str.startsWith('enc:')) {
        throw new Error('corrupt ciphertext');
      }
      return str.slice(4);
    },
  };
}

function makeJsonResponse(status: number, body: unknown, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...(headers ?? {}) },
  });
}

describe('LinearOAuthService (OAuth 2.1 DCR + PKCE & Dual-Transport GraphQL/MCP)', () => {
  let tempDir: string;
  let secretStore: MaintenanceSecretStore;
  let safeStorage: SafeStorageLike;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'spacefold-linear-oauth-'));
    safeStorage = createFakeSafeStorage(true);
    secretStore = new MaintenanceSecretStore(tempDir, { safeStorage });
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('enforces strict https://*.linear.app endpoint allowlist (SSRF guard)', () => {
    expect(isTrustedLinearHttpsUrl('https://mcp.linear.app/authorize')).toBe(true);
    expect(isTrustedLinearHttpsUrl('https://api.linear.app/graphql')).toBe(true);
    expect(isTrustedLinearHttpsUrl('https://linear.app/oauth/authorize')).toBe(true);
    expect(isTrustedLinearHttpsUrl('http://mcp.linear.app/authorize')).toBe(false);
    expect(isTrustedLinearHttpsUrl('https://evil-linear.app/token')).toBe(false);
    expect(isTrustedLinearHttpsUrl('https://linear.app.attacker.test/token')).toBe(false);
    expect(isTrustedLinearHttpsUrl('not-a-url')).toBe(false);
  });

  it('completes real loopback OAuth 2.1 DCR + PKCE S256 roundtrip, encrypts at 0o600, and hydrates GraphQL teams', async () => {
    let capturedAuthUrl: URL | null = null;
    let capturedTokenForm: URLSearchParams | null = null;
    let capturedRegBody: Record<string, unknown> | null = null;

    const mockFetch: FetchLike = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url === 'https://mcp.linear.app/.well-known/oauth-authorization-server') {
        return makeJsonResponse(200, {
          authorization_endpoint: 'https://mcp.linear.app/authorize',
          token_endpoint: 'https://mcp.linear.app/token',
          registration_endpoint: 'https://mcp.linear.app/register',
          resource: 'https://mcp.linear.app/mcp',
        });
      }
      if (url === 'https://mcp.linear.app/register') {
        capturedRegBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return makeJsonResponse(201, {
          client_id: 'dcr_client_123',
          token_endpoint_auth_method: 'none',
        });
      }
      if (url === 'https://mcp.linear.app/token') {
        capturedTokenForm = new URLSearchParams(String(init?.body ?? ''));
        return makeJsonResponse(200, {
          access_token: 'lin_oauth_access_abc',
          refresh_token: 'lin_oauth_refresh_xyz',
          expires_in: 3600,
          scope: 'read',
        });
      }
      if (url === 'https://api.linear.app/graphql') {
        const headers = new Headers(init?.headers);
        expect(headers.get('authorization')).toBe('Bearer lin_oauth_access_abc');
        return makeJsonResponse(200, {
          data: {
            viewer: { name: 'Alex Engineer', email: 'alex@example.com' },
            organization: { name: 'Acme Corp' },
            teams: {
              nodes: [
                { id: 't1', key: 'ENG', name: 'Engineering' },
                { id: 't2', key: 'CORE', name: 'Core Platform' },
              ],
            },
          },
        });
      }
      throw new Error(`Unexpected fetch URL: ${url}`);
    };

    const callbackFetches: Array<Promise<Response>> = [];
    const service = new LinearOAuthService({
      baseDir: tempDir,
      secretStore,
      safeStorage,
      fetchImpl: mockFetch,
      openExternalUrl: (authUrl) => {
        capturedAuthUrl = new URL(authUrl);
        const redirectUri = capturedAuthUrl.searchParams.get('redirect_uri')!;
        const state = capturedAuthUrl.searchParams.get('state')!;
        callbackFetches.push(fetch(`${redirectUri}?code=auth_code_999&state=${encodeURIComponent(state)}`));
      },
    });

    const result = await service.startOAuthLogin();
    const callbackRes = await callbackFetches[0];
    expect(callbackRes?.status).toBe(200);
    const cspHeader = callbackRes?.headers.get('content-security-policy') ?? '';
    const callbackHtml = (await callbackRes?.text()) ?? '';
    const nonceMatch = /script-src 'nonce-([^']+)'/.exec(cspHeader);
    expect(cspHeader).toContain("default-src 'none'");
    expect(nonceMatch?.[1]).toBeTruthy();
    expect(callbackHtml).toContain(`<script nonce="${nonceMatch![1]}">`);
    expect(result.ok).toBe(true);
    if (!result.ok) return;

    // Verify DCR requested zero-secret public client with read-only scope
    expect(capturedRegBody).not.toBeNull();
    expect(capturedRegBody!['token_endpoint_auth_method']).toBe('none');
    expect(capturedRegBody!['scope']).toBe('read');

    // Verify PKCE S256 cryptographic match & zero client_secret sent
    expect(capturedAuthUrl).not.toBeNull();
    expect(capturedTokenForm).not.toBeNull();
    const verifier = capturedTokenForm!.get('code_verifier')!;
    const expectedChallenge = createHash('sha256').update(verifier).digest('base64url');
    expect(capturedAuthUrl!.searchParams.get('code_challenge')).toBe(expectedChallenge);
    expect(capturedAuthUrl!.searchParams.get('code_challenge_method')).toBe('S256');
    expect(capturedTokenForm!.get('client_secret')).toBeNull();

    // Verify hydrated status & teams
    expect(result.status.connected).toBe(true);
    expect(result.status.mode).toBe('oauth');
    expect(result.status.accountLabel).toBe('Alex Engineer');
    expect(result.status.workspaceName).toBe('Acme Corp');
    expect(result.teams).toEqual([
      { id: 't1', key: 'ENG', name: 'Engineering' },
      { id: 't2', key: 'CORE', name: 'Core Platform' },
    ]);

    // Verify encrypted 0o600 file does NOT contain raw access/refresh token plaintext
    const oauthPath = join(tempDir, 'maintenance-linear-oauth.enc');
    const mode = statSync(oauthPath).mode & 0o777;
    expect(mode).toBe(0o600);
    const rawDisk = readFileSync(oauthPath, 'utf8');
    expect(rawDisk).not.toContain('lin_oauth_access_abc');
    expect(rawDisk).not.toContain('lin_oauth_refresh_xyz');

    // Disconnect wipes credentials cleanly
    const afterDisconnect = await service.disconnect();
    expect(afterDisconnect.connected).toBe(false);
    expect(afterDisconnect.mode).toBe('none');
  });

  it('rejects OAuth callback with mismatched CSRF state parameter', async () => {
    const callbackFetches: Array<Promise<Response>> = [];
    const mockFetch: FetchLike = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('oauth-authorization-server')) {
        return makeJsonResponse(200, {
          authorization_endpoint: 'https://mcp.linear.app/authorize',
          token_endpoint: 'https://mcp.linear.app/token',
          registration_endpoint: 'https://mcp.linear.app/register',
        });
      }
      if (url.endsWith('/register')) {
        return makeJsonResponse(201, { client_id: 'dcr_state_test' });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const service = new LinearOAuthService({
      baseDir: tempDir,
      secretStore,
      safeStorage,
      fetchImpl: mockFetch,
      openExternalUrl: (authUrl) => {
        const redirectUri = new URL(authUrl).searchParams.get('redirect_uri')!;
        callbackFetches.push(fetch(`${redirectUri}?code=stolen_code&state=wrong_state`));
      },
    });

    const result = await service.startOAuthLogin();
    const callbackRes = await callbackFetches[0];
    expect(result.ok).toBe(false);
    expect(callbackRes?.status).toBe(400);
    await callbackRes?.text();
    expect((await service.getAuthStatus()).connected).toBe(false);
  });

  it('auto-refreshes expiring OAuth token and falls back to Linear MCP readonly when GraphQL returns 401', async () => {
    let nowMs = 1_750_000_000_000;
    let refreshCalls = 0;
    let graphqlCalls = 0;
    let mcpCalls = 0;

    const mockFetch: FetchLike = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('oauth-authorization-server')) {
        return makeJsonResponse(200, {
          authorization_endpoint: 'https://mcp.linear.app/authorize',
          token_endpoint: 'https://mcp.linear.app/token',
          registration_endpoint: 'https://mcp.linear.app/register',
        });
      }
      if (url.endsWith('/register')) {
        return makeJsonResponse(201, { client_id: 'dcr_mcp_client' });
      }
      if (url.endsWith('/token')) {
        const form = new URLSearchParams(String(init?.body ?? ''));
        if (form.get('grant_type') === 'authorization_code') {
          return makeJsonResponse(200, {
            access_token: 'mcp_token_v1',
            refresh_token: 'mcp_refresh_v1',
            expires_in: 300,
          });
        }
        refreshCalls += 1;
        expect(form.get('grant_type')).toBe('refresh_token');
        expect(form.get('refresh_token')).toBe('mcp_refresh_v1');
        return makeJsonResponse(200, {
          access_token: 'mcp_token_v2',
          refresh_token: 'mcp_refresh_v2',
          expires_in: 3600,
        });
      }
      if (url === 'https://api.linear.app/graphql') {
        graphqlCalls += 1;
        // Simulate audience-bound MCP token rejected by GraphQL
        return makeJsonResponse(401, { error: 'invalid_token_audience' });
      }
      if (url === 'https://mcp.linear.app/mcp/readonly') {
        mcpCalls += 1;
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          method?: string;
          params?: { name?: string };
        };
        if (body.method === 'initialize') {
          return makeJsonResponse(
            200,
            { jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26' } },
            { 'Mcp-Session-Id': 'sess_42' },
          );
        }
        if (body.params?.name === 'list_teams') {
          // Simulate SSE framed MCP tool response
          const sse = `event: message\ndata: ${JSON.stringify({
            jsonrpc: '2.0',
            id: 2,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify([{ id: 't_ops', key: 'OPS', name: 'Operations' }]),
                },
              ],
            },
          })}\n\n`;
          return new Response(sse, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          });
        }
        if (body.params?.name === 'list_issues') {
          return makeJsonResponse(200, {
            jsonrpc: '2.0',
            id: 2,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify([
                    {
                      id: 'OPS-77',
                      title: 'Harden webhook signature check',
                      status: 'In Progress',
                      statusType: 'started',
                      url: 'https://linear.app/acme/issue/OPS-77',
                    },
                    {
                      id: 'OPS-78',
                      title: 'Completed task should be filtered out',
                      status: 'Shipped',
                      statusType: 'completed',
                    },
                  ]),
                },
              ],
            },
          });
        }
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const callbackFetches: Array<Promise<Response>> = [];
    const service = new LinearOAuthService({
      baseDir: tempDir,
      secretStore,
      safeStorage,
      fetchImpl: mockFetch,
      now: () => nowMs,
      openExternalUrl: (authUrl) => {
        const parsed = new URL(authUrl);
        callbackFetches.push(
          fetch(
            `${parsed.searchParams.get('redirect_uri')}?code=mcp_code&state=${encodeURIComponent(
              parsed.searchParams.get('state')!,
            )}`,
          ),
        );
      },
    });

    const loginRes = await service.startOAuthLogin();
    const callbackRes = await callbackFetches[0];
    expect(callbackRes?.status).toBe(200);
    await callbackRes?.text();
    expect(loginRes.ok).toBe(true);
    if (!loginRes.ok) return;
    expect(loginRes.teams).toEqual([{ id: 't_ops', key: 'OPS', name: 'Operations' }]);
    expect(graphqlCalls).toBe(1);

    // Advance clock into refresh skew window -> triggers refresh_token and uses cached MCP transport directly (no extra GraphQL 401!)
    nowMs += 250_000;
    const issuesRes = await service.fetchActiveTeamIssues('OPS', new AbortController().signal);
    expect(refreshCalls).toBe(1);
    expect(graphqlCalls).toBe(1); // Skipped GraphQL because transportHint='mcp' was cached!
    expect(mcpCalls).toBeGreaterThanOrEqual(4);
    expect(issuesRes.ok).toBe(true);
    expect(issuesRes.activeEntries).toEqual([
      {
        key: 'OPS-77',
        title: 'Harden webhook signature check',
        status: 'In Progress',
        url: 'https://linear.app/acme/issue/OPS-77',
        files: [],
        kind: 'issue',
      },
    ]);
  });

  it('aborts in-flight DCR login when canceled and never opens system browser', async () => {
    let browserOpened = false;
    let releaseRegister!: () => void;
    const registerStarted = new Promise<void>((resolve) => {
      releaseRegister = resolve;
    });

    const mockFetch: FetchLike = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('oauth-authorization-server')) {
        return makeJsonResponse(200, {
          authorization_endpoint: 'https://mcp.linear.app/authorize',
          token_endpoint: 'https://mcp.linear.app/token',
          registration_endpoint: 'https://mcp.linear.app/register',
        });
      }
      if (url.endsWith('/register')) {
        releaseRegister();
        await new Promise<void>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('Aborted')), { once: true });
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const service = new LinearOAuthService({
      baseDir: tempDir,
      secretStore,
      safeStorage,
      fetchImpl: mockFetch,
      openExternalUrl: () => {
        browserOpened = true;
      },
    });

    const loginPromise = service.startOAuthLogin();
    await registerStarted;
    expect(service.cancelPendingOAuth('用户手动取消')).toBe(true);
    const result = await loginPromise;
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.canceled).toBe(true);
    }
    expect(browserOpened).toBe(false);
  });

  it('fails closed on fetchActiveTeamIssues when disconnected or empty teamKey, and handles expired/401/missing-expires_in tokens', async () => {
    let nowMs = 1_700_000_000_000;
    let refreshMode: 'missing_expires' | 'unauthorized' = 'missing_expires';
    const seenRedirectModes: Array<RequestRedirect | undefined> = [];

    const mockFetch: FetchLike = async (input, init) => {
      seenRedirectModes.push(init?.redirect);
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('oauth-authorization-server')) {
        return makeJsonResponse(200, {
          authorization_endpoint: 'https://mcp.linear.app/authorize',
          token_endpoint: 'https://mcp.linear.app/token',
          registration_endpoint: 'https://mcp.linear.app/register',
        });
      }
      if (url.endsWith('/register')) {
        return makeJsonResponse(201, { client_id: 'cid_edge' });
      }
      if (url.endsWith('/token')) {
        const body = String(init?.body ?? '');
        if (body.includes('grant_type=authorization_code')) {
          return makeJsonResponse(200, {
            access_token: 'lin_tok_v1',
            refresh_token: 'lin_ref_v1',
            expires_in: 120,
          });
        }
        if (refreshMode === 'missing_expires') {
          return makeJsonResponse(200, {
            access_token: 'lin_tok_v2',
            refresh_token: 'lin_ref_v2',
            // intentionally omit expires_in
          });
        }
        return makeJsonResponse(401, { error: 'invalid_grant' });
      }
      if (url === 'https://api.linear.app/graphql') {
        const body = JSON.parse(String(init?.body ?? '{}')) as { query?: string };
        if (body.query?.includes('viewer')) {
          return makeJsonResponse(200, {
            data: {
              viewer: { name: 'Lu', email: 'lu@example.com' },
              organization: { name: 'Spacefold' },
              teams: { nodes: [{ id: 't1', key: 'ENG', name: 'Engineering' }] },
            },
          });
        }
        return makeJsonResponse(200, { data: { issues: { nodes: [] } } });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const callbackFetches: Array<Promise<Response>> = [];
    const service = new LinearOAuthService({
      baseDir: tempDir,
      secretStore,
      safeStorage,
      fetchImpl: mockFetch,
      now: () => nowMs,
      openExternalUrl: (authUrl) => {
        const parsed = new URL(authUrl);
        callbackFetches.push(
          fetch(
            `${parsed.searchParams.get('redirect_uri')}?code=ok&state=${encodeURIComponent(
              parsed.searchParams.get('state')!,
            )}`,
          ),
        );
      },
    });

    // Disconnected -> fail closed (ok: false) so conflictNotes are never wiped
    const disconnectedIssues = await service.fetchActiveTeamIssues('ENG', new AbortController().signal);
    expect(disconnectedIssues.ok).toBe(false);

    // Login
    const loginRes = await service.startOAuthLogin();
    await (await callbackFetches[0])?.text();
    expect(loginRes.ok).toBe(true);
    // All fetch calls must use redirect: 'manual'
    expect(seenRedirectModes.every((r) => r === 'manual')).toBe(true);

    // Empty teamKey -> fail closed (ok: false)
    const emptyTeamRes = await service.fetchActiveTeamIssues('   ', new AbortController().signal);
    expect(emptyTeamRes.ok).toBe(false);

    // Refresh omitting expires_in must clear expiresAtMs to null (not keep expired timestamp)
    nowMs += 200_000;
    const afterRefresh = await service.fetchActiveTeamIssues('ENG', new AbortController().signal);
    expect(afterRefresh.ok).toBe(true);
    const statusAfterRefresh = await service.getAuthStatus();
    expect(statusAfterRefresh.connected).toBe(true);
    expect(statusAfterRefresh.expiresAt).toBeNull();

    // Force an expired OAuth credential with NO refreshToken -> reports connected: false
    const expiredOnlyPayload = JSON.stringify({
      version: 1,
      clientId: 'cid_edge',
      tokenEndpoint: 'https://mcp.linear.app/token',
      accessToken: 'lin_dead',
      refreshToken: null,
      expiresAtMs: nowMs - 1_000,
      transportHint: 'graphql',
      viewerName: 'Lu',
      viewerEmail: 'lu@example.com',
      organizationName: 'Spacefold',
      updatedAt: new Date(nowMs).toISOString(),
    });
    const { writeFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    await writeFile(
      join(tempDir, 'maintenance-linear-oauth.enc'),
      safeStorage.encryptString(expiredOnlyPayload),
    );
    expect((await service.getAuthStatus()).connected).toBe(false);
    expect((await service.fetchActiveTeamIssues('ENG', new AbortController().signal)).ok).toBe(false);

    // Expired credential with refreshToken returning HTTP 401 -> clears dead OAuth credential
    const deadRefreshPayload = JSON.stringify({
      version: 1,
      clientId: 'cid_edge',
      tokenEndpoint: 'https://mcp.linear.app/token',
      accessToken: 'lin_dead2',
      refreshToken: 'lin_ref_revoked',
      expiresAtMs: nowMs - 1_000,
      transportHint: 'graphql',
      viewerName: 'Lu',
      viewerEmail: 'lu@example.com',
      organizationName: 'Spacefold',
      updatedAt: new Date(nowMs).toISOString(),
    });
    await writeFile(
      join(tempDir, 'maintenance-linear-oauth.enc'),
      safeStorage.encryptString(deadRefreshPayload),
    );
    refreshMode = 'unauthorized';
    const failRefreshRes = await service.fetchActiveTeamIssues('ENG', new AbortController().signal);
    expect(failRefreshRes.ok).toBe(false);
    expect((await service.getAuthStatus()).connected).toBe(false);
  });

  it('prevents disconnect race from resurrecting stale OAuth credentials and hardens loopback callback validation', async () => {
    let nowMs = 1_700_000_000_000;
    let releaseTokenExchange!: () => void;
    const tokenExchangeStarted = new Promise<void>((resolve) => {
      releaseTokenExchange = resolve;
    });
    let allowTokenExchange!: () => void;
    const waitTokenExchange = new Promise<void>((resolve) => {
      allowTokenExchange = resolve;
    });

    const mockFetch: FetchLike = async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith('oauth-authorization-server')) {
        return makeJsonResponse(200, {
          authorization_endpoint: 'https://mcp.linear.app/authorize',
          token_endpoint: 'https://mcp.linear.app/token',
          registration_endpoint: 'https://mcp.linear.app/register',
        });
      }
      if (url.endsWith('/register')) {
        return makeJsonResponse(201, { client_id: 'cid_harden' });
      }
      if (url.endsWith('/token')) {
        releaseTokenExchange();
        await waitTokenExchange;
        return makeJsonResponse(200, {
          access_token: 'lin_tok_race',
          refresh_token: 'lin_ref_race',
          expires_in: 3600,
        });
      }
      if (url === 'https://api.linear.app/graphql') {
        return makeJsonResponse(200, {
          data: {
            viewer: { name: 'Lu', email: 'lu@example.com' },
            organization: { name: 'Spacefold' },
            teams: { nodes: [] },
          },
        });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    let capturedRedirectUri = '';
    let capturedState = '';
    let releaseAuthUrl!: () => void;
    const authUrlReady = new Promise<void>((resolve) => {
      releaseAuthUrl = resolve;
    });

    const service = new LinearOAuthService({
      baseDir: tempDir,
      secretStore,
      safeStorage,
      fetchImpl: mockFetch,
      now: () => nowMs,
      openExternalUrl: (authUrl) => {
        const parsed = new URL(authUrl);
        capturedRedirectUri = parsed.searchParams.get('redirect_uri') ?? '';
        capturedState = parsed.searchParams.get('state') ?? '';
        releaseAuthUrl();
      },
    });

    // 0. Spoofed ?error=access_denied with wrong state MUST fail on state check (NOT canceled: true!)
    const spoofService = new LinearOAuthService({
      baseDir: tempDir,
      secretStore,
      safeStorage,
      fetchImpl: mockFetch,
      now: () => nowMs,
      openExternalUrl: (authUrl) => {
        const parsed = new URL(authUrl);
        void fetch(`${parsed.searchParams.get('redirect_uri')}?error=access_denied&state=wrong_state`);
      },
    });
    const spoofRes = await spoofService.startOAuthLogin();
    expect(spoofRes.ok).toBe(false);
    if (!spoofRes.ok) {
      expect(spoofRes.message).toContain('state');
      expect(spoofRes.canceled).not.toBe(true);
    }

    const loginPromise = service.startOAuthLogin();
    await authUrlReady;

    // 1. POST to callback must be rejected with 405 and keep pendingOAuth active
    const postRes = await fetch(capturedRedirectUri, { method: 'POST' });
    expect(postRes.status).toBe(405);
    expect((await service.getAuthStatus()).pendingOAuth).toBe(true);

    // 2. Valid callback arrives -> token exchange starts, pendingOAuth stays true until persisted!
    const validCbPromise = fetch(
      `${capturedRedirectUri}?code=good_code&state=${encodeURIComponent(capturedState)}`,
    );
    await tokenExchangeStarted;
    expect((await service.getAuthStatus()).pendingOAuth).toBe(true);

    // Complete token exchange + login
    allowTokenExchange();
    const cbRes = await validCbPromise;
    expect(cbRes.status).toBe(200);
    await cbRes.text();
    const loginRes = await loginPromise;
    expect(loginRes.ok).toBe(true);
    expect((await service.getAuthStatus()).pendingOAuth).toBe(false);

    // 4. Concurrent disconnect() during refresh must NOT resurrect deleted OAuth record
    nowMs += 3_550_000;
    let releaseRefresh!: () => void;
    const refreshEntered = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    let allowRefresh!: () => void;
    const waitRefresh = new Promise<void>((resolve) => {
      allowRefresh = resolve;
    });

    const raceService = new LinearOAuthService({
      baseDir: tempDir,
      secretStore,
      safeStorage,
      now: () => nowMs,
      openExternalUrl: () => undefined,
      fetchImpl: async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith('/token')) {
          releaseRefresh();
          await waitRefresh;
          return makeJsonResponse(200, {
            access_token: 'lin_tok_stale_resurrect',
            refresh_token: 'lin_ref_stale',
            expires_in: 3600,
          });
        }
        return makeJsonResponse(200, { data: { issues: { nodes: [] } } });
      },
    });

    const fetchPromise = raceService.fetchActiveTeamIssues('ENG', new AbortController().signal);
    await refreshEntered;
    await raceService.disconnect();
    allowRefresh();
    await fetchPromise;

    // Credential MUST stay disconnected (not resurrected by stale refresh write)
    expect((await raceService.getAuthStatus()).connected).toBe(false);
  });

  it('renders Spacefold-styled OAuth callback HTML with ambient wormhole canvas, CSP nonce, and XSS escaping', () => {
    const okHtml = renderOAuthCallbackHtml({
      ok: true,
      heading: 'Linear 账号已授权',
      detail: '你可以关闭此标签页并返回 Spacefold Desk。',
      cspNonce: 'test-nonce-123',
    });
    expect(okHtml).toContain('Spacefold Desk');
    expect(okHtml).toContain('Linear');
    expect(okHtml).toContain('card is-ok');
    expect(okHtml).toContain('授权成功');
    expect(okHtml).toContain('OAuth 2.1 · PKCE S256');
    expect(okHtml).toContain('id="sf-ambient"');
    expect(okHtml).toContain('id="sf-particles"');
    expect(okHtml).toContain('<script nonce="test-nonce-123">');
    expect(okHtml.match(/<script\b/g)?.length).toBe(1);

    const errHtml = renderOAuthCallbackHtml({
      ok: false,
      heading: '授权失败 <script>alert(1)</script>',
      detail: 'error="denied" & retry',
      cspNonce: 'err-nonce-456',
    });
    expect(errHtml).toContain('card is-err');
    expect(errHtml).toContain('授权未完成');
    expect(errHtml).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(errHtml).toContain('error=&quot;denied&quot; &amp; retry');
    expect(errHtml).not.toContain('<script>');
    expect(errHtml.match(/<script\b/g)?.length).toBe(1);
  });

  it('memoizes decrypt failures and cache hits so repeated status polls do not spam safeStorage/Keychain', async () => {
    const { writeFileSync } = await import('node:fs');
    const oauthPath = join(tempDir, 'maintenance-linear-oauth.enc');

    // 1. Failing decrypt (e.g. user clicked Deny on macOS Keychain) must NOT hammer decryptString on repeated polls
    writeFileSync(
      oauthPath,
      JSON.stringify({
        version: 1,
        mode: 'safeStorage',
        data: Buffer.from('corrupt-keychain-denied', 'utf8').toString('base64'),
      }),
      { mode: 0o600 },
    );

    let decryptCalls = 0;
    const countingStorage: SafeStorageLike = {
      isEncryptionAvailable: () => true,
      encryptString: (plain: string) => Buffer.from(`enc:${plain}`, 'utf8'),
      decryptString: (buf: Buffer) => {
        decryptCalls += 1;
        const str = buf.toString('utf8');
        if (!str.startsWith('enc:')) {
          throw new Error('keychain access denied');
        }
        return str.slice(4);
      },
    };

    const guardedService = new LinearOAuthService({
      baseDir: tempDir,
      secretStore: new MaintenanceSecretStore(tempDir, { safeStorage: countingStorage }),
      safeStorage: countingStorage,
      openExternalUrl: () => undefined,
    });

    expect((await guardedService.getAuthStatus()).connected).toBe(false);
    expect((await guardedService.getAuthStatus()).connected).toBe(false);
    expect((await guardedService.getAuthStatus()).connected).toBe(false);
    expect(decryptCalls).toBe(1);

    // 2. When a fresh valid ciphertext is written, it decrypts once and caches subsequent polls
    const validRecord = JSON.stringify({
      version: 1,
      clientId: 'cli_cache_test',
      accessToken: 'tok_cache_ok',
      refreshToken: null,
      tokenEndpoint: 'https://api.linear.app/oauth/token',
      revocationEndpoint: null,
      expiresAtMs: Date.now() + 3_600_000,
      accountLabel: 'Alice',
      workspaceName: 'Acme',
      updatedAtMs: Date.now(),
    });
    writeFileSync(
      oauthPath,
      JSON.stringify({
        version: 1,
        mode: 'safeStorage',
        data: countingStorage.encryptString(validRecord).toString('base64'),
      }),
      { mode: 0o600 },
    );

    expect((await guardedService.getAuthStatus()).connected).toBe(true);
    expect((await guardedService.getAuthStatus()).connected).toBe(true);
    expect((await guardedService.getAuthStatus()).connected).toBe(true);
    expect(decryptCalls).toBe(2);
  });
});
