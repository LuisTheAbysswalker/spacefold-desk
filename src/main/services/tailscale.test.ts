import { existsSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  buildLaunchDaemonPlist,
  EMBEDDED_SOCKET_PATH,
  EMBEDDED_STATE_DIR,
  parseLocalApiPingJson,
  parseTailscalePingOutput,
  parseTailscaleStatusJson,
  TailscaleService,
} from './tailscale';

describe('tailscale parsers', () => {
  it('parses Running status JSON, prefers IPv4, strips trailing DNS dot, and sorts peers online-first', () => {
    const sample = JSON.stringify({
      BackendState: 'Running',
      MagicDNSSuffix: 'tail-example.ts.net.',
      CurrentTailnet: {
        Name: 'lu-net',
        MagicDNSSuffix: 'tail-example.ts.net.',
      },
      Self: {
        ID: 'self-1',
        HostName: 'MacBook-Pro',
        DNSName: 'macbook-pro.tail-example.ts.net.',
        OS: 'macOS',
        TailscaleIPs: ['fd7a::1', '100.64.0.10'],
        Online: true,
        Active: true,
        CurAddr: '',
        Relay: 'tok',
      },
      Peer: {
        k1: {
          ID: 'p1',
          HostName: 'zeta-offline',
          DNSName: 'zeta.tail-example.ts.net.',
          OS: 'linux',
          TailscaleIPs: ['100.64.0.10'],
          Online: false,
          Active: false,
        },
        k2: {
          ID: 'p2',
          HostName: 'beta-online',
          DNSName: 'beta.tail-example.ts.net.',
          OS: 'macOS',
          TailscaleIPs: ['100.64.0.11'],
          Online: true,
          Active: false,
        },
        k3: {
          ID: 'p3',
          HostName: 'alpha-active',
          DNSName: 'alpha.tail-example.ts.net.',
          OS: 'linux',
          TailscaleIPs: ['100.64.0.12'],
          Online: true,
          Active: true,
          CurAddr: '192.168.1.9:41641',
        },
      },
    });

    const state = parseTailscaleStatusJson(sample, 'embedded-daemon', 1_700_000_000_000);
    expect(state.status).toBe('ready');
    if (state.status !== 'ready') return;

    expect(state.engine).toBe('embedded-daemon');
    expect(state.tailnetName).toBe('lu-net');
    expect(state.magicDnsSuffix).toBe('tail-example.ts.net');
    expect(state.self?.ip).toBe('100.64.0.10');
    expect(state.self?.dnsName).toBe('macbook-pro.tail-example.ts.net');
    expect(state.peers.map((p) => p.hostName)).toEqual([
      'alpha-active',
      'beta-online',
      'zeta-offline',
    ]);
  });

  it('parses NeedsLogin and Stopped states accurately', () => {
    const loginState = parseTailscaleStatusJson(
      JSON.stringify({
        BackendState: 'NeedsLogin',
        AuthURL: 'https://login.tailscale.com/a/12345',
      }),
      'embedded-daemon',
    );
    expect(loginState).toMatchObject({
      status: 'needs_login',
      engine: 'embedded-daemon',
      authUrl: 'https://login.tailscale.com/a/12345',
    });

    const stoppedState = parseTailscaleStatusJson(
      JSON.stringify({ BackendState: 'Stopped' }),
      'system',
    );
    expect(stoppedState).toMatchObject({
      status: 'stopped',
      engine: 'system',
      backendState: 'Stopped',
    });
  });

  it('parses direct and DERP ping outputs (CLI and LocalAPI)', () => {
    const direct = parseTailscalePingOutput(
      '100.64.0.12',
      'pong from alpha (100.64.0.12) via 192.168.1.9:41641 in 2.45ms',
    );
    expect(direct).toEqual({
      status: 'ok',
      ip: '100.64.0.12',
      latencyMs: 2.5,
      direct: true,
      endpoint: '192.168.1.9:41641',
      derpRegion: '',
    });

    const derp = parseTailscalePingOutput(
      '100.64.0.13',
      'pong from beta (100.64.0.13) via DERP(tok) in 48.2ms',
    );
    expect(derp).toEqual({
      status: 'ok',
      ip: '100.64.0.13',
      latencyMs: 48.2,
      direct: false,
      endpoint: '',
      derpRegion: 'tok',
    });

    const apiDirect = parseLocalApiPingJson(
      '100.64.0.12',
      JSON.stringify({
        IP: '100.64.0.12',
        Endpoint: '10.0.0.5:41641',
        LatencySeconds: 0.0114,
      }),
    );
    expect(apiDirect).toEqual({
      status: 'ok',
      ip: '100.64.0.12',
      latencyMs: 11.4,
      direct: true,
      endpoint: '10.0.0.5:41641',
      derpRegion: '',
    });

    const apiErr = parseLocalApiPingJson(
      '100.64.0.99',
      JSON.stringify({ Err: 'timeout waiting for pong' }),
    );
    expect(apiErr).toEqual({
      status: 'error',
      ip: '100.64.0.99',
      message: 'timeout waiting for pong',
    });
  });

  it('builds LaunchDaemon plist with exact utun, socket, and statedir arguments', () => {
    const plist = buildLaunchDaemonPlist('/Library/Application Support/Spacefold/bin/spacefold-tailscaled');
    expect(plist).toContain('<string>com.spacefold.tailscaled</string>');
    expect(plist).toContain('<string>--tun=utun</string>');
    expect(plist).toContain(`<string>--socket=${EMBEDDED_SOCKET_PATH}</string>`);
    expect(plist).toContain(`<string>--statedir=${EMBEDDED_STATE_DIR}</string>`);
  });
});

describe('TailscaleService dual-engine routing & validation', () => {
  it('prefers embedded daemon LocalAPI over system CLI when socket responds', async () => {
    const localApiRequest = vi.fn().mockResolvedValue({
      statusCode: 200,
      body: JSON.stringify({
        BackendState: 'Running',
        Self: { HostName: 'desk', TailscaleIPs: ['100.100.1.2'], Online: true },
        Peer: {},
      }),
    });
    const runCommand = vi.fn();

    const service = new TailscaleService({
      fileExists: async (p) => p === EMBEDDED_SOCKET_PATH || p === '/usr/local/bin/tailscale',
      localApiRequest,
      runCommand,
    });

    const info = await service.getDaemonInfo();
    expect(info.activeEngine).toBe('embedded-daemon');
    expect(info.launchDaemonRunning).toBe(true);
    expect(info.systemTailscaleDetected).toBe(true);

    const state = await service.getStatus();
    expect(state.status).toBe('ready');
    if (state.status === 'ready') {
      expect(state.engine).toBe('embedded-daemon');
    }
    expect(runCommand).not.toHaveBeenCalled();
  });

  it('falls back to system CLI when embedded socket is absent', async () => {
    const runCommand = vi.fn().mockResolvedValue({
      stdout: JSON.stringify({
        BackendState: 'Running',
        Self: { HostName: 'sys-mac', TailscaleIPs: ['100.88.1.1'], Online: true },
        Peer: {},
      }),
      stderr: '',
    });

    const service = new TailscaleService({
      fileExists: async (p) => p === '/usr/local/bin/tailscale',
      runCommand,
    });

    const state = await service.getStatus();
    expect(state.status).toBe('ready');
    if (state.status === 'ready') {
      expect(state.engine).toBe('system');
      expect(state.self?.hostName).toBe('sys-mac');
    }
    expect(runCommand).toHaveBeenCalledWith('/usr/local/bin/tailscale', ['status', '--json'], 8000);
  });

  it('rejects invalid IP addresses in pingPeer before running any command', async () => {
    const runCommand = vi.fn();
    const localApiRequest = vi.fn();
    const service = new TailscaleService({
      fileExists: async () => true,
      localApiRequest,
      runCommand,
    });

    const bad = await service.pingPeer('--flag=1');
    expect(bad.status).toBe('error');
    const bad2 = await service.pingPeer('100.64.0.1; whoami');
    expect(bad2.status).toBe('error');
    expect(runCommand).not.toHaveBeenCalled();
    expect(localApiRequest).not.toHaveBeenCalled();
  });

  it('returns clear error if bundled spacefold-tailscaled binary is missing on install', async () => {
    const service = new TailscaleService({
      fileExists: async () => false,
    });
    const res = await service.installEmbeddedDaemon();
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.message).toContain('build-tailscaled.sh');
    }
  });

  it('deduplicates concurrent getStatus calls (singleflight) and micro-caches within 1500ms TTL', async () => {
    let clock = 1_700_000_000_000;
    let resolvePending!: (value: { statusCode: number; body: string }) => void;
    const localApiRequest = vi.fn().mockImplementation(
      () =>
        new Promise<{ statusCode: number; body: string }>((resolve) => {
          resolvePending = resolve;
        }),
    );

    const service = new TailscaleService({
      fileExists: async (p) => p === EMBEDDED_SOCKET_PATH,
      localApiRequest,
      now: () => clock,
      statusCacheTtlMs: 1500,
    });

    // Fire 5 concurrent getStatus() calls in the same millisecond
    const promises = Array.from({ length: 5 }, () => service.getStatus());

    // Wait a microtask for fileExists to resolve and hit localApiRequest once
    await Promise.resolve();
    await Promise.resolve();
    expect(localApiRequest).toHaveBeenCalledTimes(1);

    resolvePending({
      statusCode: 200,
      body: JSON.stringify({
        BackendState: 'Running',
        Self: { HostName: 'desk', TailscaleIPs: ['100.64.1.10'], Online: true },
        Peer: {},
      }),
    });

    const results = await Promise.all(promises);
    expect(results).toHaveLength(5);
    for (const st of results) {
      expect(st.status).toBe('ready');
    }

    // Subsequent call within 1500ms TTL hits micro-cache (0 additional LocalAPI calls)
    clock += 1000;
    const cached = await service.getStatus();
    expect(cached.status).toBe('ready');
    expect(localApiRequest).toHaveBeenCalledTimes(1);

    // Calling forceRefresh bypasses cache immediately
    localApiRequest.mockResolvedValueOnce({
      statusCode: 200,
      body: JSON.stringify({
        BackendState: 'Stopped',
      }),
    });
    const refreshed = await service.getStatus({ forceRefresh: true });
    expect(refreshed.status).toBe('stopped');
    expect(localApiRequest).toHaveBeenCalledTimes(2);

    // Advancing clock past 1500ms expires cache
    clock += 1501;
    localApiRequest.mockResolvedValueOnce({
      statusCode: 200,
      body: JSON.stringify({
        BackendState: 'Running',
        Self: { HostName: 'desk', TailscaleIPs: ['100.64.1.11'], Online: true },
        Peer: {},
      }),
    });
    const expired = await service.getStatus();
    expect(expired.status).toBe('ready');
    expect(localApiRequest).toHaveBeenCalledTimes(3);

    // Mutating operations (setConnected) invalidate the micro-cache immediately
    localApiRequest
      .mockResolvedValueOnce({ statusCode: 200, body: '{}' }) // isEmbeddedDaemonResponsive
      .mockResolvedValueOnce({ statusCode: 200, body: '{}' }) // PATCH /localapi/v0/prefs
      .mockResolvedValueOnce({
        statusCode: 200,
        body: JSON.stringify({ BackendState: 'Stopped' }),
      }); // next getStatus
    const toggleRes = await service.setConnected(false);
    expect(toggleRes.ok).toBe(true);
    const afterToggle = await service.getStatus();
    expect(afterToggle.status).toBe('stopped');
    expect(localApiRequest).toHaveBeenCalledTimes(6);
  });

  it('stages LaunchDaemon plist inside a private 0o700 spacefold-plist-* temp dir and cleans it up in finally', async () => {
    let observedStagingDir: string | null = null;
    let observedDirMode: number | null = null;

    const runCommand = vi.fn(async (_cmd: string, args: string[]) => {
      const script = args[1] ?? '';
      expect(script).toContain(
        "chown root:wheel '/Library/Application Support/Spacefold' '/Library/Application Support/Spacefold/bin'",
      );
      expect(script).toContain(
        "chmod 755 '/Library/Application Support/Spacefold' '/Library/Application Support/Spacefold/bin'",
      );
      const match = /cp '([^']+spacefold-plist-[^']+\.plist)'/.exec(script);
      expect(match).not.toBeNull();
      const plistPath = match![1]!;
      const dir = dirname(plistPath);
      observedStagingDir = dir;
      observedDirMode = statSync(dir).mode & 0o777;
      expect(existsSync(plistPath)).toBe(true);
      throw { stderr: 'User canceled. (-128)' };
    });

    const service = new TailscaleService({
      resourcesBinDir: '/opt/spacefold/bin',
      fileExists: async (p) => p === '/opt/spacefold/bin/spacefold-tailscaled',
      runCommand,
      sleep: async () => undefined,
    });

    const res = await service.installEmbeddedDaemon();
    expect(res).toEqual({ ok: false, message: '已取消管理员授权安装' });
    expect(observedStagingDir).not.toBeNull();
    expect(observedDirMode).toBe(0o700);
    // Temp staging dir must be recursively cleaned up even on error
    expect(existsSync(observedStagingDir!)).toBe(false);
  });
});
