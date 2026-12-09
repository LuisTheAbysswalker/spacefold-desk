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
    return { mcpUrl: cleanUrl, token: envToken, fromEnv: true };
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
      return { mcpUrl: parsed.mcpUrl, token: parsed.token, fromEnv: false };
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

async function postToEndpoint(config, message) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  timer.unref();
  try {
    return await fetch(config.mcpUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.token}`,
      },
      body: JSON.stringify(message),
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function forwardJsonRpcMessage(message) {
  const isBatch = Array.isArray(message);
  const id =
    !isBatch && Object.prototype.hasOwnProperty.call(message, 'id') ? message.id : undefined;
  let config = loadConnectionConfig();
  if (!config) {
    if (isBatch) {
      const errs = message
        .filter((entry) => entry && typeof entry === 'object' && Object.prototype.hasOwnProperty.call(entry, 'id'))
        .map((entry) => ({
          jsonrpc: '2.0',
          id: entry.id,
          error: {
            code: -32001,
            message:
              'Spacefold Desk Maintenance Open API is not running. Please launch Spacefold Desk and ensure Maintenance Open API is enabled.',
          },
        }));
      if (errs.length > 0) writeJsonLine(errs);
    } else {
      writeRpcError(
        id,
        -32001,
        'Spacefold Desk Maintenance Open API is not running. Please launch Spacefold Desk and ensure Maintenance Open API is enabled.',
      );
    }
    return;
  }

  try {
    let response = await postToEndpoint(config, message);

    // If token rotated or port restarted mid-flight, re-read discovery file once and retry
    if (response.status === 401 && !config.fromEnv) {
      const refreshed = loadConnectionConfig();
      if (
        refreshed &&
        (refreshed.token !== config.token || refreshed.mcpUrl !== config.mcpUrl)
      ) {
        config = refreshed;
        response = await postToEndpoint(config, message);
      }
    }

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

    if (Array.isArray(parsed)) {
      if (parsed.length > 0) {
        writeJsonLine(parsed);
      }
      return;
    }

    if (parsed && typeof parsed === 'object' && parsed.jsonrpc === '2.0') {
      if (id !== undefined) {
        // Preserve caller's request id even if server emitted id: null on validation error
        if (parsed.id === null && id !== null) {
          parsed.id = id;
        }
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
  const isValidObj = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed);
  const isValidBatch = Array.isArray(parsed) && parsed.length > 0;
  if (!isValidObj && !isValidBatch) {
    writeRpcError(null, -32600, 'Invalid Request: expected JSON-RPC object or non-empty array');
    return;
  }
  queue = queue.then(() => forwardJsonRpcMessage(parsed)).catch(() => undefined);
});

rl.on('close', () => {
  void queue.finally(() => {
    process.exit(0);
  });
});

process.stdout.on('error', () => {
  process.exit(0);
});

process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => process.exit(0));
