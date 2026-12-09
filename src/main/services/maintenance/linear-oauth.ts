import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import {
  ABYSS_FULLSCREEN_VERTEX_SHADER,
  ABYSS_VOID_FRAG_SHADER,
} from '../../../shared/abyss-void-shader';
import {
  DEFAULT_DISCONNECTED_LINEAR_AUTH_STATUS,
  type MaintenanceLinearAuthStatus,
  type MaintenanceLinearTeam,
} from '../../../shared/maintenance-types';
import type { SafeStorageLike } from '../preferences';
import type { FetchLike, MaintenanceSecretStore, TrackerConflictEntry } from './tracker-adapters';

const LINEAR_OAUTH_FILE = 'maintenance-linear-oauth.enc';
const DEFAULT_LINEAR_DISCOVERY_URL = 'https://mcp.linear.app/.well-known/oauth-authorization-server';
const DEFAULT_LINEAR_AUTH_ENDPOINT = 'https://mcp.linear.app/authorize';
const DEFAULT_LINEAR_TOKEN_ENDPOINT = 'https://mcp.linear.app/token';
const DEFAULT_LINEAR_REGISTER_ENDPOINT = 'https://mcp.linear.app/register';
const DEFAULT_LINEAR_MCP_RESOURCE = 'https://mcp.linear.app/mcp';
const DEFAULT_LINEAR_MCP_READONLY_URL = 'https://mcp.linear.app/mcp/readonly';
const DEFAULT_LINEAR_GRAPHQL_URL = 'https://api.linear.app/graphql';
const DEFAULT_OAUTH_TIMEOUT_MS = 180_000;
const DEFAULT_HTTP_TIMEOUT_MS = 12_000;
const TOKEN_REFRESH_SKEW_MS = 120_000;

const StoredEncryptedEnvelopeSchema = z.object({
  version: z.literal(1),
  mode: z.enum(['safeStorage', 'plain-fallback']),
  data: z.string().min(1),
});

const StoredOAuthCredentialSchema = z.object({
  version: z.literal(1),
  accessToken: z.string().min(1),
  refreshToken: z.string().nullable().default(null),
  expiresAtMs: z.number().int().positive().nullable().default(null),
  clientId: z.string().min(1),
  tokenEndpoint: z.string().url(),
  revocationEndpoint: z.string().url().nullable().default(null),
  scope: z.string().default('read'),
  transportHint: z.enum(['graphql', 'mcp']).nullable().default(null),
  accountLabel: z.string().nullable().default(null),
  workspaceName: z.string().nullable().default(null),
  updatedAtMs: z.number().int().nonnegative(),
});

type StoredOAuthCredential = z.infer<typeof StoredOAuthCredentialSchema>;

const OAuthDiscoverySchema = z.object({
  authorization_endpoint: z.string().url(),
  token_endpoint: z.string().url(),
  registration_endpoint: z.string().url().optional(),
  revocation_endpoint: z.string().url().optional(),
  resource: z.string().url().optional(),
});

const DynamicClientRegistrationResponseSchema = z.object({
  client_id: z.string().min(1),
});

const TokenResponseSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.string().optional(),
  refresh_token: z.string().min(1).optional(),
  expires_in: z.number().positive().optional(),
  scope: z.string().optional(),
});

const LinearViewerAndTeamsGraphqlSchema = z.object({
  data: z
    .object({
      viewer: z
        .object({
          name: z.string().nullable().optional(),
          email: z.string().nullable().optional(),
        })
        .nullable()
        .optional(),
      organization: z
        .object({
          name: z.string().nullable().optional(),
        })
        .nullable()
        .optional(),
      teams: z
        .object({
          nodes: z.array(
            z.object({
              id: z.string(),
              key: z.string(),
              name: z.string(),
            }),
          ),
        })
        .nullable()
        .optional(),
    })
    .nullable()
    .optional(),
  errors: z.array(z.object({ message: z.string() })).optional(),
});

const LinearIssuesGraphqlSchema = z.object({
  data: z
    .object({
      issues: z
        .object({
          nodes: z.array(
            z.object({
              identifier: z.string(),
              title: z.string(),
              url: z.string().nullable().optional(),
              state: z
                .object({
                  name: z.string(),
                  type: z.string().optional(),
                })
                .nullable()
                .optional(),
            }),
          ),
        })
        .nullable()
        .optional(),
    })
    .nullable()
    .optional(),
  errors: z.array(z.object({ message: z.string() })).optional(),
});

const VIEWER_AND_TEAMS_QUERY = `
  query SpacefoldViewerAndTeams {
    viewer {
      name
      email
    }
    organization {
      name
    }
    teams(first: 50) {
      nodes {
        id
        key
        name
      }
    }
  }
`;

const ACTIVE_TEAM_ISSUES_QUERY = `
  query ActiveTeamIssues($teamKey: String!) {
    issues(
      first: 50
      filter: {
        team: { key: { eq: $teamKey } }
        state: { type: { in: ["started", "unstarted"] } }
      }
    ) {
      nodes {
        identifier
        title
        url
        state {
          name
          type
        }
      }
    }
  }
`;

function isNodeErrno(err: unknown): err is NodeJS.ErrnoException {
  return typeof err === 'object' && err !== null && 'code' in err;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function isTrustedLinearHttpsUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'linear.app' || host.endsWith('.linear.app');
  } catch {
    return false;
  }
}

export function generatePkcePair(): { readonly verifier: string; readonly challenge: string } {
  const verifier = randomBytes(48).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

function safeEqualStrings(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function serializeScriptString(value: string): string {
  return JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}

export function renderOAuthCallbackHtml(options: {
  readonly ok: boolean;
  readonly heading: string;
  readonly detail: string;
  readonly cspNonce?: string;
}): string {
  const statusClass = options.ok ? 'is-ok' : 'is-err';
  const badgeText = options.ok ? '授权成功' : '授权未完成';
  const footerHint = options.ok
    ? 'OAuth 2.1 · PKCE S256 · 仅只读权限'
    : '请返回 Spacefold Desk 重新发起授权';
  const shortcutHint = options.ok ? '关闭此标签页' : '返回桌面端';
  const safeNonce = escapeHtml(options.cspNonce ?? randomBytes(16).toString('base64'));
  const vertSrcJson = serializeScriptString(ABYSS_FULLSCREEN_VERTEX_SHADER);
  const fragSrcJson = serializeScriptString(ABYSS_VOID_FRAG_SHADER);
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Spacefold Desk · Linear</title>
  <style>
    :root {
      color-scheme: dark light;
      --sf-bg: #060609;
      --sf-surface: rgba(14, 14, 21, 0.72);
      --sf-recessed: rgba(255, 255, 255, 0.036);
      --sf-border: rgba(255, 255, 255, 0.095);
      --sf-border-subtle: rgba(255, 255, 255, 0.058);
      --sf-border-strong: rgba(255, 255, 255, 0.15);
      --sf-text: #f5f5f7;
      --sf-muted: #8e8e9e;
      --sf-emerald: #34d399;
      --sf-emerald-soft: rgba(52, 211, 153, 0.12);
      --sf-emerald-border: rgba(52, 211, 153, 0.28);
      --sf-crimson: #f43f5e;
      --sf-crimson-soft: rgba(244, 63, 94, 0.12);
      --sf-crimson-border: rgba(244, 63, 94, 0.28);
      --sf-halo-core: rgba(244, 244, 247, 0.085);
      --sf-halo-ring: rgba(214, 220, 232, 0.055);
      --sf-star: rgba(255, 255, 255, 0.34);
      --sf-star-dim: rgba(255, 255, 255, 0.14);
      --sf-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.085), 0 28px 72px rgba(0, 0, 0, 0.68);
      --sf-kbd-bg: rgba(255, 255, 255, 0.06);
      --sf-kbd-border: rgba(255, 255, 255, 0.12);
    }

    @media (prefers-color-scheme: light) {
      :root {
        --sf-bg: #f7f7fa;
        --sf-surface: rgba(255, 255, 255, 0.80);
        --sf-recessed: rgba(20, 20, 27, 0.036);
        --sf-border: rgba(20, 20, 27, 0.09);
        --sf-border-subtle: rgba(20, 20, 27, 0.055);
        --sf-border-strong: rgba(20, 20, 27, 0.15);
        --sf-text: #111116;
        --sf-muted: #686876;
        --sf-emerald: #059669;
        --sf-emerald-soft: rgba(5, 150, 105, 0.10);
        --sf-emerald-border: rgba(5, 150, 105, 0.25);
        --sf-crimson: #dc2626;
        --sf-crimson-soft: rgba(220, 38, 38, 0.10);
        --sf-crimson-border: rgba(220, 38, 38, 0.25);
        --sf-halo-core: rgba(20, 20, 27, 0.045);
        --sf-halo-ring: rgba(20, 20, 27, 0.035);
        --sf-star: rgba(20, 20, 27, 0.14);
        --sf-star-dim: rgba(20, 20, 27, 0.07);
        --sf-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.94), 0 22px 54px rgba(17, 17, 22, 0.09);
        --sf-kbd-bg: rgba(20, 20, 27, 0.045);
        --sf-kbd-border: rgba(20, 20, 27, 0.11);
      }
    }

    * { box-sizing: border-box; }

    html, body {
      margin: 0;
      min-height: 100%;
      background-color: var(--sf-bg);
      color: var(--sf-text);
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text",
        "Hiragino Sans GB", "PingFang SC", "Segoe UI", sans-serif;
      -webkit-font-smoothing: antialiased;
    }

    body {
      position: relative;
      min-height: 100vh;
      display: grid;
      place-items: center;
      padding: 24px;
      overflow: hidden;
      background-image:
        radial-gradient(620px 360px at 50% 34%, var(--sf-halo-core) 0%, transparent 68%),
        radial-gradient(900px 540px at 50% 62%, var(--sf-halo-ring) 0%, transparent 72%),
        radial-gradient(1.2px 1.2px at 14% 22%, var(--sf-star) 50%, transparent 100%),
        radial-gradient(1px 1px at 26% 78%, var(--sf-star-dim) 50%, transparent 100%),
        radial-gradient(1.3px 1.3px at 78% 18%, var(--sf-star) 50%, transparent 100%),
        radial-gradient(1px 1px at 86% 72%, var(--sf-star-dim) 50%, transparent 100%),
        radial-gradient(1.1px 1.1px at 64% 86%, var(--sf-star-dim) 50%, transparent 100%),
        radial-gradient(1px 1px at 38% 14%, var(--sf-star-dim) 50%, transparent 100%);
    }

    .ambient-ring {
      position: fixed;
      inset: 50% auto auto 50%;
      width: 680px;
      height: 240px;
      transform: translate(-50%, -50%) rotate(-14deg);
      border-radius: 50%;
      border: 1px solid var(--sf-border-subtle);
      pointer-events: none;
      opacity: 0.7;
    }

    .ambient-ring::after {
      content: "";
      position: absolute;
      inset: -44px;
      border-radius: 50%;
      border: 1px dashed var(--sf-border-subtle);
      opacity: 0.55;
    }

    .card {
      position: relative;
      z-index: 1;
      width: 100%;
      max-width: 448px;
      border-radius: 22px;
      border: 1px solid var(--sf-border);
      background: var(--sf-surface);
      backdrop-filter: blur(28px) saturate(130%);
      -webkit-backdrop-filter: blur(28px) saturate(130%);
      box-shadow: var(--sf-shadow);
      overflow: hidden;
    }

    .card::before {
      content: "";
      position: absolute;
      inset: 0 0 auto 0;
      height: 1.5px;
      background: linear-gradient(
        90deg,
        transparent 0%,
        var(--sf-tone-beam) 38%,
        rgba(255, 255, 255, 0.72) 50%,
        var(--sf-tone-beam) 62%,
        transparent 100%
      );
      opacity: 0.85;
    }

    .card.is-ok {
      --sf-tone: var(--sf-emerald);
      --sf-tone-soft: var(--sf-emerald-soft);
      --sf-tone-border: var(--sf-emerald-border);
      --sf-tone-beam: var(--sf-emerald);
    }

    .card.is-err {
      --sf-tone: var(--sf-crimson);
      --sf-tone-soft: var(--sf-crimson-soft);
      --sf-tone-border: var(--sf-crimson-border);
      --sf-tone-beam: var(--sf-crimson);
    }

    .card-body {
      padding: 28px 28px 24px;
    }

    .brand-row {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 24px;
    }

    .brand-lockup {
      display: inline-flex;
      align-items: center;
      gap: 10px;
      min-width: 0;
    }

    .orb-wrap {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 34px;
      height: 34px;
      border-radius: 11px;
      border: 1px solid var(--sf-border);
      background: var(--sf-recessed);
      color: var(--sf-text);
      flex-shrink: 0;
    }

    .brand-names {
      display: flex;
      align-items: center;
      gap: 7px;
      font-size: 13px;
      font-weight: 600;
      letter-spacing: -0.015em;
    }

    .brand-sep {
      color: var(--sf-muted);
      font-weight: 400;
      opacity: 0.65;
    }

    .brand-partner {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      color: var(--sf-muted);
      font-weight: 500;
    }

    .status-pill {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 11.5px;
      font-weight: 600;
      letter-spacing: 0.01em;
      color: var(--sf-tone);
      background: var(--sf-tone-soft);
      border: 1px solid var(--sf-tone-border);
      white-space: nowrap;
      flex-shrink: 0;
    }

    .status-dot {
      width: 6px;
      height: 6px;
      border-radius: 999px;
      background: var(--sf-tone);
      box-shadow: 0 0 8px var(--sf-tone);
    }

    .card.is-ok .status-dot {
      animation: sf-pulse 2.2s ease-in-out infinite;
    }

    .hero {
      display: flex;
      align-items: flex-start;
      gap: 14px;
    }

    .hero-icon {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      width: 40px;
      height: 40px;
      border-radius: 12px;
      background: var(--sf-tone-soft);
      border: 1px solid var(--sf-tone-border);
      color: var(--sf-tone);
      flex-shrink: 0;
      margin-top: 2px;
    }

    h1 {
      margin: 0 0 6px;
      font-size: 19px;
      font-weight: 600;
      line-height: 1.3;
      letter-spacing: -0.02em;
      color: var(--sf-text);
    }

    .detail {
      margin: 0;
      font-size: 13.5px;
      line-height: 1.62;
      color: var(--sf-muted);
    }

    .card-footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      padding: 13px 28px;
      border-top: 1px solid var(--sf-border-subtle);
      background: var(--sf-recessed);
      font-size: 11.5px;
      color: var(--sf-muted);
    }

    .meta-tag {
      font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, monospace;
      font-size: 11px;
      letter-spacing: -0.01em;
      opacity: 0.9;
    }

    .shortcut {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      white-space: nowrap;
      flex-shrink: 0;
    }

    kbd {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 20px;
      height: 20px;
      padding: 0 5px;
      border-radius: 6px;
      border: 1px solid var(--sf-kbd-border);
      background: var(--sf-kbd-bg);
      font-family: ui-monospace, SFMono-Regular, "SF Mono", Menlo, monospace;
      font-size: 10.5px;
      font-weight: 600;
      color: var(--sf-text);
    }

    .orb-spin {
      transform-origin: 24px 24px;
      animation: sf-spin 11s linear infinite;
    }

    .orb-counter {
      transform-origin: 24px 24px;
      animation: sf-counter 16s linear infinite;
    }

    @keyframes sf-spin {
      from { transform: rotate(0deg); }
      to { transform: rotate(360deg); }
    }

    @keyframes sf-counter {
      from { transform: rotate(0deg); }
      to { transform: rotate(-360deg); }
    }

    @keyframes sf-pulse {
      0%, 100% { opacity: 1; transform: scale(1); }
      50% { opacity: 0.45; transform: scale(0.86); }
    }

    @media (prefers-reduced-motion: reduce) {
      .orb-spin, .orb-counter, .card.is-ok .status-dot { animation: none; }
    }

    @media (max-width: 440px) {
      .card-body { padding: 22px 20px 18px; }
      .card-footer { padding: 12px 20px; flex-wrap: wrap; }
    }

    .ambient-canvas {
      position: fixed;
      inset: 0;
      width: 100%;
      height: 100%;
      pointer-events: none;
      z-index: 0;
    }

    body.has-gl .ambient-ring {
      display: none;
    }
  </style>
</head>
<body>
  <canvas id="sf-ambient" class="ambient-canvas" aria-hidden="true"></canvas>
  <canvas id="sf-particles" class="ambient-canvas" aria-hidden="true"></canvas>
  <div class="ambient-ring" aria-hidden="true"></div>
  <main class="card ${statusClass}" role="main">
    <div class="card-body">
      <header class="brand-row">
        <div class="brand-lockup">
          <span class="orb-wrap" aria-hidden="true">
            <svg width="22" height="22" viewBox="0 0 48 48" fill="none">
              <circle cx="24" cy="24" r="19.5" stroke="currentColor" stroke-opacity="0.16" stroke-width="2.1" />
              <g class="orb-spin">
                <path d="M 24 4.5 A 19.5 19.5 0 0 1 43.2 21.2" stroke="currentColor" stroke-opacity="0.92" stroke-width="2.8" stroke-linecap="round" />
                <path d="M 24 43.5 A 19.5 19.5 0 0 1 6.2 31.8" stroke="currentColor" stroke-opacity="0.48" stroke-width="2.2" stroke-linecap="round" />
                <circle cx="43.2" cy="21.2" r="2.2" fill="currentColor" />
              </g>
              <g transform="rotate(-22 24 24)">
                <g class="orb-counter">
                  <ellipse cx="24" cy="24" rx="17.5" ry="6.6" stroke="currentColor" stroke-opacity="0.78" stroke-width="2" stroke-dasharray="34 12 18 14" />
                </g>
              </g>
              <circle cx="24" cy="24" r="4.5" fill="currentColor" fill-opacity="0.14" stroke="currentColor" stroke-opacity="0.75" stroke-width="1.6" />
            </svg>
          </span>
          <div class="brand-names">
            <span>Spacefold Desk</span>
            <span class="brand-sep" aria-hidden="true">×</span>
            <span class="brand-partner">
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" aria-hidden="true">
                <circle cx="12" cy="12" r="9.5" stroke="currentColor" stroke-width="1.7" stroke-opacity="0.7" />
                <path d="M5.6 14.8 L9.2 18.4 M4.6 11.4 L12.6 19.4 M6.4 8.2 L15.8 17.6" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" />
              </svg>
              <span>Linear</span>
            </span>
          </div>
        </div>
        <span class="status-pill">
          <span class="status-dot" aria-hidden="true"></span>
          <span>${badgeText}</span>
        </span>
      </header>

      <section class="hero">
        <span class="hero-icon" aria-hidden="true">
          ${
            options.ok
              ? '<svg width="20" height="20" viewBox="0 0 24 24" fill="none"><path d="M5.5 12.5 L10 17 L18.5 7.5" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" /></svg>'
              : '<svg width="20" height="20" viewBox="0 0 24 24" fill="none"><path d="M12 8.2 V13.2 M12 16.6 H12.01" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" /><circle cx="12" cy="12" r="9" stroke="currentColor" stroke-width="1.8" stroke-opacity="0.55" /></svg>'
          }
        </span>
        <div>
          <h1>${escapeHtml(options.heading)}</h1>
          <p class="detail">${escapeHtml(options.detail)}</p>
        </div>
      </section>
    </div>

    <footer class="card-footer">
      <span class="meta-tag">${footerHint}</span>
      <span class="shortcut"><kbd>⌘W</kbd><span>${shortcutHint}</span></span>
    </footer>
  </main>
  <script nonce="${safeNonce}">
  (function () {
    var glCanvas = document.getElementById('sf-ambient');
    var pCanvas = document.getElementById('sf-particles');
    if (!glCanvas || !pCanvas) return;

    var gl = null;
    try {
      gl = glCanvas.getContext('webgl2', {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        powerPreference: 'low-power',
        preserveDrawingBuffer: false
      });
    } catch (_) {
      gl = null;
    }
    if (!gl) {
      glCanvas.style.display = 'none';
      pCanvas.style.display = 'none';
      return;
    }

    var vertSrc = ${vertSrcJson};
    var fragSrc = ${fragSrcJson};

    function compile(type, src) {
      var s = gl.createShader(type);
      if (!s) return null;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        gl.deleteShader(s);
        return null;
      }
      return s;
    }

    var vs = compile(gl.VERTEX_SHADER, vertSrc);
    var fs = compile(gl.FRAGMENT_SHADER, fragSrc);
    if (!vs || !fs) {
      glCanvas.style.display = 'none';
      pCanvas.style.display = 'none';
      return;
    }
    var prog = gl.createProgram();
    if (!prog) return;
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    gl.linkProgram(prog);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      gl.deleteProgram(prog);
      glCanvas.style.display = 'none';
      pCanvas.style.display = 'none';
      return;
    }

    var buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    var posLoc = gl.getAttribLocation(prog, 'aPosition');
    if (posLoc >= 0) {
      gl.enableVertexAttribArray(posLoc);
      gl.vertexAttribPointer(posLoc, 2, gl.FLOAT, false, 0, 0);
    }

    var uSize = gl.getUniformLocation(prog, 'uSize');
    var uTime = gl.getUniformLocation(prog, 'uTime');
    var uIsDark = gl.getUniformLocation(prog, 'uIsDark');
    document.body.classList.add('has-gl');

    var pCtx = null;
    try { pCtx = pCanvas.getContext('2d'); } catch (_) { pCtx = null; }

    function halton(idx, base) {
      var f = 1, r = 0, i = idx;
      while (i > 0) { f /= base; r += f * (i % base); i = Math.floor(i / base); }
      return r;
    }

    var sparks = [];
    for (var i = 1; i <= 48; i++) {
      sparks.push({
        fx: halton(i, 2),
        fy: halton(i, 3),
        vx: (halton(i, 5) - 0.5) * 0.008,
        vy: (halton(i, 7) - 0.5) * 0.006,
        size: 0.7 + halton(i, 11) * 1.35,
        freq: 0.8 + halton(i, 13) * 2.1,
        phase: halton(i, 17) * 6.283
      });
    }

    var embers = [];
    for (var j = 1; j <= 36; j++) {
      embers.push({
        angle: halton(j, 2) * 6.283,
        offset: halton(j, 3),
        speed: 0.042 + halton(j, 5) * 0.048,
        maxR: 0.34 + halton(j, 7) * 0.38,
        twist: 1.55 + halton(j, 11) * 1.45,
        size: 0.9 + halton(j, 13) * 1.05,
        ecc: 0.56 + halton(j, 17) * 0.30,
        tilt: -0.26 + (halton(j, 19) - 0.5) * 0.32
      });
    }

    var lightMql = window.matchMedia ? window.matchMedia('(prefers-color-scheme: light)') : null;
    var motionMql = window.matchMedia ? window.matchMedia('(prefers-reduced-motion: reduce)') : null;
    var targetDark = lightMql && lightMql.matches ? 0 : 1;
    var currentDark = targetDark;
    var reduced = motionMql ? motionMql.matches : false;

    var width = 1, height = 1, cssW = 1, cssH = 1, dpr = 1;
    var elapsed = 12.0, lastMs = 0, rafId = null, timerId = null;

    function resize() {
      dpr = Math.min(window.devicePixelRatio || 1, 1.25);
      cssW = Math.max(1, window.innerWidth || 1);
      cssH = Math.max(1, window.innerHeight || 1);
      var nw = Math.max(1, Math.round(cssW * dpr));
      var nh = Math.max(1, Math.round(cssH * dpr));
      if (nw !== width || nh !== height) {
        width = nw; height = nh;
        glCanvas.width = nw; glCanvas.height = nh;
        gl.viewport(0, 0, nw, nh);
        pCanvas.width = nw; pCanvas.height = nh;
      }
    }

    function spiralPt(cx, cy, reach, horizonR, em, ph) {
      var u = Math.min(1, Math.max(0, ph));
      var r = horizonR * 1.04 + (1 - Math.pow(u, 1.65)) * reach * em.maxR;
      var ang = em.angle + u * em.twist * 6.283;
      var lx = Math.cos(ang) * r;
      var ly = Math.sin(ang) * r * em.ecc;
      var ct = Math.cos(em.tilt), st = Math.sin(em.tilt);
      return [cx + lx * ct - ly * st, cy + lx * st + ly * ct];
    }

    function paintParticles(t, dark) {
      if (!pCtx) return;
      pCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
      pCtx.clearRect(0, 0, cssW, cssH);
      var minDim = Math.min(cssW, cssH);
      var cx = cssW * (0.80 + 0.006 * Math.sin(t * 0.21));
      var cy = cssH * (0.79 + 0.007 * Math.cos(t * 0.17));
      var horizonR = (minDim / 1.38) * 0.132;
      var reach = minDim * 0.88;
      var rgb = dark ? '232,236,246' : '24,25,34';
      var coreRgb = dark ? '255,255,255' : '15,15,21';

      pCtx.save();
      pCtx.globalCompositeOperation = dark ? 'lighter' : 'source-over';

      for (var s = 0; s < sparks.length; s++) {
        var sp = sparks[s];
        var x = (((sp.fx + sp.vx * t) % 1) + 1) % 1 * cssW;
        var y = (((sp.fy + sp.vy * t) % 1) + 1) % 1 * cssH;
        var dx = x - cx, dy = y - cy;
        var dist = Math.hypot(dx, dy);
        if (dist < horizonR * 1.05) continue;
        var vMask = dark ? 1 : Math.min(1, Math.max(0, (y / cssH - 0.34) / 0.42));
        if (vMask <= 0.01) continue;
        var tw = 0.34 + 0.66 * (0.5 + 0.5 * Math.sin(t * sp.freq + sp.phase));
        var a = (dark ? 0.50 : 0.24) * tw * vMask;
        pCtx.fillStyle = 'rgba(' + rgb + ',' + (a * 0.28).toFixed(3) + ')';
        pCtx.beginPath();
        pCtx.arc(x, y, sp.size * 2.4, 0, 6.283);
        pCtx.fill();
        pCtx.fillStyle = 'rgba(' + coreRgb + ',' + a.toFixed(3) + ')';
        pCtx.beginPath();
        pCtx.arc(x, y, sp.size, 0, 6.283);
        pCtx.fill();
      }

      pCtx.lineCap = 'round';
      pCtx.lineJoin = 'round';
      for (var e = 0; e < embers.length; e++) {
        var em = embers[e];
        var ph = (((t * em.speed + em.offset) % 1) + 1) % 1;
        var fade = Math.min(1, ph / 0.16) * Math.min(1, (1 - ph) / 0.14);
        if (fade <= 0.02) continue;
        var span = 0.048 + 0.036 * ph;
        var pts = [];
        for (var k = 0; k <= 5; k++) {
          pts.push(spiralPt(cx, cy, reach, horizonR, em, Math.max(0, ph - span * (1 - k / 5))));
        }
        var head = pts[5];
        var headR = em.size * (0.72 + 0.34 * (1 - ph * 0.4));
        var baseA = (dark ? 0.68 : 0.36) * fade;

        pCtx.beginPath();
        pCtx.moveTo(pts[0][0], pts[0][1]);
        for (var k1 = 1; k1 <= 2; k1++) {
          pCtx.quadraticCurveTo(pts[k1 - 1][0], pts[k1 - 1][1], (pts[k1 - 1][0] + pts[k1][0]) * 0.5, (pts[k1 - 1][1] + pts[k1][1]) * 0.5);
        }
        pCtx.lineTo(pts[2][0], pts[2][1]);
        pCtx.strokeStyle = 'rgba(' + rgb + ',' + (baseA * 0.20).toFixed(3) + ')';
        pCtx.lineWidth = Math.max(0.55, headR * 0.55);
        pCtx.stroke();

        pCtx.beginPath();
        pCtx.moveTo(pts[2][0], pts[2][1]);
        for (var k2 = 3; k2 <= 5; k2++) {
          pCtx.quadraticCurveTo(pts[k2 - 1][0], pts[k2 - 1][1], (pts[k2 - 1][0] + pts[k2][0]) * 0.5, (pts[k2 - 1][1] + pts[k2][1]) * 0.5);
        }
        pCtx.lineTo(head[0], head[1]);
        pCtx.strokeStyle = 'rgba(' + rgb + ',' + (baseA * 0.58).toFixed(3) + ')';
        pCtx.lineWidth = Math.max(0.8, headR * 0.92);
        pCtx.stroke();

        pCtx.fillStyle = 'rgba(' + rgb + ',' + (baseA * 0.32).toFixed(3) + ')';
        pCtx.beginPath();
        pCtx.arc(head[0], head[1], headR * 2.2, 0, 6.283);
        pCtx.fill();

        pCtx.fillStyle = 'rgba(' + coreRgb + ',' + Math.min(1, baseA * 1.05).toFixed(3) + ')';
        pCtx.beginPath();
        pCtx.arc(head[0], head[1], headR * 0.9, 0, 6.283);
        pCtx.fill();
      }
      pCtx.restore();
    }

    function draw() {
      if (gl.isContextLost()) return;
      gl.useProgram(prog);
      if (uSize) gl.uniform2f(uSize, width, height);
      if (uTime) gl.uniform1f(uTime, elapsed);
      if (uIsDark) gl.uniform1f(uIsDark, currentDark);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      paintParticles(elapsed, currentDark >= 0.5);
    }

    function stop() {
      if (rafId !== null) { cancelAnimationFrame(rafId); rafId = null; }
      if (timerId !== null) { clearTimeout(timerId); timerId = null; }
      lastMs = 0;
    }

    function tick(now) {
      rafId = null;
      if (document.hidden || reduced) return;
      if (lastMs > 0) {
        var dt = Math.min(0.1, Math.max(0, (now - lastMs) / 1000));
        elapsed = (elapsed + dt) % 3600;
        var diff = targetDark - currentDark;
        if (Math.abs(diff) > 0.002) currentDark += diff * Math.min(1, dt * 7.5);
        else currentDark = targetDark;
      }
      lastMs = now;
      draw();
      var transitioning = Math.abs(targetDark - currentDark) > 0.002;
      if (transitioning) {
        rafId = requestAnimationFrame(tick);
      } else {
        timerId = setTimeout(function () {
          timerId = null;
          if (!document.hidden && !reduced && rafId === null) {
            rafId = requestAnimationFrame(tick);
          }
        }, 33);
      }
    }

    function start() {
      resize();
      if (reduced) {
        stop();
        currentDark = targetDark;
        draw();
        return;
      }
      if (document.hidden) { stop(); return; }
      draw();
      if (rafId === null && timerId === null) {
        lastMs = 0;
        rafId = requestAnimationFrame(tick);
      }
    }

    if (lightMql && lightMql.addEventListener) {
      lightMql.addEventListener('change', function (ev) {
        targetDark = ev.matches ? 0 : 1;
        if (reduced) { currentDark = targetDark; draw(); }
        else start();
      });
    }
    if (motionMql && motionMql.addEventListener) {
      motionMql.addEventListener('change', function (ev) {
        reduced = ev.matches;
        start();
      });
    }
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) stop();
      else start();
    });
    window.addEventListener('resize', function () {
      resize();
      if (reduced) draw();
    });
    glCanvas.addEventListener('webglcontextlost', function (ev) {
      ev.preventDefault();
      stop();
      document.body.classList.remove('has-gl');
      glCanvas.style.display = 'none';
      pCanvas.style.display = 'none';
    });

    start();
  })();
  </script>
</body>
</html>`;
}

interface ExtractedMcpResult {
  readonly ok: true;
  readonly payloads: readonly unknown[];
}

interface ExtractedMcpError {
  readonly ok: false;
  readonly message: string;
}

function extractMcpToolResult(rawBody: string): ExtractedMcpResult | ExtractedMcpError {
  const trimmed = rawBody.trim();
  if (!trimmed) return { ok: true, payloads: [] };

  const envelopes: unknown[] = [];
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      envelopes.push(JSON.parse(trimmed));
    } catch {
      // Fall through to SSE line parser
    }
  } else {
    for (const line of trimmed.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const dataStr = line.slice(5).trim();
      if (!dataStr || dataStr === '[DONE]') continue;
      try {
        envelopes.push(JSON.parse(dataStr));
      } catch {
        // Ignore malformed SSE event line
      }
    }
  }

  const extracted: unknown[] = [];
  for (const env of envelopes) {
    if (typeof env !== 'object' || env === null) continue;
    const rec = env as Record<string, unknown>;
    const rpcErr = rec['error'];
    if (typeof rpcErr === 'object' && rpcErr !== null) {
      const msg = (rpcErr as Record<string, unknown>)['message'];
      return {
        ok: false,
        message: typeof msg === 'string' && msg.trim().length > 0 ? msg.trim() : 'Linear MCP 返回错误',
      };
    }
    const result = rec['result'];
    if (typeof result !== 'object' || result === null) continue;
    const resRec = result as Record<string, unknown>;
    if (resRec['isError'] === true) {
      const content = resRec['content'];
      let errText = 'Linear MCP 工具调用失败';
      if (Array.isArray(content)) {
        for (const block of content) {
          if (typeof block === 'object' && block !== null) {
            const textVal = (block as Record<string, unknown>)['text'];
            if (typeof textVal === 'string' && textVal.trim().length > 0) {
              errText = textVal.trim();
              break;
            }
          }
        }
      }
      return { ok: false, message: errText };
    }
    if ('structuredContent' in resRec && resRec['structuredContent'] !== undefined) {
      extracted.push(resRec['structuredContent']);
    }
    const content = resRec['content'];
    if (Array.isArray(content)) {
      for (const block of content) {
        if (typeof block !== 'object' || block === null) continue;
        const textVal = (block as Record<string, unknown>)['text'];
        if (typeof textVal === 'string' && textVal.trim().length > 0) {
          try {
            extracted.push(JSON.parse(textVal));
          } catch {
            // Keep raw text only if JSON parse fails
            extracted.push(textVal);
          }
        }
      }
    }
  }
  return { ok: true, payloads: extracted };
}

function parseTeamsFromUnknown(payloads: readonly unknown[]): MaintenanceLinearTeam[] {
  const out: MaintenanceLinearTeam[] = [];
  const seen = new Set<string>();
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (typeof node !== 'object' || node === null) return;
    const rec = node as Record<string, unknown>;
    const key = typeof rec['key'] === 'string' ? rec['key'].trim() : '';
    const name = typeof rec['name'] === 'string' ? rec['name'].trim() : '';
    const id = typeof rec['id'] === 'string' ? rec['id'].trim() : key;
    if (key.length > 0 && name.length > 0 && /^[A-Za-z0-9_-]{1,32}$/.test(key) && !seen.has(key)) {
      seen.add(key);
      out.push({ id: id || key, key, name });
    }
    for (const containerKey of ['teams', 'nodes', 'items', 'data']) {
      if (containerKey in rec) {
        visit(rec[containerKey]);
      }
    }
  };
  for (const p of payloads) visit(p);
  return out;
}

function parseIssuesFromUnknown(
  payloads: readonly unknown[],
  teamKey: string,
): TrackerConflictEntry[] {
  const out: TrackerConflictEntry[] = [];
  const seen = new Set<string>();
  const prefix = `${teamKey.toUpperCase()}-`;

  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (typeof node !== 'object' || node === null) return;
    const rec = node as Record<string, unknown>;
    const rawId = typeof rec['id'] === 'string' ? rec['id'].trim() : '';
    const identifier =
      typeof rec['identifier'] === 'string' && rec['identifier'].trim().length > 0
        ? rec['identifier'].trim()
        : typeof rec['key'] === 'string' && rec['key'].trim().length > 0
          ? rec['key'].trim()
          : /^[A-Za-z0-9_]+-\d+$/.test(rawId)
            ? rawId
            : '';
    const title = typeof rec['title'] === 'string' ? rec['title'].trim() : '';
    if (identifier.length > 0 && title.length > 0 && !seen.has(identifier)) {
      // If teamKey filter is present and identifier looks like TEAM-123, enforce match
      if (!teamKey || !identifier.includes('-') || identifier.toUpperCase().startsWith(prefix)) {
        const stateObj =
          typeof rec['state'] === 'object' && rec['state'] !== null
            ? (rec['state'] as Record<string, unknown>)
            : null;
        const statusStr =
          typeof rec['status'] === 'string'
            ? rec['status'].trim()
            : typeof stateObj?.['name'] === 'string'
              ? stateObj['name'].trim()
              : 'Active';
        const stateType =
          typeof rec['statusType'] === 'string'
            ? rec['statusType'].toLowerCase()
            : typeof stateObj?.['type'] === 'string'
              ? stateObj['type'].toLowerCase()
              : '';
        const lowerStatus = statusStr.toLowerCase();
        const isTerminal =
          stateType === 'completed' ||
          stateType === 'canceled' ||
          lowerStatus === 'done' ||
          lowerStatus === 'completed' ||
          lowerStatus === 'canceled' ||
          lowerStatus === 'cancelled' ||
          lowerStatus === 'duplicate';
        if (!isTerminal) {
          seen.add(identifier);
          out.push({
            key: identifier,
            title,
            status: statusStr || 'Active',
            url: typeof rec['url'] === 'string' && rec['url'].trim().length > 0 ? rec['url'].trim() : null,
            files: [],
            kind: 'issue',
          });
        }
      }
    }
    for (const containerKey of ['issues', 'nodes', 'items', 'data']) {
      if (containerKey in rec) {
        visit(rec[containerKey]);
      }
    }
  };
  for (const p of payloads) visit(p);
  return out;
}

export interface LinearOAuthServiceDeps {
  readonly baseDir: string;
  readonly secretStore: MaintenanceSecretStore;
  readonly safeStorage?: SafeStorageLike;
  readonly fetchImpl?: FetchLike;
  readonly openExternalUrl: (url: string) => Promise<void> | void;
  readonly discoveryUrl?: string;
  readonly graphqlEndpoint?: string;
  readonly mcpEndpoint?: string;
  readonly allowCustomEndpointsForTests?: boolean;
  readonly oauthTimeoutMs?: number;
  readonly httpTimeoutMs?: number;
  readonly now?: () => number;
}

interface PendingOAuthLogin {
  readonly id: symbol;
  readonly cancel: (reason?: string) => void;
}

interface ResolvedLinearCredential {
  readonly mode: 'oauth' | 'api_key';
  readonly token: string;
  readonly authEpoch: number;
  readonly oauthRecord?: StoredOAuthCredential;
}

/**
 * Open-source zero-secret Linear OAuth 2.1 (RFC 7591 Dynamic Client Registration + PKCE S256)
 * authentication & dual-transport read client (GraphQL primary + MCP readonly fallback).
 *
 * Credentials are stored atomically at 0o600 encrypted via `safeStorage`.
 */
export class LinearOAuthService {
  private readonly oauthFilePath: string;
  private readonly secretStore: MaintenanceSecretStore;
  private readonly safeStorage?: SafeStorageLike;
  private readonly fetchImpl: FetchLike;
  private readonly openExternalUrl: (url: string) => Promise<void> | void;
  private readonly discoveryUrl: string;
  private readonly graphqlEndpoint: string;
  private readonly mcpEndpoint: string;
  private readonly allowCustomEndpointsForTests: boolean;
  private readonly oauthTimeoutMs: number;
  private readonly httpTimeoutMs: number;
  private readonly nowFn: () => number;

  private writeQueue: Promise<void> = Promise.resolve();
  private authEpoch = 0;
  private pendingLogin: PendingOAuthLogin | null = null;
  private cachedDecryptedOAuth: {
    readonly raw: string;
    readonly record: StoredOAuthCredential;
  } | null = null;
  private failedDecryptRaw: string | null = null;
  private refreshInFlight: {
    readonly epoch: number;
    readonly promise: Promise<StoredOAuthCredential | null>;
  } | null = null;

  constructor(deps: LinearOAuthServiceDeps) {
    this.oauthFilePath = join(deps.baseDir, LINEAR_OAUTH_FILE);
    this.secretStore = deps.secretStore;
    this.safeStorage = deps.safeStorage;
    this.fetchImpl = deps.fetchImpl ?? fetch;
    this.openExternalUrl = deps.openExternalUrl;
    this.discoveryUrl = deps.discoveryUrl ?? DEFAULT_LINEAR_DISCOVERY_URL;
    this.graphqlEndpoint = deps.graphqlEndpoint ?? DEFAULT_LINEAR_GRAPHQL_URL;
    this.mcpEndpoint = deps.mcpEndpoint ?? DEFAULT_LINEAR_MCP_READONLY_URL;
    this.allowCustomEndpointsForTests = deps.allowCustomEndpointsForTests ?? false;
    this.oauthTimeoutMs = deps.oauthTimeoutMs ?? DEFAULT_OAUTH_TIMEOUT_MS;
    this.httpTimeoutMs = deps.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS;
    this.nowFn = deps.now ?? (() => Date.now());
  }

  async drainWrites(): Promise<void> {
    await this.writeQueue.catch(() => undefined);
  }

  dispose(): void {
    this.cancelPendingOAuth('应用正在退出');
  }

  cancelPendingOAuth(reason = '已取消 Linear 浏览器登录'): boolean {
    if (!this.pendingLogin) return false;
    const current = this.pendingLogin;
    this.pendingLogin = null;
    current.cancel(reason);
    return true;
  }

  private assertTrustedEndpoint(rawUrl: string, label: string): string {
    if (this.allowCustomEndpointsForTests) {
      return rawUrl;
    }
    if (!isTrustedLinearHttpsUrl(rawUrl)) {
      throw new Error(`拒绝访问非 Linear 官方 HTTPS 端点（${label}）`);
    }
    return rawUrl;
  }

  private async readStoredOAuth(): Promise<StoredOAuthCredential | null> {
    let raw: string;
    try {
      raw = await readFile(this.oauthFilePath, 'utf8');
    } catch {
      this.cachedDecryptedOAuth = null;
      this.failedDecryptRaw = null;
      return null;
    }
    if (this.cachedDecryptedOAuth && this.cachedDecryptedOAuth.raw === raw) {
      return this.cachedDecryptedOAuth.record;
    }
    if (this.failedDecryptRaw === raw) {
      return null;
    }
    let parsedEnvelope: unknown;
    try {
      parsedEnvelope = JSON.parse(raw);
    } catch {
      return null;
    }
    const envCheck = StoredEncryptedEnvelopeSchema.safeParse(parsedEnvelope);
    if (!envCheck.success) return null;

    const buf = Buffer.from(envCheck.data.data, 'base64');
    if (buf.length === 0) return null;

    let decodedJsonText: string;
    try {
      if (envCheck.data.mode === 'safeStorage') {
        if (!this.safeStorage || !this.safeStorage.isEncryptionAvailable()) {
          return null;
        }
        decodedJsonText = this.safeStorage.decryptString(buf);
      } else {
        decodedJsonText = buf.toString('utf8');
      }
    } catch {
      // Memoize decrypt failure for this exact ciphertext to avoid hammering macOS Keychain on polls
      this.cachedDecryptedOAuth = null;
      this.failedDecryptRaw = raw;
      return null;
    }

    let payload: unknown;
    try {
      payload = JSON.parse(decodedJsonText);
    } catch {
      return null;
    }
    const check = StoredOAuthCredentialSchema.safeParse(payload);
    if (!check.success) return null;
    this.failedDecryptRaw = null;
    this.cachedDecryptedOAuth = { raw, record: check.data };
    return check.data;
  }

  private enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
    const run = this.writeQueue.then(task, task);
    this.writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async writeStoredOAuthLocked(record: StoredOAuthCredential | null): Promise<void> {
    this.cachedDecryptedOAuth = null;
    this.failedDecryptRaw = null;
    if (record === null) {
      await unlink(this.oauthFilePath).catch((err: unknown) => {
        if (!isNodeErrno(err) || err.code !== 'ENOENT') {
          throw err;
        }
      });
      return;
    }

    const plaintext = JSON.stringify(record);
    let encoded:
      | { version: 1; mode: 'safeStorage'; data: string }
      | { version: 1; mode: 'plain-fallback'; data: string };

    if (this.safeStorage !== undefined) {
      if (!this.safeStorage.isEncryptionAvailable()) {
        throw new Error('系统安全钥匙串（safeStorage）当前不可用，拒绝以明文保存 Linear 授权凭证');
      }
      encoded = {
        version: 1,
        mode: 'safeStorage',
        data: this.safeStorage.encryptString(plaintext).toString('base64'),
      };
    } else {
      encoded = {
        version: 1,
        mode: 'plain-fallback',
        data: Buffer.from(plaintext, 'utf8').toString('base64'),
      };
    }

    const serialized = `${JSON.stringify(encoded)}\n`;
    await mkdir(dirname(this.oauthFilePath), { recursive: true });
    const tmpPath = `${this.oauthFilePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
    try {
      await writeFile(tmpPath, serialized, { encoding: 'utf8', mode: 0o600 });
      await chmod(tmpPath, 0o600);
      await rename(tmpPath, this.oauthFilePath);
      this.cachedDecryptedOAuth = { raw: serialized, record };
    } catch (err: unknown) {
      await unlink(tmpPath).catch(() => undefined);
      throw err;
    }
  }

  private async writeStoredOAuth(record: StoredOAuthCredential | null): Promise<void> {
    await this.enqueueWrite(() => this.writeStoredOAuthLocked(record));
  }

  private isOAuthExpiredWithoutRefresh(record: StoredOAuthCredential): boolean {
    return (
      record.expiresAtMs !== null &&
      record.refreshToken === null &&
      this.nowFn() >= record.expiresAtMs
    );
  }

  async getAuthStatus(): Promise<MaintenanceLinearAuthStatus> {
    const pendingOAuth = this.pendingLogin !== null;
    const oauth = await this.readStoredOAuth();
    if (oauth && !this.isOAuthExpiredWithoutRefresh(oauth)) {
      return {
        connected: true,
        mode: 'oauth',
        accountLabel: oauth.accountLabel,
        workspaceName: oauth.workspaceName,
        expiresAt: oauth.expiresAtMs ? new Date(oauth.expiresAtMs).toISOString() : null,
        pendingOAuth,
      };
    }

    const hasApiKey = await this.secretStore.hasLinearApiKey();
    if (hasApiKey) {
      return {
        connected: true,
        mode: 'api_key',
        accountLabel: 'Personal API Key',
        workspaceName: null,
        expiresAt: null,
        pendingOAuth,
      };
    }

    return {
      ...DEFAULT_DISCONNECTED_LINEAR_AUTH_STATUS,
      pendingOAuth,
    };
  }

  async hasAnyCredential(): Promise<boolean> {
    const status = await this.getAuthStatus();
    return status.connected;
  }

  async clearOAuthTokenOnly(): Promise<void> {
    this.authEpoch += 1;
    this.refreshInFlight = null;
    this.cancelPendingOAuth('已切换 Linear 认证方式');
    await this.writeStoredOAuth(null);
  }

  async disconnect(): Promise<MaintenanceLinearAuthStatus> {
    this.authEpoch += 1;
    this.refreshInFlight = null;
    this.cancelPendingOAuth('已断开 Linear 连接');
    await this.writeStoredOAuth(null);
    await this.secretStore.setLinearApiKey(null);
    return this.getAuthStatus();
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
    parentSignal?: AbortSignal,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.httpTimeoutMs);
    timer.unref();
    const onAbort = (): void => controller.abort();
    if (parentSignal?.aborted) {
      clearTimeout(timer);
      controller.abort();
    } else if (parentSignal) {
      parentSignal.addEventListener('abort', onAbort, { once: true });
    }
    try {
      return await this.fetchImpl(url, {
        ...init,
        redirect: 'manual',
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
      parentSignal?.removeEventListener('abort', onAbort);
    }
  }

  private async discoverEndpoints(signal?: AbortSignal): Promise<{
    readonly authorizationEndpoint: string;
    readonly tokenEndpoint: string;
    readonly registrationEndpoint: string;
    readonly revocationEndpoint: string | null;
    readonly resource: string;
  }> {
    try {
      const res = await this.fetchWithTimeout(
        this.discoveryUrl,
        {
          method: 'GET',
          headers: { Accept: 'application/json' },
        },
        signal,
      );
      if (res.ok) {
        const json: unknown = await res.json();
        const parsed = OAuthDiscoverySchema.safeParse(json);
        if (parsed.success) {
          const authEp = this.assertTrustedEndpoint(
            parsed.data.authorization_endpoint,
            'authorization_endpoint',
          );
          const tokenEp = this.assertTrustedEndpoint(parsed.data.token_endpoint, 'token_endpoint');
          const regEp = this.assertTrustedEndpoint(
            parsed.data.registration_endpoint ?? DEFAULT_LINEAR_REGISTER_ENDPOINT,
            'registration_endpoint',
          );
          const revEp = parsed.data.revocation_endpoint
            ? this.assertTrustedEndpoint(parsed.data.revocation_endpoint, 'revocation_endpoint')
            : null;
          const resource = parsed.data.resource
            ? this.assertTrustedEndpoint(parsed.data.resource, 'resource')
            : DEFAULT_LINEAR_MCP_RESOURCE;
          return {
            authorizationEndpoint: authEp,
            tokenEndpoint: tokenEp,
            registrationEndpoint: regEp,
            revocationEndpoint: revEp,
            resource,
          };
        }
      }
    } catch {
      // Fallback to verified official endpoints if discovery fails transiently
    }

    return {
      authorizationEndpoint: this.assertTrustedEndpoint(
        DEFAULT_LINEAR_AUTH_ENDPOINT,
        'authorization_endpoint',
      ),
      tokenEndpoint: this.assertTrustedEndpoint(DEFAULT_LINEAR_TOKEN_ENDPOINT, 'token_endpoint'),
      registrationEndpoint: this.assertTrustedEndpoint(
        DEFAULT_LINEAR_REGISTER_ENDPOINT,
        'registration_endpoint',
      ),
      revocationEndpoint: null,
      resource: DEFAULT_LINEAR_MCP_RESOURCE,
    };
  }

  /**
   * Executes full OAuth 2.1 Dynamic Client Registration (RFC 7591) + PKCE S256 via a temporary
   * loopback callback server on `127.0.0.1:0` and opens the system browser for user consent.
   */
  async startOAuthLogin(): Promise<{
    readonly ok: true;
    readonly status: MaintenanceLinearAuthStatus;
    readonly teams: readonly MaintenanceLinearTeam[];
    readonly warning?: string;
  } | {
    readonly ok: false;
    readonly canceled?: boolean;
    readonly message: string;
  }> {
    // Cancel any stale pending login before starting a fresh one
    this.cancelPendingOAuth('已启动新的 Linear 登录请求');

    const flowId = Symbol('linear-oauth-flow');
    const loginAbortController = new AbortController();
    let cancelReason = '已取消 Linear 浏览器登录';
    let server: Server | null = null;
    let boundHostHeader = '';
    let settled = false;
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;

    let settleCallback!: (result: {
      readonly ok: true;
      readonly code: string;
    } | {
      readonly ok: false;
      readonly canceled?: boolean;
      readonly message: string;
    }) => void;

    const callbackPromise = new Promise<
      | { readonly ok: true; readonly code: string }
      | { readonly ok: false; readonly canceled?: boolean; readonly message: string }
    >((resolve) => {
      settleCallback = resolve;
    });

    const closeCallbackServer = (forceImmediateClose = false): void => {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }
      if (server) {
        const s = server;
        server = null;
        s.close();
        if (forceImmediateClose) {
          s.closeAllConnections?.();
        } else {
          s.closeIdleConnections?.();
          const closeAllTimer = setTimeout(() => {
            s.closeAllConnections?.();
          }, 150);
          closeAllTimer.unref();
        }
      }
    };

    const finalizeCallback = (
      result:
        | { readonly ok: true; readonly code: string }
        | { readonly ok: false; readonly canceled?: boolean; readonly message: string },
      forceImmediateClose = false,
    ): void => {
      if (settled) return;
      settled = true;
      closeCallbackServer(forceImmediateClose);
      settleCallback(result);
    };

    this.pendingLogin = {
      id: flowId,
      cancel: (reason) => {
        cancelReason = reason ?? '已取消 Linear 浏览器登录';
        loginAbortController.abort();
        finalizeCallback(
          {
            ok: false,
            canceled: true,
            message: cancelReason,
          },
          true,
        );
      },
    };

    try {
      const endpoints = await this.discoverEndpoints(loginAbortController.signal);
      if (settled || loginAbortController.signal.aborted) {
        finalizeCallback({ ok: false, canceled: true, message: cancelReason }, true);
        return { ok: false, canceled: true, message: cancelReason };
      }
      const { verifier, challenge } = generatePkcePair();
      const state = randomBytes(24).toString('base64url');
      let redirectUri: string;

      const handleHttpRequest = (req: IncomingMessage, res: ServerResponse): void => {
        const sendPlain = (statusCode: number, body: string): void => {
          res.writeHead(statusCode, {
            'Content-Type': 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
            Connection: 'close',
          });
          res.end(body);
        };

        if (req.method !== 'GET') {
          sendPlain(405, 'Method Not Allowed');
          return;
        }

        const hostHeader = (req.headers.host ?? '').trim().toLowerCase();
        if (!boundHostHeader || hostHeader !== boundHostHeader) {
          sendPlain(403, 'Forbidden');
          return;
        }

        let reqUrl: URL;
        try {
          reqUrl = new URL(req.url ?? '/', `http://${boundHostHeader}`);
        } catch {
          sendPlain(400, 'Bad Request');
          return;
        }

        if (reqUrl.pathname !== '/callback') {
          sendPlain(404, 'Not Found');
          return;
        }

        const sendCallbackHtml = (
          statusCode: number,
          options: { readonly ok: boolean; readonly heading: string; readonly detail: string },
        ): void => {
          const cspNonce = randomBytes(16).toString('base64');
          const html = renderOAuthCallbackHtml({ ...options, cspNonce });
          res.writeHead(statusCode, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            Connection: 'close',
            'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${cspNonce}'`,
          });
          res.end(html);
        };

        // Verify CSRF state BEFORE inspecting ?error= or ?code=
        const returnedState = reqUrl.searchParams.get('state') ?? '';
        if (!returnedState || !safeEqualStrings(returnedState, state)) {
          sendCallbackHtml(400, {
            ok: false,
            heading: '安全校验未通过',
            detail: 'OAuth state 参数不匹配，请回到 Spacefold Desk 重新发起登录。',
          });
          finalizeCallback({ ok: false, message: 'Linear OAuth state 校验失败' });
          return;
        }

        const errParam = reqUrl.searchParams.get('error');
        const errDesc = reqUrl.searchParams.get('error_description');
        if (errParam) {
          const isDenied = errParam === 'access_denied';
          const message = isDenied
            ? '你在浏览器中拒绝了 Linear 授权请求'
            : `Linear 授权失败：${errDesc || errParam}`;
          sendCallbackHtml(400, {
            ok: false,
            heading: isDenied ? '已取消授权' : '授权失败',
            detail: message,
          });
          finalizeCallback({ ok: false, canceled: isDenied, message });
          return;
        }

        const code = reqUrl.searchParams.get('code') ?? '';
        if (!code) {
          sendCallbackHtml(400, {
            ok: false,
            heading: '缺少授权码',
            detail: 'Linear 回调未返回有效 code，请重试。',
          });
          finalizeCallback({ ok: false, message: 'Linear 回调未返回授权码' });
          return;
        }

        sendCallbackHtml(200, {
          ok: true,
          heading: 'Linear 账号已授权',
          detail: '你可以关闭此标签页并返回 Spacefold Desk 选择要同步的团队。',
        });
        finalizeCallback({ ok: true, code });
      };

      try {
        const boundServer = createServer(handleHttpRequest);
        server = boundServer;
        await new Promise<void>((resolve, reject) => {
          boundServer.once('error', reject);
          boundServer.listen(0, '127.0.0.1', () => {
            boundServer.removeListener('error', reject);
            resolve();
          });
        });
        if (settled || loginAbortController.signal.aborted) {
          finalizeCallback({ ok: false, canceled: true, message: cancelReason }, true);
          return { ok: false, canceled: true, message: cancelReason };
        }
        const addr = boundServer.address();
        if (!addr || typeof addr === 'string') {
          finalizeCallback(
            { ok: false, message: '无法在 127.0.0.1 分配本地 OAuth 回调端口' },
            true,
          );
          return { ok: false, message: '无法在 127.0.0.1 分配本地 OAuth 回调端口' };
        }
        boundHostHeader = `127.0.0.1:${addr.port}`;
        redirectUri = `http://${boundHostHeader}/callback`;
      } catch (err: unknown) {
        const msg = `启动本地 OAuth 回调监听失败：${err instanceof Error ? err.message : String(err)}`;
        finalizeCallback({ ok: false, message: msg }, true);
        return { ok: false, message: msg };
      }

      timeoutHandle = setTimeout(() => {
        loginAbortController.abort();
        finalizeCallback(
          {
            ok: false,
            canceled: true,
            message: '等待浏览器完成 Linear 授权超时（3 分钟），请重试',
          },
          true,
        );
      }, this.oauthTimeoutMs);
      timeoutHandle.unref();

      // Dynamic Client Registration (RFC 7591, public client without client_secret)
      let clientId: string;
      try {
        const regRes = await this.fetchWithTimeout(
          endpoints.registrationEndpoint,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Accept: 'application/json',
            },
            body: JSON.stringify({
              client_name: 'Spacefold Desk',
              redirect_uris: [redirectUri],
              grant_types: ['authorization_code', 'refresh_token'],
              response_types: ['code'],
              token_endpoint_auth_method: 'none',
              scope: 'read',
            }),
          },
          loginAbortController.signal,
        );
        if (settled || loginAbortController.signal.aborted) {
          finalizeCallback({ ok: false, canceled: true, message: cancelReason }, true);
          return { ok: false, canceled: true, message: cancelReason };
        }
        if (!regRes.ok) {
          finalizeCallback(
            {
              ok: false,
              message: `Linear 动态客户端注册失败 (HTTP ${regRes.status})`,
            },
            true,
          );
          return { ok: false, message: `Linear 动态客户端注册失败 (HTTP ${regRes.status})` };
        }
        const regJson: unknown = await regRes.json();
        const parsedReg = DynamicClientRegistrationResponseSchema.safeParse(regJson);
        if (!parsedReg.success) {
          finalizeCallback({ ok: false, message: 'Linear 动态注册响应缺少 client_id' }, true);
          return { ok: false, message: 'Linear 动态注册响应缺少 client_id' };
        }
        clientId = parsedReg.data.client_id;
      } catch (err: unknown) {
        if (settled || loginAbortController.signal.aborted) {
          finalizeCallback({ ok: false, canceled: true, message: cancelReason }, true);
          return { ok: false, canceled: true, message: cancelReason };
        }
        const msg = `Linear 动态注册请求异常：${err instanceof Error ? err.message : String(err)}`;
        finalizeCallback({ ok: false, message: msg }, true);
        return { ok: false, message: msg };
      }

      if (settled || loginAbortController.signal.aborted) {
        finalizeCallback({ ok: false, canceled: true, message: cancelReason }, true);
        return { ok: false, canceled: true, message: cancelReason };
      }

      // Build authorization URL and open system browser
      const authUrl = new URL(endpoints.authorizationEndpoint);
      authUrl.searchParams.set('response_type', 'code');
      authUrl.searchParams.set('client_id', clientId);
      authUrl.searchParams.set('redirect_uri', redirectUri);
      authUrl.searchParams.set('scope', 'read');
      authUrl.searchParams.set('state', state);
      authUrl.searchParams.set('code_challenge', challenge);
      authUrl.searchParams.set('code_challenge_method', 'S256');
      authUrl.searchParams.set('resource', endpoints.resource);

      try {
        await this.openExternalUrl(authUrl.toString());
      } catch (err: unknown) {
        const msg = `无法拉起系统浏览器进行 Linear 登录：${err instanceof Error ? err.message : String(err)}`;
        finalizeCallback({ ok: false, message: msg }, true);
        return { ok: false, message: msg };
      }

      const cbResult = await callbackPromise;
      if (!cbResult.ok) {
        return cbResult;
      }
      if (loginAbortController.signal.aborted || this.pendingLogin?.id !== flowId) {
        return { ok: false, canceled: true, message: cancelReason };
      }

      // Exchange authorization code + PKCE verifier (no client_secret)
      let tokenPayload: z.infer<typeof TokenResponseSchema>;
      try {
        const form = new URLSearchParams();
        form.set('grant_type', 'authorization_code');
        form.set('client_id', clientId);
        form.set('code', cbResult.code);
        form.set('redirect_uri', redirectUri);
        form.set('code_verifier', verifier);
        form.set('resource', endpoints.resource);

        const tokenRes = await this.fetchWithTimeout(
          endpoints.tokenEndpoint,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
              Accept: 'application/json',
            },
            body: form.toString(),
          },
          loginAbortController.signal,
        );
        if (loginAbortController.signal.aborted || this.pendingLogin?.id !== flowId) {
          return { ok: false, canceled: true, message: cancelReason };
        }
        if (!tokenRes.ok) {
          return {
            ok: false,
            message: `Linear 换取访问令牌失败 (HTTP ${tokenRes.status})`,
          };
        }
        const tokenJson: unknown = await tokenRes.json();
        const parsedToken = TokenResponseSchema.safeParse(tokenJson);
        if (!parsedToken.success) {
          return { ok: false, message: 'Linear 令牌响应格式异常' };
        }
        tokenPayload = parsedToken.data;
      } catch (err: unknown) {
        if (loginAbortController.signal.aborted || this.pendingLogin?.id !== flowId) {
          return { ok: false, canceled: true, message: cancelReason };
        }
        return {
          ok: false,
          message: `Linear 换取令牌网络异常：${err instanceof Error ? err.message : String(err)}`,
        };
      }

      if (loginAbortController.signal.aborted || this.pendingLogin?.id !== flowId) {
        return { ok: false, canceled: true, message: cancelReason };
      }

      const nowMs = this.nowFn();
      const record: StoredOAuthCredential = {
        version: 1,
        accessToken: tokenPayload.access_token,
        refreshToken: tokenPayload.refresh_token ?? null,
        expiresAtMs:
          typeof tokenPayload.expires_in === 'number'
            ? nowMs + Math.round(tokenPayload.expires_in * 1000)
            : null,
        clientId,
        tokenEndpoint: endpoints.tokenEndpoint,
        revocationEndpoint: endpoints.revocationEndpoint,
        scope: tokenPayload.scope ?? 'read',
        transportHint: null,
        accountLabel: null,
        workspaceName: null,
        updatedAtMs: nowMs,
      };

      try {
        const persisted = await this.enqueueWrite(async () => {
          if (loginAbortController.signal.aborted || this.pendingLogin?.id !== flowId) {
            return false;
          }
          this.authEpoch += 1;
          this.refreshInFlight = null;
          await this.writeStoredOAuthLocked(record);
          return true;
        });
        if (!persisted) {
          return { ok: false, canceled: true, message: cancelReason };
        }
        // Clear any stale legacy API key so OAuth is the single active auth source
        await this.secretStore.setLinearApiKey(null).catch(() => undefined);
      } catch (err: unknown) {
        return {
          ok: false,
          message: err instanceof Error ? err.message : '加密保存 Linear 授权凭证失败',
        };
      }

      // Login token exchange + persistence finished; clear pendingLogin before returning status
      if (this.pendingLogin?.id === flowId) {
        this.pendingLogin = null;
      }

      // Best-effort profile + teams hydration immediately after login
      const hydration = await this.hydrateProfileAndTeams();
      const status = await this.getAuthStatus();
      return {
        ok: true,
        status,
        teams: hydration.teams,
        ...(hydration.warning ? { warning: hydration.warning } : {}),
      };
    } finally {
      closeCallbackServer();
      if (this.pendingLogin?.id === flowId) {
        this.pendingLogin = null;
      }
    }
  }

  private async refreshOAuthIfNeeded(
    record: StoredOAuthCredential,
    expectedEpoch: number,
  ): Promise<StoredOAuthCredential | null> {
    if (record.expiresAtMs === null) {
      return record;
    }
    if (this.nowFn() < record.expiresAtMs - TOKEN_REFRESH_SKEW_MS) {
      return record;
    }
    if (!record.refreshToken) {
      return this.nowFn() >= record.expiresAtMs ? null : record;
    }
    if (this.refreshInFlight && this.refreshInFlight.epoch === expectedEpoch) {
      return this.refreshInFlight.promise;
    }

    const isStillUsable =
      record.expiresAtMs !== null && this.nowFn() < record.expiresAtMs - 5_000;

    const entry: {
      readonly epoch: number;
      promise: Promise<StoredOAuthCredential | null>;
    } = {
      epoch: expectedEpoch,
      promise: Promise.resolve(null),
    };

    const run = (async (): Promise<StoredOAuthCredential | null> => {
      try {
        const tokenEndpoint = this.assertTrustedEndpoint(record.tokenEndpoint, 'token_endpoint');
        const form = new URLSearchParams();
        form.set('grant_type', 'refresh_token');
        form.set('client_id', record.clientId);
        form.set('refresh_token', record.refreshToken!);

        const res = await this.fetchWithTimeout(tokenEndpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
            Accept: 'application/json',
          },
          body: form.toString(),
        });
        if (this.authEpoch !== expectedEpoch) {
          return null;
        }
        if (!res.ok) {
          // Permanent auth revocation (400/401): clear dead OAuth credential so user re-logs cleanly
          if (res.status === 400 || res.status === 401) {
            await this.enqueueWrite(async () => {
              if (this.authEpoch !== expectedEpoch) return;
              this.authEpoch += 1;
              await this.writeStoredOAuthLocked(null);
            }).catch(() => undefined);
            return null;
          }
          // Transient 5xx falls back if token is still unexpired
          if (res.status >= 500 && isStillUsable) {
            return record;
          }
          return null;
        }
        const json: unknown = await res.json();
        const parsed = TokenResponseSchema.safeParse(json);
        if (!parsed.success) {
          return isStillUsable ? record : null;
        }
        const nowMs = this.nowFn();
        const nextExpiresAtMs =
          typeof parsed.data.expires_in === 'number'
            ? nowMs + Math.round(parsed.data.expires_in * 1000)
            : null;
        const persisted = await this.enqueueWrite(async (): Promise<StoredOAuthCredential | null> => {
          if (this.authEpoch !== expectedEpoch) {
            return null;
          }
          const latestOnDisk = await this.readStoredOAuth();
          if (!latestOnDisk || latestOnDisk.clientId !== record.clientId) {
            return null;
          }
          const rotated: StoredOAuthCredential = {
            ...latestOnDisk,
            accessToken: parsed.data.access_token,
            refreshToken: parsed.data.refresh_token ?? latestOnDisk.refreshToken,
            expiresAtMs: nextExpiresAtMs,
            updatedAtMs: nowMs,
          };
          await this.writeStoredOAuthLocked(rotated);
          return rotated;
        });
        return persisted;
      } catch {
        return this.authEpoch === expectedEpoch && isStillUsable ? record : null;
      } finally {
        if (this.refreshInFlight === entry) {
          this.refreshInFlight = null;
        }
      }
    })();

    entry.promise = run;
    this.refreshInFlight = entry;
    return run;
  }

  private async resolveActiveCredential(): Promise<ResolvedLinearCredential | null> {
    const epoch = this.authEpoch;
    const oauth = await this.readStoredOAuth();
    if (oauth) {
      const fresh = await this.refreshOAuthIfNeeded(oauth, epoch);
      if (!fresh || this.authEpoch !== epoch) {
        return null;
      }
      return { mode: 'oauth', token: fresh.accessToken, authEpoch: epoch, oauthRecord: fresh };
    }
    const apiKey = await this.secretStore.getLinearApiKey();
    if (apiKey && this.authEpoch === epoch) {
      return { mode: 'api_key', token: apiKey, authEpoch: epoch };
    }
    return null;
  }

  private buildAuthHeader(cred: ResolvedLinearCredential): string {
    return cred.mode === 'oauth' ? `Bearer ${cred.token}` : cred.token;
  }

  private async updateStoredOAuthMeta(
    expectedEpoch: number,
    expectedClientId: string,
    patch: Partial<Pick<StoredOAuthCredential, 'transportHint' | 'accountLabel' | 'workspaceName'>>,
  ): Promise<void> {
    await this.enqueueWrite(async () => {
      if (this.authEpoch !== expectedEpoch) return;
      const current = await this.readStoredOAuth();
      if (!current || current.clientId !== expectedClientId) return;
      const changed =
        (patch.transportHint !== undefined && patch.transportHint !== current.transportHint) ||
        (patch.accountLabel !== undefined && patch.accountLabel !== current.accountLabel) ||
        (patch.workspaceName !== undefined && patch.workspaceName !== current.workspaceName);
      if (!changed) return;
      await this.writeStoredOAuthLocked({
        ...current,
        ...(patch.transportHint !== undefined ? { transportHint: patch.transportHint } : {}),
        ...(patch.accountLabel !== undefined ? { accountLabel: patch.accountLabel } : {}),
        ...(patch.workspaceName !== undefined ? { workspaceName: patch.workspaceName } : {}),
        updatedAtMs: this.nowFn(),
      });
    }).catch(() => undefined);
  }

  private async callMcpTool(
    accessToken: string,
    toolName: string,
    toolArgs: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<{ readonly ok: true; readonly payloads: readonly unknown[] } | {
    readonly ok: false;
    readonly status: number;
    readonly message: string;
  }> {
    const endpoint = this.assertTrustedEndpoint(this.mcpEndpoint, 'mcp_endpoint');
    const commonHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${accessToken}`,
    };

    const initRes = await this.fetchWithTimeout(
      endpoint,
      {
        method: 'POST',
        headers: commonHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'spacefold-desk', version: '0.2.0' },
          },
        }),
      },
      signal,
    );
    if (!initRes.ok) {
      return { ok: false, status: initRes.status, message: `Linear MCP 初始化失败 (HTTP ${initRes.status})` };
    }
    const sessionId = initRes.headers.get('mcp-session-id');
    // Consume init body cleanly
    await initRes.text().catch(() => '');

    const callHeaders: Record<string, string> = {
      ...commonHeaders,
      ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
    };

    const toolRes = await this.fetchWithTimeout(
      endpoint,
      {
        method: 'POST',
        headers: callHeaders,
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: toolName,
            arguments: toolArgs,
          },
        }),
      },
      signal,
    );
    if (!toolRes.ok) {
      return { ok: false, status: toolRes.status, message: `Linear MCP 调用失败 (HTTP ${toolRes.status})` };
    }
    const bodyText = await toolRes.text();
    const extracted = extractMcpToolResult(bodyText);
    if (!extracted.ok) {
      return { ok: false, status: 400, message: extracted.message };
    }
    return { ok: true, payloads: extracted.payloads };
  }

  private async hydrateProfileAndTeams(signal?: AbortSignal): Promise<{
    readonly ok: boolean;
    readonly teams: readonly MaintenanceLinearTeam[];
    readonly warning?: string;
  }> {
    const cred = await this.resolveActiveCredential();
    if (!cred) {
      return { ok: false, teams: [], warning: 'Linear 尚未授权或令牌已过期，请重新登录' };
    }

    const preferMcp = cred.mode === 'oauth' && cred.oauthRecord?.transportHint === 'mcp';

    if (!preferMcp) {
      try {
        const res = await this.fetchWithTimeout(
          this.assertTrustedEndpoint(this.graphqlEndpoint, 'graphql_endpoint'),
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: this.buildAuthHeader(cred),
            },
            body: JSON.stringify({ query: VIEWER_AND_TEAMS_QUERY }),
          },
          signal,
        );
        if (res.ok) {
          const raw: unknown = await res.json();
          const parsed = LinearViewerAndTeamsGraphqlSchema.safeParse(raw);
          if (parsed.success && (!parsed.data.errors || parsed.data.errors.length === 0)) {
            const viewer = parsed.data.data?.viewer;
            const org = parsed.data.data?.organization;
            const teams = (parsed.data.data?.teams?.nodes ?? []).map((t) => ({
              id: t.id,
              key: t.key,
              name: t.name,
            }));
            if (cred.oauthRecord) {
              const label = viewer?.name?.trim() || viewer?.email?.trim() || null;
              const wsName = org?.name?.trim() || null;
              await this.updateStoredOAuthMeta(cred.authEpoch, cred.oauthRecord.clientId, {
                transportHint: 'graphql',
                accountLabel: label,
                workspaceName: wsName,
              });
            }
            return { ok: true, teams };
          }
        } else if (cred.mode === 'api_key') {
          return {
            ok: false,
            teams: [],
            warning:
              res.status === 401 || res.status === 403
                ? 'Linear API Key 认证失败，请检查密钥是否有效'
                : `拉取 Linear 团队失败 (HTTP ${res.status})`,
          };
        }
      } catch {
        if (cred.mode === 'api_key') {
          return { ok: false, teams: [], warning: '拉取 Linear 团队网络异常' };
        }
      }
    }

    // Dual-transport MCP readonly fallback for OAuth tokens
    if (cred.mode === 'oauth') {
      try {
        const mcpRes = await this.callMcpTool(cred.token, 'list_teams', {}, signal);
        if (mcpRes.ok) {
          const teams = parseTeamsFromUnknown(mcpRes.payloads);
          if (cred.oauthRecord) {
            await this.updateStoredOAuthMeta(cred.authEpoch, cred.oauthRecord.clientId, {
              transportHint: 'mcp',
              accountLabel: cred.oauthRecord.accountLabel ?? 'Linear OAuth',
            });
          }
          return { ok: true, teams };
        }
        return {
          ok: false,
          teams: [],
          warning:
            mcpRes.status === 401 || mcpRes.status === 403
              ? 'Linear 授权令牌已失效，请重新登录'
              : mcpRes.message,
        };
      } catch {
        return { ok: false, teams: [], warning: '连接 Linear MCP 服务超时或网络异常' };
      }
    }

    return { ok: false, teams: [], warning: '无法获取 Linear 团队列表' };
  }

  async listTeams(signal?: AbortSignal): Promise<{
    readonly ok: true;
    readonly teams: readonly MaintenanceLinearTeam[];
    readonly warning?: string;
  } | {
    readonly ok: false;
    readonly message: string;
  }> {
    const res = await this.hydrateProfileAndTeams(signal);
    if (!res.ok) {
      return { ok: false, message: res.warning ?? '获取 Linear 团队失败' };
    }
    return {
      ok: true,
      teams: res.teams,
      ...(res.warning ? { warning: res.warning } : {}),
    };
  }

  async fetchActiveTeamIssues(
    teamKey: string,
    signal: AbortSignal,
  ): Promise<{
    readonly ok: boolean;
    readonly activeEntries: readonly TrackerConflictEntry[];
    readonly warning?: string;
  }> {
    const cleanTeam = teamKey.trim();
    if (!cleanTeam) {
      return {
        ok: false,
        activeEntries: [],
        warning: '项目未设置 Linear Team Key，已跳过 Linear 工单冲突检测',
      };
    }

    const cred = await this.resolveActiveCredential();
    if (!cred) {
      return {
        ok: false,
        activeEntries: [],
        warning: '尚未授权登录 Linear（或令牌已过期），已跳过 Linear 工单冲突检测',
      };
    }

    if (signal.aborted) {
      return { ok: false, activeEntries: [], warning: 'Linear 冲突检测已取消' };
    }

    const preferMcp = cred.mode === 'oauth' && cred.oauthRecord?.transportHint === 'mcp';

    if (!preferMcp) {
      try {
        const res = await this.fetchWithTimeout(
          this.assertTrustedEndpoint(this.graphqlEndpoint, 'graphql_endpoint'),
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: this.buildAuthHeader(cred),
            },
            body: JSON.stringify({
              query: ACTIVE_TEAM_ISSUES_QUERY,
              variables: { teamKey: cleanTeam },
            }),
          },
          signal,
        );

        if (res.ok) {
          const rawJson: unknown = await res.json();
          const parsed = LinearIssuesGraphqlSchema.safeParse(rawJson);
          if (parsed.success && (!parsed.data.errors || parsed.data.errors.length === 0)) {
            if (cred.oauthRecord && cred.oauthRecord.transportHint !== 'graphql') {
              await this.updateStoredOAuthMeta(cred.authEpoch, cred.oauthRecord.clientId, {
                transportHint: 'graphql',
              });
            }
            const nodes = parsed.data.data?.issues?.nodes ?? [];
            const activeEntries: TrackerConflictEntry[] = nodes.map((node) => ({
              key: node.identifier.trim(),
              title: node.title.trim(),
              status: node.state?.name?.trim() || 'Active',
              url: node.url?.trim() || null,
              files: [],
              kind: 'issue',
            }));
            return { ok: true, activeEntries };
          }
          if (cred.mode === 'api_key') {
            return {
              ok: false,
              activeEntries: [],
              warning: !parsed.success
                ? 'Linear GraphQL 响应格式无效，已跳过工单冲突检测'
                : 'Linear GraphQL 返回错误，已跳过工单冲突检测',
            };
          }
          // For OAuth tokens, GraphQL 200+errors (e.g. audience/scope error) falls through to MCP readonly
        } else if (cred.mode === 'api_key' || (res.status !== 400 && res.status !== 401 && res.status !== 403)) {
          return {
            ok: false,
            activeEntries: [],
            warning:
              res.status === 401 || res.status === 403
                ? 'Linear 认证失败，请重新登录或检查 API Key'
                : `Linear API 请求失败 (HTTP ${res.status})，已跳过工单冲突检测`,
          };
        }
      } catch {
        if (signal.aborted) {
          return {
            ok: false,
            activeEntries: [],
            warning: 'Linear 冲突检测已取消',
          };
        }
        if (cred.mode === 'api_key') {
          return {
            ok: false,
            activeEntries: [],
            warning: 'Linear API 查询超时或网络异常，已跳过工单冲突检测',
          };
        }
      }
    }

    // Fallback to official Linear MCP readonly server for OAuth tokens
    if (cred.mode === 'oauth') {
      try {
        const mcpRes = await this.callMcpTool(
          cred.token,
          'list_issues',
          {
            team: cleanTeam,
            limit: 50,
            fields: ['id', 'title', 'url', 'status', 'statusType'],
          },
          signal,
        );
        if (mcpRes.ok) {
          if (cred.oauthRecord && cred.oauthRecord.transportHint !== 'mcp') {
            await this.updateStoredOAuthMeta(cred.authEpoch, cred.oauthRecord.clientId, {
              transportHint: 'mcp',
            });
          }
          const activeEntries = parseIssuesFromUnknown(mcpRes.payloads, cleanTeam);
          return { ok: true, activeEntries };
        }
        return {
          ok: false,
          activeEntries: [],
          warning:
            mcpRes.status === 401 || mcpRes.status === 403
              ? 'Linear OAuth 授权已失效，请在同步设置中重新登录'
              : `${mcpRes.message}，已跳过工单冲突检测`,
        };
      } catch {
        return {
          ok: false,
          activeEntries: [],
          warning: signal.aborted
            ? 'Linear 冲突检测已取消'
            : 'Linear MCP 查询超时或网络异常，已跳过工单冲突检测',
        };
      }
    }

    return { ok: false, activeEntries: [], warning: 'Linear 工单查询失败，已跳过冲突检测' };
  }
}
