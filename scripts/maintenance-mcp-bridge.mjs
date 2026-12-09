#!/usr/bin/env node
/**
 * Zero-dependency stdio MCP bridge for Spacefold Desk Maintenance Board.
 *
 * Auto-discovers the live local loopback endpoint and Bearer token from
 * `~/.config/spacefold-desk/maintenance-api.json` (or env overrides:
 * `SPACEFOLD_MAINTENANCE_API_CONFIG`, `SPACEFOLD_MAINTENANCE_API_URL`,
 * `SPACEFOLD_MAINTENANCE_API_TOKEN`) on every request, so token rotations
 * and port changes work seamlessly without re-editing MCP client configs.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const DEFAULT_CONFIG_PATH = join(homedir(), '.config', 'spacefold-desk', 'maintenance-api.json');
const REQUEST_TIMEOUT_MS = 30_000;

function loadConnectionConfig() {
  const envUrl = process.env.SPACEFOLD_MAINTENANCE_API_URL?.trim();
  const envToken = process.env.SPACEFOLD_MAINTENANCE_API_TOKEN?.trim();
  if (envUrl && envToken) {
    const cleanUrl = envUrl.endsWith('/mcp') ? envUrl : `${envUrl.replace(/\/+$/, '')}/mcp`;
    return { mcpUrl: cleanUrl, token: envToken };
  }

  const configPath = process.env.SPACEFOLD_MAINTENANCE_API_CONFIG?.trim() || DEFAULT_CONFIG_PATH;
  try {
    const raw = readFileSync(configPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      typeof parsed.mcpUrl === 'string' &&
      parsed.mcpUrl.startsWith('http://127.0.0.1:') &&
      typeof parsed.token === 'string' &&
      parsed.token.length > 0
    ) {
      return { mcpUrl: parsed.mcpUrl, token: parsed.token };
    }
  } catch {
    // Fall through to descriptive error
  }
  return null;
}

function writeJsonLine(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function writeRpcError(id, code, message) {
  if (id === undefined) return;
  writeJsonLine({
    jsonrpc: '2.0',
    id,
    error: { code, message },
  });
}

async function forwardJsonRpcMessage(message) {
  const id = Object.prototype.hasOwnProperty.call(message, 'id') ? message.id : undefined;
  const config = loadConnectionConfig();
  if (!config) {
    writeRpcError(
      id,
      -32001,
      'Spacefold Desk Maintenance Open API is not running. Please launch Spacefold Desk and ensure Maintenance Open API is enabled.',
    );
    return;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  timer.unref();

  try {
    const response = await fetch(config.mcpUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.token}`,
      },
      body: JSON.stringify(message),
      signal: controller.signal,
    });

    if (response.status === 202 || response.status === 204) {
      return;
    }

    const text = await response.text();
    if (!text.trim()) {
      if (!response.ok) {
        writeRpcError(id, -32002, `Spacefold Maintenance API returned HTTP ${response.status}`);
      }
      return;
    }

    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      writeRpcError(id, -32002, `Invalid JSON response from Spacefold Maintenance API (HTTP ${response.status})`);
      return;
    }

    if (parsed && typeof parsed === 'object' && parsed.jsonrpc === '2.0') {
      if (id !== undefined) {
        writeJsonLine(parsed);
      }
      return;
    }

    if (!response.ok) {
      const errMsg =
        typeof parsed?.message === 'string'
          ? parsed.message
          : `Spacefold Maintenance API HTTP ${response.status}`;
      writeRpcError(id, -32002, errMsg);
    }
  } catch (err) {
    const reason =
      err instanceof Error && err.name === 'AbortError'
        ? 'Request timed out (30s)'
        : err instanceof Error
          ? err.message
          : String(err);
    writeRpcError(
      id,
      -32001,
      `Failed to connect to Spacefold Desk Maintenance Open API (${reason}). Make sure Spacefold Desk is running.`,
    );
  } finally {
    clearTimeout(timer);
  }
}

const rl = createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

// Serialize inbound JSON-RPC lines sequentially so initialize completes before tools/list
let queue = Promise.resolve();

rl.on('line', (rawLine) => {
  const line = rawLine.trim();
  if (!line) return;
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch {
    writeRpcError(null, -32700, 'Parse error: invalid JSON');
    return;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    writeRpcError(null, -32600, 'Invalid Request: expected JSON-RPC object');
    return;
  }
  queue = queue.then(() => forwardJsonRpcMessage(parsed)).catch(() => undefined);
});

process.stdout.on('error', () => {
  process.exit(0);
});

process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
