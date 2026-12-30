// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  MacSystemStatus,
  MobileCompanionStatus,
  MobilePairingResult,
  RustDeskStatus,
} from '../../shared/types';
import { App } from '../App';
import {
  ABYSS_PORTAL_FRAG_SHADER,
  ABYSS_VOID_FRAG_SHADER,
  SPACEFOLD_ORB_FRAG_SHADER,
  SpacefoldAmbientCanvas,
  SpacefoldButton,
  SpacefoldErrorBoundary,
  SpacefoldModal,
  SpacefoldOrb,
  SpacefoldPortalOverlay,
  SpacefoldProgressBar,
  type SpacefoldPortalHandle,
} from '../components/ui';
import { paintAbyssParticles } from '../components/ui/abyss-particles';
import { resetSharedOrbRendererForTest } from '../lib/orb-renderer';
import { SettingsView, type SettingsViewProps } from '../features/settings/SettingsView';
import {
  SAMPLE_DAEMON_INFO,
  SAMPLE_PREFERENCES,
  SAMPLE_RUSTDESK_EMBEDDED,
  SAMPLE_TAILSCALE_READY,
  createMockDeskApi,
} from './mockApi';

afterEach(() => {
  cleanup();
  delete window.spacefoldDesk;
  resetSharedOrbRendererForTest();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function buildSettingsProps(overrides: Partial<SettingsViewProps> = {}): SettingsViewProps {
  return {
    preferences: SAMPLE_PREFERENCES,
    tailscaleState: SAMPLE_TAILSCALE_READY,
    daemonInfo: SAMPLE_DAEMON_INFO,
    rustDeskStatus: SAMPLE_RUSTDESK_EMBEDDED,
    slackListenerState: {
      status: 'connected',
      connectedSince: Date.now() - 5_000,
      userLabel: 'lu',
      team: 'Spacefold HQ',
      lastEventAt: null,
    },
    busyDaemonAction: false,
    busyRustDeskAction: false,
    onChangeTheme: vi.fn(async () => undefined),
    onChangeSshFontSize: vi.fn(async () => undefined),
    onRefreshAll: vi.fn(async () => undefined),
    onInstallEmbeddedDaemon: vi.fn(async () => undefined),
    onUninstallEmbeddedDaemon: vi.fn(async () => undefined),
    onStartTailscaleLogin: vi.fn(async () => undefined),
    onSetTailscaleConnected: vi.fn(async () => undefined),
    onInstallEmbeddedRustDeskHost: vi.fn(async () => undefined),
    onRestartRustDeskHost: vi.fn(async () => undefined),
    onUninstallEmbeddedRustDeskHost: vi.fn(async () => undefined),
    onOpenMacPrivacySettings: vi.fn(async () => undefined),
    onRevealRustDeskHostInFinder: vi.fn(async () => undefined),
    onRunSlackDoctor: vi.fn(async () => ({
      ok: true,
      envFilePath: 'local-im-agent (.env)',
      envFileExists: true,
      dbOk: true,
      userAuthOk: true,
      socketModeOk: true,
      externalListenerRunning: false,
      missingRequiredScopes: [],
      missingRecommendedScopes: [],
    })),
    onStartLocalIm: vi.fn(async () => undefined),
    onRestartSlackListener: vi.fn(async () => undefined),
    onOpenExternalUrl: vi.fn(async () => undefined),
    onChangeSlackSyncHours: vi.fn(async () => undefined),
    onChangeSlackAgyConfig: vi.fn(async () => undefined),
    ...overrides,
  };
}

describe('WebGL2 Shaders, SpacefoldOrb & SpacefoldProgressBar', () => {
  it('ports both mobile shaders cleanly to WebGL2 #version 300 es with flipped fragCoord', () => {
    expect(ABYSS_VOID_FRAG_SHADER.startsWith('#version 300 es')).toBe(true);
    expect(ABYSS_VOID_FRAG_SHADER).toContain('vec2 fragCoord = vec2(gl_FragCoord.x, res.y - gl_FragCoord.y);');
    expect(ABYSS_VOID_FRAG_SHADER).toContain('0.80 + 0.006 * sin(t * 0.21)');
    expect(ABYSS_VOID_FRAG_SHADER).toContain('WORMHOLE_SCALE = 1.38');
    expect(ABYSS_VOID_FRAG_SHADER).toContain('for (int oy = -1; oy <= 1; oy++)');
    expect(ABYSS_VOID_FRAG_SHADER).toContain('smoothstep(1.08, 0.52, dist)');
    expect(ABYSS_VOID_FRAG_SHADER).not.toContain('FlutterFragCoord');

    expect(SPACEFOLD_ORB_FRAG_SHADER.startsWith('#version 300 es')).toBe(true);
    expect(SPACEFOLD_ORB_FRAG_SHADER).toContain('vec2 fragCoord = vec2(gl_FragCoord.x, res.y - gl_FragCoord.y);');
    expect(SPACEFOLD_ORB_FRAG_SHADER).toContain('uniform float uDpr;');
    expect(SPACEFOLD_ORB_FRAG_SHADER).toContain('float logicalMinDim = minDim / max(uDpr, 1.0);');
    expect(SPACEFOLD_ORB_FRAG_SHADER).not.toContain('FlutterFragCoord');

    expect(ABYSS_PORTAL_FRAG_SHADER.startsWith('#version 300 es')).toBe(true);
    expect(ABYSS_PORTAL_FRAG_SHADER).toContain('vec2 fragCoord = vec2(gl_FragCoord.x, res.y - gl_FragCoord.y);');
    expect(ABYSS_PORTAL_FRAG_SHADER).toContain('uniform vec2 uOrigin;');
    expect(ABYSS_PORTAL_FRAG_SHADER).toContain('uniform float uRadius;');
    expect(ABYSS_PORTAL_FRAG_SHADER).not.toContain('FlutterFragCoord');
  });

  it('keeps SpacefoldPortalOverlay idle at zero GPU cost until triggered and cleans up styles cleanly', () => {
    const portalRef: { current: SpacefoldPortalHandle | null } = { current: null };
    const getContextSpy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext');
    const { unmount } = render(<SpacefoldPortalOverlay ref={portalRef} />);

    // Zero WebGL2 contexts created while idle
    expect(getContextSpy).not.toHaveBeenCalled();
    expect(screen.getByTestId('spacefold-portal-gl')).toHaveStyle({ display: 'none' });

    const target = document.createElement('div');
    document.body.appendChild(target);
    act(() => {
      portalRef.current?.trigger({ x: 120, y: 240 }, { durationMs: 300, clipTarget: target });
    });
    expect(screen.getByTestId('spacefold-portal-gl')).toHaveStyle({ display: 'block' });
    expect(target.style.clipPath).toContain('circle(');

    act(() => {
      portalRef.current?.cancel();
    });
    const glCanvas = screen.getByTestId('spacefold-portal-gl') as HTMLCanvasElement;
    const sparksCanvas = screen.getByTestId('spacefold-portal-sparks') as HTMLCanvasElement;
    expect(glCanvas).toHaveStyle({ display: 'none' });
    expect(glCanvas.width).toBe(1);
    expect(glCanvas.height).toBe(1);
    expect(sparksCanvas.width).toBe(1);
    expect(sparksCanvas.height).toBe(1);
    expect(target.style.clipPath).toBe('');
    target.remove();
    unmount();
  });

  it('removes nested backdrop-blur from secondary SpacefoldButton and .sf-popover, and paints particles with zero per-frame CanvasGradient allocations', () => {
    render(<SpacefoldButton variant="secondary">次要按钮</SpacefoldButton>);
    const btn = screen.getByRole('button', { name: '次要按钮' });
    expect(btn.className).not.toContain('backdrop-blur');

    const tokensCss = readFileSync(resolve(__dirname, '..', 'styles', 'tokens.css'), 'utf8');
    const popoverMatch = tokensCss.match(/\.sf-popover\s*\{[^}]*\}/);
    expect(popoverMatch?.[0]).toBeTruthy();
    expect(popoverMatch?.[0]).not.toContain('backdrop-filter');

    const createLinearGradient = vi.fn();
    const createRadialGradient = vi.fn();
    const mockCtx = {
      globalCompositeOperation: 'source-over',
      globalAlpha: 1,
      lineCap: 'round',
      lineJoin: 'round',
      lineWidth: 1,
      fillStyle: '',
      strokeStyle: '',
      clearRect: vi.fn(),
      beginPath: vi.fn(),
      arc: vi.fn(),
      fill: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      quadraticCurveTo: vi.fn(),
      closePath: vi.fn(),
      stroke: vi.fn(),
      drawImage: vi.fn(),
      createLinearGradient,
      createRadialGradient,
    } as unknown as CanvasRenderingContext2D;

    paintAbyssParticles(mockCtx, 1280, 800, 14.5, true);
    paintAbyssParticles(mockCtx, 1280, 800, 15.0, false);

    expect(createLinearGradient).not.toHaveBeenCalled();
    expect(createRadialGradient).not.toHaveBeenCalled();
  });

  it('freezes SpacefoldAmbientCanvas and SharedOrbRenderer rAF loops 2s after window blur and resumes on focus', () => {
    vi.useFakeTimers();
    vi.spyOn(document, 'hasFocus').mockReturnValue(true);
    const loseContext = vi.fn();
    const drawArrays = vi.fn();
    const rafCallbacks: FrameRequestCallback[] = [];
    let rafSeq = 0;

    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafCallbacks.push(cb);
      rafSeq += 1;
      return rafSeq;
    });
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);

    const fakeGl = {
      VERTEX_SHADER: 0x8b31,
      FRAGMENT_SHADER: 0x8b30,
      COMPILE_STATUS: 0x8b81,
      LINK_STATUS: 0x8b82,
      ARRAY_BUFFER: 0x8892,
      STATIC_DRAW: 0x88e4,
      FLOAT: 0x1406,
      TRIANGLE_STRIP: 0x0005,
      COLOR_BUFFER_BIT: 0x4000,
      SCISSOR_TEST: 0x0c11,
      createShader: vi.fn(() => ({})),
      shaderSource: vi.fn(),
      compileShader: vi.fn(),
      getShaderParameter: vi.fn(() => true),
      createProgram: vi.fn(() => ({})),
      attachShader: vi.fn(),
      linkProgram: vi.fn(),
      getProgramParameter: vi.fn(() => true),
      createBuffer: vi.fn(() => ({})),
      createVertexArray: vi.fn(() => ({})),
      bindVertexArray: vi.fn(),
      bindBuffer: vi.fn(),
      bufferData: vi.fn(),
      getAttribLocation: vi.fn(() => 0),
      enableVertexAttribArray: vi.fn(),
      vertexAttribPointer: vi.fn(),
      getUniformLocation: vi.fn(() => ({})),
      enable: vi.fn(),
      scissor: vi.fn(),
      viewport: vi.fn(),
      clearColor: vi.fn(),
      clear: vi.fn(),
      useProgram: vi.fn(),
      uniform1f: vi.fn(),
      uniform2f: vi.fn(),
      uniform4f: vi.fn(),
      drawArrays,
      isContextLost: vi.fn(() => false),
      getExtension: vi.fn((name: string) =>
        name === 'WEBGL_lose_context' ? { loseContext } : null,
      ),
      deleteProgram: vi.fn(),
      deleteShader: vi.fn(),
      deleteBuffer: vi.fn(),
      deleteVertexArray: vi.fn(),
    };
    const fake2d = {
      clearRect: vi.fn(),
      drawImage: vi.fn(),
      setTransform: vi.fn(),
      beginPath: vi.fn(),
      arc: vi.fn(),
      fill: vi.fn(),
      moveTo: vi.fn(),
      lineTo: vi.fn(),
      quadraticCurveTo: vi.fn(),
      closePath: vi.fn(),
      stroke: vi.fn(),
    };

    const originalGetContext = HTMLCanvasElement.prototype.getContext;
    Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
      configurable: true,
      writable: true,
      value: (contextId: string) => {
        if (contextId === 'webgl2') return fakeGl;
        if (contextId === '2d') return fake2d;
        return null;
      },
    });

    try {
      const { unmount } = render(
        <>
          <SpacefoldAmbientCanvas />
          <SpacefoldOrb size={32} ambient />
        </>,
      );

      // Flush initial rAF callbacks
      expect(rafCallbacks.length).toBeGreaterThanOrEqual(2);
      const initialCalls = rafSpy.mock.calls.length;

      // Blur window and advance past 2000ms -> loops freeze and do not schedule further rAFs
      act(() => {
        window.dispatchEvent(new Event('blur'));
        vi.advanceTimersByTime(2100);
      });
      const countAfterFreeze = rafSpy.mock.calls.length;
      expect(countAfterFreeze).toBeGreaterThanOrEqual(initialCalls);

      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(rafSpy.mock.calls.length).toBe(countAfterFreeze);
      expect(cancelRafSpy).toHaveBeenCalled();

      // Focusing window resumes both ambient canvas & shared orb rAF loops
      act(() => {
        window.dispatchEvent(new Event('focus'));
      });
      expect(rafSpy.mock.calls.length).toBeGreaterThan(countAfterFreeze);

      unmount();
    } finally {
      Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
        configurable: true,
        writable: true,
        value: originalGetContext,
      });
      vi.useRealTimers();
    }
  });

  it('guards SpacefoldModal against IME Escape, busy dismissal, focus escape, and sets data-sf-modal-open for drag shield', () => {
    const onClose = vi.fn();
    const triggerBtn = document.createElement('button');
    triggerBtn.textContent = 'Trigger';
    document.body.appendChild(triggerBtn);
    triggerBtn.focus();

    const { container, rerender, unmount } = render(
      <SpacefoldModal
        title="测试护栏弹窗"
        busy={false}
        onClose={onClose}
        footer={<button type="button">确定按钮</button>}
      >
        <input aria-label="输入项" />
      </SpacefoldModal>,
    );

    expect(document.documentElement.getAttribute('data-sf-modal-open')).toBe('true');
    // Modal renders via createPortal into document.body (outside render container)
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();
    // Initial focus skips header close button and lands on first focusable body input
    expect(document.activeElement).toBe(screen.getByLabelText('输入项'));

    // IME composing Escape must NOT close modal
    const imeEvent = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true });
    Object.defineProperty(imeEvent, 'isComposing', { value: true });
    fireEvent(window, imeEvent);
    expect(onClose).not.toHaveBeenCalled();

    const keyCode229Event = new KeyboardEvent('keydown', { key: 'Escape', keyCode: 229, bubbles: true });
    fireEvent(window, keyCode229Event);
    expect(onClose).not.toHaveBeenCalled();

    // Tab focus trap cycles from last button back to first button inside modal
    const closeBtn = screen.getByRole('button', { name: '关闭弹窗' });
    const confirmBtn = screen.getByRole('button', { name: '确定按钮' });
    confirmBtn.focus();
    fireEvent.keyDown(window, { key: 'Tab' });
    expect(document.activeElement).toBe(closeBtn);

    fireEvent.keyDown(window, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(confirmBtn);

    // Busy mode blocks Escape, backdrop mouseDown, and close button
    rerender(
      <SpacefoldModal
        title="测试护栏弹窗"
        busy
        onClose={onClose}
        footer={<button type="button">确定按钮</button>}
      >
        <input aria-label="输入项" />
      </SpacefoldModal>,
    );
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.mouseDown(screen.getByRole('dialog', { name: '测试护栏弹窗' }));
    expect(screen.getByRole('button', { name: '关闭弹窗' })).toBeDisabled();
    expect(onClose).not.toHaveBeenCalled();

    // Non-busy Escape closes modal
    rerender(
      <SpacefoldModal
        title="测试护栏弹窗"
        busy={false}
        onClose={onClose}
        footer={<button type="button">确定按钮</button>}
      >
        <input aria-label="输入项" />
      </SpacefoldModal>,
    );
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Unmount clears data-sf-modal-open and restores focus to trigger button
    unmount();
    expect(document.documentElement.getAttribute('data-sf-modal-open')).toBeNull();
    expect(document.activeElement).toBe(triggerBtn);
    triggerBtn.remove();
  });

  it('catches render errors in SpacefoldErrorBoundary and recovers on retry', () => {
    const consoleErrSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let shouldThrow = true;
    function FlakyPanel() {
      if (shouldThrow) {
        throw new Error('simulated render crash');
      }
      return <div>恢复成功面板</div>;
    }

    try {
      render(
        <SpacefoldErrorBoundary title="面板崩溃兜底" resetLabel="立即重试">
          <FlakyPanel />
        </SpacefoldErrorBoundary>,
      );

      expect(screen.getByRole('alert')).toBeInTheDocument();
      expect(screen.getByText('面板崩溃兜底')).toBeInTheDocument();
      expect(screen.getByText(/simulated render crash/)).toBeInTheDocument();

      shouldThrow = false;
      fireEvent.click(screen.getByRole('button', { name: '立即重试' }));
      expect(screen.getByText('恢复成功面板')).toBeInTheDocument();
    } finally {
      consoleErrSpy.mockRestore();
    }
  });

  it('degrades SpacefoldAmbientCanvas & SpacefoldOrb gracefully when WebGL2 context is null (jsdom)', () => {
    const { container } = render(
      <>
        <SpacefoldAmbientCanvas />
        <SpacefoldOrb size={32} ambient />
        <SpacefoldOrb size={15} tone="amber" />
        <SpacefoldProgressBar active tone="amber" />
        <SpacefoldProgressBar value={0.45} />
      </>,
    );

    expect(screen.getByTestId('spacefold-ambient-fallback')).toBeInTheDocument();
    const svgs = container.querySelectorAll('[data-orb-mode="svg"]');
    expect(svgs.length).toBe(2);
    const bars = screen.getAllByRole('progressbar');
    expect(bars.length).toBe(2);
    expect(container.querySelector('.sf-progress-beam-amber')).toBeInTheDocument();
    expect(bars[1]).toHaveAttribute('aria-valuenow', '45');
  });

  it('uses micro-vector SVG directly without touching WebGL only when SpacefoldOrb size < 12', () => {
    const getContextSpy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext');
    const { container } = render(<SpacefoldOrb size={10} />);
    expect(container.querySelector('[data-orb-mode="svg"]')).toBeInTheDocument();
    expect(getContextSpy).not.toHaveBeenCalled();
  });

  it('shares one offscreen WebGL2 context across all SpacefoldOrbs (>= 12px) and disposes cleanly on unmount', () => {
    const deleteProgram = vi.fn();
    const deleteShader = vi.fn();
    const deleteBuffer = vi.fn();
    const deleteVertexArray = vi.fn();
    const loseContext = vi.fn();
    const drawArrays = vi.fn();
    const clearRect = vi.fn();
    const drawImage = vi.fn();
    let webgl2ContextCount = 0;

    const fakeGl = {
      VERTEX_SHADER: 0x8b31,
      FRAGMENT_SHADER: 0x8b30,
      COMPILE_STATUS: 0x8b81,
      LINK_STATUS: 0x8b82,
      ARRAY_BUFFER: 0x8892,
      STATIC_DRAW: 0x88e4,
      FLOAT: 0x1406,
      TRIANGLE_STRIP: 0x0005,
      COLOR_BUFFER_BIT: 0x4000,
      SCISSOR_TEST: 0x0c11,
      createShader: vi.fn(() => ({})),
      shaderSource: vi.fn(),
      compileShader: vi.fn(),
      getShaderParameter: vi.fn(() => true),
      createProgram: vi.fn(() => ({})),
      attachShader: vi.fn(),
      linkProgram: vi.fn(),
      getProgramParameter: vi.fn(() => true),
      createBuffer: vi.fn(() => ({})),
      createVertexArray: vi.fn(() => ({})),
      bindVertexArray: vi.fn(),
      bindBuffer: vi.fn(),
      bufferData: vi.fn(),
      getAttribLocation: vi.fn(() => 0),
      enableVertexAttribArray: vi.fn(),
      vertexAttribPointer: vi.fn(),
      getUniformLocation: vi.fn(() => ({})),
      enable: vi.fn(),
      scissor: vi.fn(),
      viewport: vi.fn(),
      clearColor: vi.fn(),
      clear: vi.fn(),
      useProgram: vi.fn(),
      uniform1f: vi.fn(),
      uniform2f: vi.fn(),
      uniform4f: vi.fn(),
      drawArrays,
      isContextLost: vi.fn(() => false),
      getExtension: vi.fn((name: string) =>
        name === 'WEBGL_lose_context' ? { loseContext } : null,
      ),
      deleteProgram,
      deleteShader,
      deleteBuffer,
      deleteVertexArray,
    };

    const fake2d = {
      clearRect,
      drawImage,
    };

    const originalGetContext = HTMLCanvasElement.prototype.getContext;
    Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
      configurable: true,
      writable: true,
      value: (contextId: string) => {
        if (contextId === 'webgl2') {
          webgl2ContextCount += 1;
          return fakeGl;
        }
        if (contextId === '2d') {
          return fake2d;
        }
        return null;
      },
    });

    try {
      const { container, unmount } = render(
        <>
          <SpacefoldAmbientCanvas />
          <SpacefoldOrb size={15} tone="amber" />
          <SpacefoldButton variant="primary" size="sm" loading>
            同步中
          </SpacefoldButton>
          <SpacefoldOrb size={36} ambient />
          <SpacefoldOrb size={52} armed />
        </>,
      );

      expect(screen.getByTestId('spacefold-ambient-canvas')).toBeInTheDocument();
      expect(screen.getByTestId('spacefold-ambient-particles')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '同步中' })).toHaveAttribute('aria-busy', 'true');

      // All 4 orbs (15px, 17px button, 36px brand, 52px armed) use the shared WebGL2 renderer
      const webglOrbs = container.querySelectorAll('[data-orb-mode="webgl2"]');
      expect(webglOrbs.length).toBe(4);
      // Only 2 WebGL2 contexts total: 1 for SpacefoldAmbientCanvas + 1 shared for all orbs
      expect(webgl2ContextCount).toBe(2);
      expect(drawImage).toHaveBeenCalledTimes(4);

      // Pause on visibilitychange without throwing
      Object.defineProperty(document, 'hidden', { configurable: true, value: true });
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      Object.defineProperty(document, 'hidden', { configurable: true, value: false });
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });

      unmount();
    } finally {
      Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
        configurable: true,
        writable: true,
        value: originalGetContext,
      });
    }

    // Both SpacefoldAmbientCanvas and the shared SpacefoldOrb renderer must release GPU resources + WebGL contexts
    expect(deleteProgram).toHaveBeenCalledTimes(2);
    expect(deleteShader).toHaveBeenCalledTimes(4);
    expect(deleteBuffer).toHaveBeenCalledTimes(2);
    expect(deleteVertexArray).toHaveBeenCalledTimes(2);
    expect(loseContext).toHaveBeenCalledTimes(2);
  });

  it('skips rAF and GPU draws for hidden SpacefoldOrb canvases and resumes immediately when visible', () => {
    vi.useFakeTimers();
    const drawArrays = vi.fn();
    const drawImage = vi.fn();
    const rafCallbacks = new Map<number, FrameRequestCallback>();
    let rafSeq = 0;

    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafSeq += 1;
      rafCallbacks.set(rafSeq, cb);
      return rafSeq;
    });
    const cancelRafSpy = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
      rafCallbacks.delete(id);
    });

    const observedElements = new Set<Element>();
    let ioCallback: IntersectionObserverCallback | null = null;
    class MockIntersectionObserver implements IntersectionObserver {
      readonly root = null;
      readonly rootMargin = '0px';
      readonly thresholds = [0];
      constructor(cb: IntersectionObserverCallback) {
        ioCallback = cb;
      }
      observe(target: Element): void {
        observedElements.add(target);
      }
      unobserve(target: Element): void {
        observedElements.delete(target);
      }
      disconnect(): void {
        observedElements.clear();
      }
      takeRecords(): IntersectionObserverEntry[] {
        return [];
      }
    }

    const fakeGl = {
      VERTEX_SHADER: 0x8b31,
      FRAGMENT_SHADER: 0x8b30,
      COMPILE_STATUS: 0x8b81,
      LINK_STATUS: 0x8b82,
      ARRAY_BUFFER: 0x8892,
      STATIC_DRAW: 0x88e4,
      FLOAT: 0x1406,
      TRIANGLE_STRIP: 0x0005,
      COLOR_BUFFER_BIT: 0x4000,
      SCISSOR_TEST: 0x0c11,
      createShader: vi.fn(() => ({})),
      shaderSource: vi.fn(),
      compileShader: vi.fn(),
      getShaderParameter: vi.fn(() => true),
      createProgram: vi.fn(() => ({})),
      attachShader: vi.fn(),
      linkProgram: vi.fn(),
      getProgramParameter: vi.fn(() => true),
      createBuffer: vi.fn(() => ({})),
      createVertexArray: vi.fn(() => ({})),
      bindVertexArray: vi.fn(),
      bindBuffer: vi.fn(),
      bufferData: vi.fn(),
      getAttribLocation: vi.fn(() => 0),
      enableVertexAttribArray: vi.fn(),
      vertexAttribPointer: vi.fn(),
      getUniformLocation: vi.fn(() => ({})),
      enable: vi.fn(),
      scissor: vi.fn(),
      viewport: vi.fn(),
      clearColor: vi.fn(),
      clear: vi.fn(),
      useProgram: vi.fn(),
      uniform1f: vi.fn(),
      uniform2f: vi.fn(),
      uniform4f: vi.fn(),
      drawArrays,
      isContextLost: vi.fn(() => false),
      getExtension: vi.fn(() => ({ loseContext: vi.fn() })),
      deleteProgram: vi.fn(),
      deleteShader: vi.fn(),
      deleteBuffer: vi.fn(),
      deleteVertexArray: vi.fn(),
    };
    const fake2d = {
      clearRect: vi.fn(),
      drawImage,
    };

    const originalGetContext = HTMLCanvasElement.prototype.getContext;
    const originalIo = globalThis.IntersectionObserver;
    Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
      configurable: true,
      writable: true,
      value: (contextId: string) => {
        if (contextId === 'webgl2') return fakeGl;
        if (contextId === '2d') return fake2d;
        return null;
      },
    });
    Object.defineProperty(globalThis, 'IntersectionObserver', {
      configurable: true,
      writable: true,
      value: MockIntersectionObserver,
    });

    const emitIntersection = (target: Element, isIntersecting: boolean): void => {
      ioCallback?.(
        [{ target, isIntersecting } as IntersectionObserverEntry],
        {} as IntersectionObserver,
      );
    };

    try {
      // Mount a loading orb in a hidden kept-alive tab (jsdom getClientRects() is empty like display:none)
      const { container, unmount } = render(
        <div className="hidden">
          <SpacefoldOrb size={24} />
        </div>,
      );

      const canvas = container.querySelector('canvas[data-orb-mode="webgl2"]');
      expect(canvas).not.toBeNull();
      expect(observedElements.has(canvas!)).toBe(true);
      // Hidden loading orb must NOT render or schedule rAF
      expect(drawArrays).not.toHaveBeenCalled();
      expect(rafSpy).not.toHaveBeenCalled();

      // Confirm IntersectionObserver reporting isIntersecting:false keeps rAF idle
      act(() => {
        emitIntersection(canvas!, false);
      });
      expect(rafSpy).not.toHaveBeenCalled();

      // Tab becomes visible -> immediately renders 1 frame and schedules rAF
      act(() => {
        emitIntersection(canvas!, true);
      });
      expect(drawArrays).toHaveBeenCalledTimes(1);
      expect(rafSpy).toHaveBeenCalledTimes(1);

      // Stepping one rAF tick renders and reschedules continuous rAF for the visible loading orb
      const firstId = Array.from(rafCallbacks.keys())[0]!;
      const firstCb = rafCallbacks.get(firstId)!;
      rafCallbacks.delete(firstId);
      act(() => {
        firstCb(16);
      });
      expect(drawArrays).toHaveBeenCalledTimes(2);
      expect(rafSpy).toHaveBeenCalledTimes(2);

      // Tab hides again -> cancels pending rAF and stops driving frames
      act(() => {
        emitIntersection(canvas!, false);
      });
      expect(cancelRafSpy).toHaveBeenCalled();
      expect(rafCallbacks.size).toBe(0);

      const callsAfterHide = rafSpy.mock.calls.length;
      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(rafSpy.mock.calls.length).toBe(callsAfterHide);

      unmount();
      expect(observedElements.size).toBe(0);
    } finally {
      Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
        configurable: true,
        writable: true,
        value: originalGetContext,
      });
      Object.defineProperty(globalThis, 'IntersectionObserver', {
        configurable: true,
        writable: true,
        value: originalIo,
      });
      vi.useRealTimers();
    }
  });

  it('starts SpacefoldAmbientCanvas blurFrozen when unfocused, repaints 1 frame on theme change, and pauses when covered', async () => {
    vi.spyOn(document, 'hasFocus').mockReturnValue(false);
    const drawArrays = vi.fn();
    const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockImplementation(() => 1);

    const fakeGl = {
      VERTEX_SHADER: 0x8b31,
      FRAGMENT_SHADER: 0x8b30,
      COMPILE_STATUS: 0x8b81,
      LINK_STATUS: 0x8b82,
      ARRAY_BUFFER: 0x8892,
      STATIC_DRAW: 0x88e4,
      FLOAT: 0x1406,
      TRIANGLE_STRIP: 0x0005,
      createShader: vi.fn(() => ({})),
      shaderSource: vi.fn(),
      compileShader: vi.fn(),
      getShaderParameter: vi.fn(() => true),
      createProgram: vi.fn(() => ({})),
      attachShader: vi.fn(),
      linkProgram: vi.fn(),
      getProgramParameter: vi.fn(() => true),
      createBuffer: vi.fn(() => ({})),
      createVertexArray: vi.fn(() => ({})),
      bindVertexArray: vi.fn(),
      bindBuffer: vi.fn(),
      bufferData: vi.fn(),
      getAttribLocation: vi.fn(() => 0),
      enableVertexAttribArray: vi.fn(),
      vertexAttribPointer: vi.fn(),
      getUniformLocation: vi.fn(() => ({})),
      viewport: vi.fn(),
      useProgram: vi.fn(),
      uniform1f: vi.fn(),
      uniform2f: vi.fn(),
      uniform4f: vi.fn(),
      drawArrays,
      isContextLost: vi.fn(() => false),
      getExtension: vi.fn(() => null),
      deleteProgram: vi.fn(),
      deleteShader: vi.fn(),
      deleteBuffer: vi.fn(),
      deleteVertexArray: vi.fn(),
    };

    const originalGetContext = HTMLCanvasElement.prototype.getContext;
    Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
      configurable: true,
      writable: true,
      value: (contextId: string) => (contextId === 'webgl2' ? fakeGl : null),
    });

    try {
      document.documentElement.classList.add('dark');
      const { rerender, unmount } = render(<SpacefoldAmbientCanvas />);

      // Starts blurFrozen: draws 1 initial static frame and schedules zero rAF loops
      expect(drawArrays).toHaveBeenCalledTimes(1);
      expect(rafSpy).not.toHaveBeenCalled();

      // System theme change while blurFrozen repaints exactly 1 frame without starting rAF
      act(() => {
        document.documentElement.classList.remove('dark');
      });
      await waitFor(() => {
        expect(drawArrays).toHaveBeenCalledTimes(2);
      });
      expect(rafSpy).not.toHaveBeenCalled();

      // Focusing starts animation; paused={true} freezes animation cleanly
      act(() => {
        window.dispatchEvent(new Event('focus'));
      });
      expect(rafSpy).toHaveBeenCalled();
      const rafCallsBeforePause = rafSpy.mock.calls.length;
      rerender(<SpacefoldAmbientCanvas paused />);
      expect(rafSpy.mock.calls.length).toBe(rafCallsBeforePause);

      unmount();
    } finally {
      Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
        configurable: true,
        writable: true,
        value: originalGetContext,
      });
      document.documentElement.classList.add('dark');
    }
  });

  it('enforces CSP without script-src unsafe-inline, external public/theme-init.js, and .sf-input styles in tokens.css', () => {
    const html = readFileSync(resolve(__dirname, '..', '..', '..', 'index.html'), 'utf8');
    expect(html).toContain("script-src 'self';");
    expect(html).not.toContain("script-src 'self' 'unsafe-inline'");
    expect(html).toContain('<script src="./theme-init.js"></script>');

    const themeInit = readFileSync(
      resolve(__dirname, '..', '..', '..', 'public', 'theme-init.js'),
      'utf8',
    );
    expect(themeInit).toContain('sfTheme');
    expect(themeInit).toContain("root.classList.add('dark')");

    const tokensCss = readFileSync(resolve(__dirname, '..', 'styles', 'tokens.css'), 'utf8');
    expect(tokensCss).toMatch(/\.sf-input\s*\{/);
    expect(tokensCss).toContain('.sf-input:focus');
  });

  it('throttles ambient orbs to ~30fps in SharedOrbRenderer even while a loading orb runs at 60fps', () => {
    const rafCallbacks: FrameRequestCallback[] = [];
    let rafSeq = 0;
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafCallbacks.push(cb);
      rafSeq += 1;
      return rafSeq;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);

    const drawImageCalls: HTMLCanvasElement[] = [];
    const fakeGl = {
      VERTEX_SHADER: 0x8b31,
      FRAGMENT_SHADER: 0x8b30,
      COMPILE_STATUS: 0x8b81,
      LINK_STATUS: 0x8b82,
      ARRAY_BUFFER: 0x8892,
      STATIC_DRAW: 0x88e4,
      FLOAT: 0x1406,
      TRIANGLE_STRIP: 0x0005,
      COLOR_BUFFER_BIT: 0x4000,
      SCISSOR_TEST: 0x0c11,
      createShader: vi.fn(() => ({})),
      shaderSource: vi.fn(),
      compileShader: vi.fn(),
      getShaderParameter: vi.fn(() => true),
      createProgram: vi.fn(() => ({})),
      attachShader: vi.fn(),
      linkProgram: vi.fn(),
      getProgramParameter: vi.fn(() => true),
      createBuffer: vi.fn(() => ({})),
      createVertexArray: vi.fn(() => ({})),
      bindVertexArray: vi.fn(),
      bindBuffer: vi.fn(),
      bufferData: vi.fn(),
      getAttribLocation: vi.fn(() => 0),
      enableVertexAttribArray: vi.fn(),
      vertexAttribPointer: vi.fn(),
      getUniformLocation: vi.fn(() => ({})),
      enable: vi.fn(),
      scissor: vi.fn(),
      viewport: vi.fn(),
      clearColor: vi.fn(),
      clear: vi.fn(),
      useProgram: vi.fn(),
      uniform1f: vi.fn(),
      uniform2f: vi.fn(),
      uniform4f: vi.fn(),
      drawArrays: vi.fn(),
      isContextLost: vi.fn(() => false),
      getExtension: vi.fn(() => null),
      deleteProgram: vi.fn(),
      deleteShader: vi.fn(),
      deleteBuffer: vi.fn(),
      deleteVertexArray: vi.fn(),
    };

    const originalGetContext = HTMLCanvasElement.prototype.getContext;
    Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
      configurable: true,
      writable: true,
      value: function (this: HTMLCanvasElement, contextId: string) {
        if (contextId === 'webgl2') return fakeGl;
        if (contextId === '2d') {
          const target = this;
          return {
            clearRect: vi.fn(),
            drawImage: vi.fn(() => {
              drawImageCalls.push(target);
            }),
          };
        }
        return null;
      },
    });

    try {
      const { unmount } = render(
        <>
          <SpacefoldOrb size={32} ambient />
          <SpacefoldOrb size={18} />
        </>,
      );

      // Clear initial subscribe renders
      drawImageCalls.length = 0;

      // Drive 3 consecutive 60fps ticks at 100ms, 116ms (+16ms), 134ms (+34ms)
      act(() => {
        rafCallbacks.shift()?.(100);
        rafCallbacks.shift()?.(116);
        rafCallbacks.shift()?.(134);
      });

      const ambientRenders = drawImageCalls.filter(
        (c) => c.getAttribute('data-orb-ambient') === 'true',
      ).length;
      const loadingRenders = drawImageCalls.filter(
        (c) => c.getAttribute('data-orb-ambient') === 'false',
      ).length;

      expect(loadingRenders).toBe(3);
      expect(ambientRenders).toBe(2);

      unmount();
    } finally {
      Object.defineProperty(HTMLCanvasElement.prototype, 'getContext', {
        configurable: true,
        writable: true,
        value: originalGetContext,
      });
    }
  });
});

describe('SettingsView V2 Embedded RustDesk Core Card', () => {
  it('shows clean embedded status, SpacefoldHost.app permission guidance, and Finder reveal action when embedded host is active', async () => {
    const onRestart = vi.fn(async () => undefined);
    const onUninstall = vi.fn(async () => undefined);
    const onOpenPrivacy = vi.fn(async () => undefined);
    const onRevealHost = vi.fn(async () => undefined);

    const { container } = render(
      <SettingsView
        {...buildSettingsProps({
          activeSection: 'remote',
          rustDeskStatus: SAMPLE_RUSTDESK_EMBEDDED,
          onRestartRustDeskHost: onRestart,
          onUninstallEmbeddedRustDeskHost: onUninstall,
          onOpenMacPrivacySettings: onOpenPrivacy,
          onRevealRustDeskHostInFinder: onRevealHost,
        })}
      />,
    );

    expect(screen.getByText('Spacefold 内置核心')).toBeInTheDocument();
    expect(screen.getByText('监听中 :21118')).toBeInTheDocument();
    expect(screen.getByText('100.64.0.1')).toBeInTheDocument();
    expect(screen.getByText(/com\.carriez\.rustdesk/)).toBeInTheDocument();
    // Null permissions display amber 待确认 pills and amber remote tab health dot (never green ready)
    const pendingCells = screen.getAllByText('待确认');
    expect(pendingCells.length).toBe(2);
    const remoteTab = screen.getByRole('tab', { name: /远程桌面核心/ });
    expect(remoteTab.querySelector('.bg-sf-amber')).toBeInTheDocument();
    expect(remoteTab.querySelector('.bg-sf-emerald')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /安装内置远控核心/ })).not.toBeInTheDocument();
    // Never show transitional official-app migration/trash copy
    expect(container.textContent).not.toContain('废纸篓');
    expect(container.textContent).not.toContain('已清理');
    expect(container.textContent).not.toContain('核对指引');

    fireEvent.click(screen.getByRole('button', { name: '在访达中定位 SpacefoldHost.app' }));
    await waitFor(() => expect(onRevealHost).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('button', { name: '打开屏幕录制设置' }));
    await waitFor(() => expect(onOpenPrivacy).toHaveBeenCalledWith('screen-recording'));

    fireEvent.click(screen.getByRole('button', { name: '重启远控服务' }));
    await waitFor(() => expect(onRestart).toHaveBeenCalledTimes(1));

    // Uninstall requires explicit confirmation modal
    fireEvent.click(screen.getByRole('button', { name: '卸载内置核心' }));
    expect(onUninstall).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: '确认卸载 Spacefold 内置远控核心？' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '确认卸载' }));
    await waitFor(() => expect(onUninstall).toHaveBeenCalledTimes(1));
  });

  it('shows install button and macOS privacy shortcuts without official app trash copy when embedded host is not yet installed', async () => {
    const onInstall = vi.fn(async () => undefined);
    const onOpenPrivacy = vi.fn(async () => undefined);

    const systemStatus: RustDeskStatus = {
      engine: 'system',
      installed: true,
      embeddedBundled: true,
      embeddedDaemonInstalled: false,
      systemAppDetected: true,
      appPath: '/Applications/RustDesk.app',
      serviceRunning: true,
      port21118Listening: true,
      screenRecordingGranted: false,
      accessibilityGranted: false,
      directIpHint: '100.64.0.1',
    };

    const { container } = render(
      <SettingsView
        {...buildSettingsProps({
          activeSection: 'remote',
          rustDeskStatus: systemStatus,
          onInstallEmbeddedRustDeskHost: onInstall,
          onOpenMacPrivacySettings: onOpenPrivacy,
        })}
      />,
    );

    expect(screen.getByText('系统 RustDesk')).toBeInTheDocument();
    expect(container.textContent).not.toContain('废纸篓');
    expect(container.textContent).not.toContain('核对指引');
    expect(screen.queryByRole('button', { name: '卸载内置核心' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '安装内置远控核心' }));
    await waitFor(() => expect(onInstall).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('button', { name: '前往授权屏幕录制' }));
    await waitFor(() => expect(onOpenPrivacy).toHaveBeenCalledWith('screen-recording'));

    fireEvent.click(screen.getByRole('button', { name: '前往授权辅助功能' }));
    await waitFor(() => expect(onOpenPrivacy).toHaveBeenCalledWith('accessibility'));
  });

  it('manages RustDesk direct-server toggle and IP whitelist with Tailnet quick-allow, validation, and live reload save', async () => {
    const onUpdateAccess = vi.fn(async (input) => ({
      ok: true as const,
      config: {
        directServerEnabled: input.directServerEnabled ?? true,
        ipWhitelist: input.ipWhitelist ?? [],
        configPath: '/Users/demo/Library/Preferences/com.carriez.RustDesk/RustDesk2.toml',
        fileExists: true,
      },
      reloaded: true,
    }));

    const { rerender } = render(
      <SettingsView
        {...buildSettingsProps({
          activeSection: 'remote',
          rustDeskStatus: SAMPLE_RUSTDESK_EMBEDDED,
          rustDeskAccessConfig: {
            directServerEnabled: true,
            ipWhitelist: ['100.64.0.50'],
            configPath: '/Users/demo/Library/Preferences/com.carriez.RustDesk/RustDesk2.toml',
            fileExists: true,
          },
          onUpdateRustDeskAccessConfig: onUpdateAccess,
        })}
      />,
    );

    expect(screen.getByText('直连访问与 IP 白名单')).toBeInTheDocument();
    expect(screen.getByText('100.64.0.50')).toBeInTheDocument();

    // Rejects invalid manual input with inline alert
    const input = screen.getByLabelText('添加远控白名单 IP 或 CIDR');
    fireEvent.change(input, { target: { value: 'invalid-host' } });
    fireEvent.click(screen.getByRole('button', { name: '添加到白名单' }));
    expect(screen.getByRole('alert')).toHaveTextContent('格式无效：invalid-host');

    // Adds valid IP manually and clicks Tailnet CIDR quick-allow
    fireEvent.change(input, { target: { value: '100.64.0.88' } });
    fireEvent.click(screen.getByRole('button', { name: '添加到白名单' }));
    fireEvent.click(screen.getByRole('button', { name: /\+ 放行整个 Tailnet/ }));

    // A background refresh delivering a fresh object reference with identical saved values must NOT wipe unsaved edits
    rerender(
      <SettingsView
        {...buildSettingsProps({
          activeSection: 'remote',
          rustDeskStatus: SAMPLE_RUSTDESK_EMBEDDED,
          rustDeskAccessConfig: {
            directServerEnabled: true,
            ipWhitelist: ['100.64.0.50'],
            configPath: '/Users/demo/Library/Preferences/com.carriez.RustDesk/RustDesk2.toml',
            fileExists: true,
          },
          onUpdateRustDeskAccessConfig: onUpdateAccess,
        })}
      />,
    );
    expect(screen.getByText('100.64.0.88')).toBeInTheDocument();

    // Removes old stale IP
    fireEvent.click(screen.getByRole('button', { name: '移除白名单 100.64.0.50' }));

    // Saves & reloads
    fireEvent.click(screen.getByRole('button', { name: '保存并立即生效' }));
    await waitFor(() =>
      expect(onUpdateAccess).toHaveBeenCalledWith({
        directServerEnabled: true,
        ipWhitelist: ['100.64.0.88', '100.64.0.0/10'],
      }),
    );

    // When bundled SpacefoldHost.app version is newer than installed version, surface upgrade pill & button
    const onInstallUpgrade = vi.fn(async () => undefined);
    rerender(
      <SettingsView
        {...buildSettingsProps({
          activeSection: 'remote',
          rustDeskStatus: {
            ...SAMPLE_RUSTDESK_EMBEDDED,
            installedHostVersion: '1.5.3',
            bundledHostVersion: '1.5.5',
          },
          onInstallEmbeddedRustDeskHost: onInstallUpgrade,
        })}
      />,
    );
    expect(screen.getByText('可升级至 v1.5.5')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '升级内置核心至 v1.5.5' }));
    await waitFor(() => expect(onInstallUpgrade).toHaveBeenCalledTimes(1));
  });

  it('shows local-im-agent managed Slack card when online and one-click start button when offline', async () => {
    const onOpenExternalUrl = vi.fn(async () => undefined);
    const onRestartSlackListener = vi.fn(async () => undefined);
    const onStartLocalIm = vi.fn(async () => undefined);

    const { rerender } = render(
      <SettingsView
        {...buildSettingsProps({
          activeSection: 'slack',
          localImConnected: true,
          localImUrl: 'http://127.0.0.1:3890',
          onOpenExternalUrl,
          onRestartSlackListener,
          onStartLocalIm,
        })}
      />,
    );

    expect(screen.getByText('Slack 服务由 local-im-agent 统一托管')).toBeInTheDocument();
    expect(screen.getByText('local-im-agent 在线')).toBeInTheDocument();
    expect(screen.queryByLabelText('凭据配置文件路径 (.env)')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '打开 local-im-agent 控制台' }));
    await waitFor(() =>
      expect(onOpenExternalUrl).toHaveBeenCalledWith('http://127.0.0.1:3890/admin'),
    );

    fireEvent.click(screen.getByRole('button', { name: '重连监听' }));
    await waitFor(() => expect(onRestartSlackListener).toHaveBeenCalledTimes(1));

    // Offline state renders one-click launch button without direct Slack .env path
    rerender(
      <SettingsView
        {...buildSettingsProps({
          activeSection: 'slack',
          localImConnected: false,
          slackListenerState: {
            status: 'error',
            message: 'local-im-agent 未连接，请先启动 local-im-agent 服务后恢复 Slack 收件箱',
            nextRetryAt: null,
          },
          onStartLocalIm,
        })}
      />,
    );
    expect(screen.getAllByText('local-im-agent 未连接').length).toBeGreaterThanOrEqual(1);
    fireEvent.click(screen.getByRole('button', { name: '启动 local-im-agent' }));
    await waitFor(() => expect(onStartLocalIm).toHaveBeenCalledTimes(1));
  });

  it('navigates modular category tabs and configures AGY model & thinking depth with unsupported xhigh disabled', async () => {
    const onChangeSlackAgyConfig = vi.fn(async () => undefined);
    const { rerender } = render(
      <SettingsView
        {...buildSettingsProps({
          onChangeSlackAgyConfig,
        })}
      />,
    );

    // Default section is 外观与通用
    expect(screen.getByRole('radiogroup', { name: '外观主题选择' })).toBeInTheDocument();

    // Switch to Slack 与 AGY module via left rail tab
    fireEvent.click(screen.getByRole('tab', { name: /Slack 与 AGY/ }));
    expect(screen.getByText('AGY 写作助手模型与思考深度')).toBeInTheDocument();
    expect(screen.getByText('agy --model gemini-4-hydrogen --effort low')).toBeInTheDocument();

    // Select Claude Sonnet 5.5 -> calls onChangeSlackAgyConfig
    fireEvent.click(screen.getByRole('radio', { name: /Claude Sonnet 5\.5/ }));
    await waitFor(() => {
      expect(onChangeSlackAgyConfig).toHaveBeenCalledWith({
        model: 'claude-sonnet-5-5',
        effort: 'low',
      });
    });

    // Rerender with Sonnet 5.5 + high -> xhigh must be disabled while high is selected
    rerender(
      <SettingsView
        {...buildSettingsProps({
          activeSection: 'slack',
          preferences: {
            ...SAMPLE_PREFERENCES,
            slackAgyModel: 'claude-sonnet-5-5',
            slackAgyEffort: 'high',
          },
          onChangeSlackAgyConfig,
        })}
      />,
    );
    expect(screen.getByText('agy --model claude-sonnet-5-5 --effort high')).toBeInTheDocument();
    const xhighRadio = screen.getByRole('radio', { name: /极高/ });
    expect(xhighRadio).toBeDisabled();
    const highRadio = screen.getByRole('radio', { name: /^高\s*High/ });
    expect(highRadio).toHaveAttribute('aria-checked', 'true');
  });

  it('supports General font size controls, Network disconnected actions, Remote uninstall cancel, and uncontrolled Slack doctor error', async () => {
    const onChangeSshFontSize = vi.fn(async () => undefined);
    const onInstallEmbeddedDaemon = vi.fn(async () => undefined);
    const onStartTailscaleLogin = vi.fn(async () => undefined);
    const onUninstallEmbeddedRustDeskHost = vi.fn(async () => undefined);
    const onRunSlackDoctor = vi.fn(async () => {
      throw new Error('Slack Doctor IPC 不可用');
    });

    const { rerender } = render(
      <SettingsView
        {...buildSettingsProps({
          activeSection: 'general',
          onChangeSshFontSize,
        })}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '增大默认终端字号' }));
    await waitFor(() => expect(onChangeSshFontSize).toHaveBeenCalledWith(14));
    fireEvent.click(screen.getByRole('button', { name: '减小默认终端字号' }));
    await waitFor(() => expect(onChangeSshFontSize).toHaveBeenCalledWith(12));

    // Network section when daemon is not running and Tailscale needs login
    rerender(
      <SettingsView
        {...buildSettingsProps({
          activeSection: 'network',
          tailscaleState: {
            status: 'needs_login',
            engine: 'embedded-daemon',
            authUrl: 'https://login.tailscale.com/a/test',
            message: '请完成登录',
          },
          daemonInfo: {
            ...SAMPLE_DAEMON_INFO,
            launchDaemonInstalled: false,
            launchDaemonRunning: false,
          },
          onInstallEmbeddedDaemon,
          onStartTailscaleLogin,
        })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '安装 Spacefold 内置守护 (utun)' }));
    await waitFor(() => expect(onInstallEmbeddedDaemon).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: '登录 Tailnet' }));
    await waitFor(() => expect(onStartTailscaleLogin).toHaveBeenCalledTimes(1));

    // Remote section cancel uninstall confirmation modal
    rerender(
      <SettingsView
        {...buildSettingsProps({
          activeSection: 'remote',
          onUninstallEmbeddedRustDeskHost,
        })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '卸载内置核心' }));
    expect(screen.getByRole('dialog', { name: '确认卸载 Spacefold 内置远控核心？' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog', { name: '确认卸载 Spacefold 内置远控核心？' })).not.toBeInTheDocument();
    expect(onUninstallEmbeddedRustDeskHost).not.toHaveBeenCalled();

    // Network section uninstall requires explicit SpacefoldModal confirmation
    const onUninstallEmbeddedDaemon = vi.fn(async () => undefined);
    rerender(
      <SettingsView
        {...buildSettingsProps({
          activeSection: 'network',
          onUninstallEmbeddedDaemon,
        })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '卸载内置守护' }));
    expect(onUninstallEmbeddedDaemon).not.toHaveBeenCalled();
    expect(
      screen.getByRole('dialog', { name: '确认卸载 Spacefold 内置 Tailscale 守护？' }),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(
      screen.queryByRole('dialog', { name: '确认卸载 Spacefold 内置 Tailscale 守护？' }),
    ).not.toBeInTheDocument();
    expect(onUninstallEmbeddedDaemon).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '卸载内置守护' }));
    fireEvent.click(screen.getByRole('button', { name: '确认卸载' }));
    await waitFor(() => expect(onUninstallEmbeddedDaemon).toHaveBeenCalledTimes(1));

    // Slack section standalone (uncontrolled) doctor error path
    rerender(
      <SettingsView
        {...buildSettingsProps({
          activeSection: 'slack',
          onRunSlackDoctor,
        })}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: '运行自检' }));
    await waitFor(() => {
      expect(screen.getByText('Slack Doctor IPC 不可用')).toBeInTheDocument();
    });
  });

  it('supports dedicated Mobile Companion settings tab, health dot, QR pairing, revoke modals, global shortcut hint, and Mac power keep-awake controls', async () => {
    const onSetMobileCompanionEnabled = vi.fn(async () => undefined);
    const onRevokeMobileDevice = vi.fn(async () => undefined);
    const onRevokeAllMobileDevices = vi.fn(async () => undefined);
    const onCopyMobilePairingCode = vi.fn(async () => undefined);
    const onSetMacKeepAwake = vi.fn(async () => undefined);
    const onWakeMacDisplay = vi.fn(async () => undefined);
    const onRefreshMacSystemStatus = vi.fn(async () => undefined);

    const disabledStatus: MobileCompanionStatus = {
      enabled: false,
      running: false,
      bindHost: null,
      port: 19488,
      macName: 'macbook-pro',
      error: null,
      pairedDevices: [],
      activePairing: null,
      connectedClients: 0,
    };

    const sampleSystemIdle: MacSystemStatus = {
      macName: 'macbook-pro',
      battery: {
        hasBattery: true,
        percent: 78,
        charging: true,
        pluggedIn: true,
        powerSource: 'ac',
        remainingMinutes: 45,
      },
      keepAwake: {
        active: false,
        expiresAt: null,
        remainingSec: 0,
        durationMinutes: null,
      },
      updatedAt: Date.now(),
    };

    const { rerender } = render(
      <SettingsView
        {...buildSettingsProps({
          activeSection: 'mobile',
          mobileCompanionStatus: disabledStatus,
          macSystemStatus: sampleSystemIdle,
          onSetMobileCompanionEnabled,
          onRevokeMobileDevice,
          onRevokeAllMobileDevices,
          onCopyMobilePairingCode,
          onSetMacKeepAwake,
          onWakeMacDisplay,
          onRefreshMacSystemStatus,
        })}
      />,
    );

    // 0. Verify exact Settings tab order: general / network / remote / mobile / slack
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((tab) => tab.textContent?.replace(/\d+$/, '').trim())).toEqual([
      '外观与通用',
      'Tailnet 网络',
      '远程桌面核心',
      '手机联机',
      'Slack 与 AGY',
    ]);
    const mobileTab = screen.getByRole('tab', { name: /手机联机/ });
    expect(mobileTab.querySelector('.bg-sf-muted')).toBeInTheDocument();

    // 1. Default disabled state + global shortcut + Mac battery & keep-awake controls
    expect(screen.getByText('手机联机（Spacefold Mobile）')).toBeInTheDocument();
    expect(screen.getByText('已关闭')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '生成配对二维码' })).not.toBeInTheDocument();
    expect(screen.getByTestId('mobile-clipboard-shortcut-kbd')).toHaveTextContent('⌘⇧D');
    expect(screen.getByText('78% · 充电中')).toBeInTheDocument();
    expect(screen.getByText('跟随系统休眠')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '保持亮屏 2h' }));
    await waitFor(() =>
      expect(onSetMacKeepAwake).toHaveBeenCalledWith({ enabled: true, durationMinutes: 120 }),
    );

    fireEvent.click(screen.getByRole('button', { name: '立即亮屏' }));
    await waitFor(() => expect(onWakeMacDisplay).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole('button', { name: '开启联机' }));
    await waitFor(() => expect(onSetMobileCompanionEnabled).toHaveBeenCalledWith(true));

    // 2. Enabled but waiting for Tailnet 100.x address -> amber health dot + active keep-awake toggle off
    const waitingStatus: MobileCompanionStatus = {
      ...disabledStatus,
      enabled: true,
      running: false,
      error: '未检测到 Tailnet 100.x 地址',
    };
    const activeKeepAwakeSystem: MacSystemStatus = {
      macName: 'mac-studio',
      battery: {
        hasBattery: false,
        percent: null,
        charging: false,
        pluggedIn: true,
        powerSource: 'ac',
        remainingMinutes: null,
      },
      keepAwake: {
        active: true,
        expiresAt: Date.now() + 90 * 60_000,
        remainingSec: 90 * 60,
        durationMinutes: 120,
      },
      updatedAt: Date.now(),
    };
    rerender(
      <SettingsView
        {...buildSettingsProps({
          activeSection: 'mobile',
          mobileCompanionStatus: waitingStatus,
          macSystemStatus: activeKeepAwakeSystem,
          onSetMobileCompanionEnabled,
          onSetMacKeepAwake,
        })}
      />,
    );
    expect(screen.getByRole('tab', { name: /手机联机/ }).querySelector('.bg-sf-amber')).toBeInTheDocument();
    expect(screen.getByText('等待 Tailnet')).toBeInTheDocument();
    expect(screen.getByText('未检测到 Tailnet 100.x 地址')).toBeInTheDocument();
    expect(screen.getByText('外接电源供电')).toBeInTheDocument();
    expect(screen.getByText(/防休眠生效中/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '关闭防休眠' }));
    await waitFor(() => expect(onSetMacKeepAwake).toHaveBeenCalledWith({ enabled: false }));

    // 3. Running state + paired devices -> emerald health dot + QR pairing + revoke modals
    const now = Date.now();
    const pairingSession = {
      code: '482913',
      host: '100.64.0.1',
      port: 19488,
      macName: 'macbook-pro',
      uri: 'spacefold-pair://v1?host=100.64.0.1&port=19488&code=482913&name=macbook-pro',
      expiresAt: now + 300_000,
    };
    const runningStatus: MobileCompanionStatus = {
      enabled: true,
      running: true,
      bindHost: '100.64.0.1',
      port: 19488,
      macName: 'macbook-pro',
      error: null,
      pairedDevices: [
        {
          id: 'dev-iphone-1',
          name: 'iPhone 16 Pro',
          createdAt: now - 3_600_000,
          lastUsedAt: now - 60_000,
        },
        {
          id: 'dev-ipad-2',
          name: 'iPad Mini',
          createdAt: now - 7_200_000,
          lastUsedAt: null,
        },
      ],
      activePairing: null,
      connectedClients: 1,
    };
    const onCreateMobilePairingSession = vi.fn(
      async (): Promise<MobilePairingResult> => ({
        ok: true,
        pairing: pairingSession,
        status: { ...runningStatus, activePairing: pairingSession },
      }),
    );

    rerender(
      <SettingsView
        {...buildSettingsProps({
          activeSection: 'mobile',
          mobileCompanionStatus: runningStatus,
          macSystemStatus: sampleSystemIdle,
          onSetMobileCompanionEnabled,
          onCreateMobilePairingSession,
          onRevokeMobileDevice,
          onRevokeAllMobileDevices,
          onCopyMobilePairingCode,
        })}
      />,
    );

    expect(screen.getByRole('tab', { name: /手机联机/ }).querySelector('.bg-sf-emerald')).toBeInTheDocument();
    expect(screen.getByTestId('settings-mobile-paired-count')).toHaveTextContent('2');
    expect(screen.getByText('仅 Tailnet · 100.64.0.1:19488')).toBeInTheDocument();
    expect(screen.getByText('iPhone 16 Pro')).toBeInTheDocument();
    expect(screen.getByText('iPad Mini')).toBeInTheDocument();

    // Generate QR pairing session
    fireEvent.click(screen.getByRole('button', { name: '生成配对二维码' }));
    await waitFor(() => expect(onCreateMobilePairingSession).toHaveBeenCalledTimes(1));

    const qrSvg = screen.getByRole('img', { name: '移动端配对二维码' });
    expect(qrSvg).toBeInTheDocument();
    expect(qrSvg.querySelector('path')?.getAttribute('d')).toContain('M0,0h7v1h-7z');
    expect(screen.getByTestId('mobile-pairing-code')).toHaveTextContent('482 913');
    expect(screen.getByText(/有效剩余 \d{2}:\d{2}/)).toBeInTheDocument();

    // Copy pairing code
    fireEvent.click(screen.getByRole('button', { name: '复制配对码' }));
    await waitFor(() => expect(onCopyMobilePairingCode).toHaveBeenCalledWith('482913'));

    // Single device revoke requires SpacefoldModal confirmation (cancel does not fire, confirm fires)
    const revokeButtons = screen.getAllByRole('button', { name: '吊销' });
    expect(revokeButtons.length).toBe(2);
    fireEvent.click(revokeButtons[0]!);
    expect(onRevokeMobileDevice).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: '确认吊销该移动设备？' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog', { name: '确认吊销该移动设备？' })).not.toBeInTheDocument();
    expect(onRevokeMobileDevice).not.toHaveBeenCalled();

    fireEvent.click(revokeButtons[0]!);
    fireEvent.click(screen.getByRole('button', { name: '确认吊销' }));
    await waitFor(() => expect(onRevokeMobileDevice).toHaveBeenCalledWith('dev-iphone-1'));

    // Revoke all requires SpacefoldModal confirmation (cancel does not fire, confirm fires)
    fireEvent.click(screen.getByRole('button', { name: '清空全部设备' }));
    expect(onRevokeAllMobileDevices).not.toHaveBeenCalled();
    expect(screen.getByRole('dialog', { name: '确认清空全部已配对设备？' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog', { name: '确认清空全部已配对设备？' })).not.toBeInTheDocument();
    expect(onRevokeAllMobileDevices).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: '清空全部设备' }));
    fireEvent.click(screen.getByRole('button', { name: '确认清空' }));
    await waitFor(() => expect(onRevokeAllMobileDevices).toHaveBeenCalledTimes(1));

    // Expired pairing session displays expiry guidance and disables copy button
    rerender(
      <SettingsView
        {...buildSettingsProps({
          activeSection: 'mobile',
          mobileCompanionStatus: {
            ...runningStatus,
            activePairing: {
              ...pairingSession,
              expiresAt: Date.now() - 1000,
            },
          },
          macSystemStatus: sampleSystemIdle,
          onSetMobileCompanionEnabled,
          onCreateMobilePairingSession,
          onCopyMobilePairingCode,
        })}
      />,
    );
    expect(screen.getByText('配对码已过期，请重新生成')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '复制配对码' })).toBeDisabled();
  });

  it('removes duplicate Mobile Companion cards from Slack settings and links cleanly to the dedicated mobile section', () => {
    render(
      <SettingsView
        {...buildSettingsProps({
          mobileCompanionStatus: {
            enabled: true,
            running: true,
            bindHost: '100.64.0.1',
            port: 19488,
            macName: 'macbook-pro',
            error: null,
            pairedDevices: [],
            activePairing: null,
            connectedClients: 0,
          },
        })}
      />,
    );

    fireEvent.click(screen.getByRole('tab', { name: /Slack 与 AGY/ }));
    expect(screen.getByText('AGY 写作助手模型与思考深度')).toBeInTheDocument();

    // Must NOT render duplicate companion controls inside Slack section
    expect(screen.queryByRole('button', { name: '开启联机' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '关闭联机' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '生成配对二维码' })).not.toBeInTheDocument();
    expect(screen.queryByText('已配对设备')).not.toBeInTheDocument();

    // Lightweight link button jumps straight to the dedicated Mobile Companion section
    fireEvent.click(screen.getByRole('button', { name: '去手机联机管理设备' }));
    expect(screen.getByRole('tab', { name: /手机联机/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('手机联机（Spacefold Mobile）')).toBeInTheDocument();
    expect(screen.queryByText('AGY 写作助手模型与思考深度')).not.toBeInTheDocument();
  });

  it('fetches Mobile Companion status on boot, polls live pairing consumption in Settings, integrates Mac keep-awake IPC, and stops polling on leaving Settings', async () => {
    vi.useFakeTimers();
    const now = Date.now();
    const pairingSession = {
      code: '731905',
      host: '100.64.0.1',
      port: 19488,
      macName: 'macbook-pro',
      uri: 'spacefold-pair://v1?host=100.64.0.1&port=19488&code=731905&name=macbook-pro',
      expiresAt: now + 300_000,
    };

    let currentStatus: MobileCompanionStatus = {
      enabled: true,
      running: true,
      bindHost: '100.64.0.1',
      port: 19488,
      macName: 'macbook-pro',
      error: null,
      pairedDevices: [],
      activePairing: pairingSession,
      connectedClients: 0,
    };

    const getMobileCompanionStatus = vi.fn(async () => currentStatus);
    const harness = createMockDeskApi({
      getPreferences: vi.fn(async () => ({
        ...SAMPLE_PREFERENCES,
        mobileCompanionEnabled: true,
      })),
      getMobileCompanionStatus,
    });
    window.spacefoldDesk = harness.api;

    render(<App />);

    // Flush bootstrap microtasks
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Boot eagerly fetched Mobile Companion status before user ever visits Settings
    expect(getMobileCompanionStatus).toHaveBeenCalledTimes(1);

    // Navigate to Settings -> 手机联机
    fireEvent.keyDown(window, { key: ',', metaKey: true });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    fireEvent.click(screen.getByRole('tab', { name: /手机联机/ }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(screen.getByText('仅 Tailnet · 100.64.0.1:19488')).toBeInTheDocument();
    expect(screen.queryByText('已关闭')).not.toBeInTheDocument();
    expect(screen.getByTestId('mobile-pairing-code')).toHaveTextContent('731 905');
    expect(screen.getByText('0 台')).toBeInTheDocument();
    expect(harness.api.getMacSystemStatus).toHaveBeenCalled();
    expect(screen.getByText('82% · 已接电源')).toBeInTheDocument();

    // Toggle Mac keep-awake 2h via real App IPC wiring
    fireEvent.click(screen.getByRole('button', { name: '保持亮屏 2h' }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(harness.api.setMacKeepAwake).toHaveBeenCalledWith({
      enabled: true,
      durationMinutes: 120,
    });
    expect(screen.getByRole('button', { name: '关闭防休眠' })).toBeInTheDocument();

    // Simulate phone scanning QR: server consumes activePairing and registers device
    currentStatus = {
      ...currentStatus,
      activePairing: null,
      pairedDevices: [
        {
          id: 'dev-phone-9',
          name: 'Pixel 9 Pro',
          createdAt: now + 2000,
          lastUsedAt: now + 2000,
        },
      ],
      connectedClients: 1,
    };

    // Advance 2500ms polling tick -> stale QR clears and newly paired phone appears automatically
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2500);
    });

    expect(screen.queryByTestId('mobile-pairing-code')).not.toBeInTheDocument();
    expect(screen.getByText('Pixel 9 Pro')).toBeInTheDocument();
    expect(screen.getByText('1 台')).toBeInTheDocument();

    const callsBeforeLeave = getMobileCompanionStatus.mock.calls.length;

    // Leave Settings (Cmd+1) -> polling must stop cleanly
    fireEvent.keyDown(window, { key: '1', metaKey: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(getMobileCompanionStatus.mock.calls.length).toBe(callsBeforeLeave);
  });

  it('supports AGY style memory, muted channel unmute, muted/allowed bots, DM-only notifications, and DND window in Slack settings', async () => {
    const onUpdateSlackSettings = vi.fn(async () => undefined);

    render(
      <SettingsView
        {...buildSettingsProps({
          activeSection: 'slack',
          preferences: {
            ...SAMPLE_PREFERENCES,
            slackAgyStylePrompt: '默认简洁直接',
            slackMutedChannelIds: ['C_NOISY'],
            slackMutedChannelNames: { C_NOISY: 'noisy-alerts' },
            slackMutedBotIds: ['B_SPAM'],
            slackAllowedBotIds: ['B_OPS'],
            slackNotifyDmOnly: false,
            slackDndStart: '22:00',
            slackDndEnd: '08:30',
          },
          onUpdateSlackSettings,
        })}
      />,
    );

    // 1. Personal AGY reply style prompt save
    const styleTextarea = screen.getByLabelText('个人回复风格记忆（AGY）') as HTMLTextAreaElement;
    expect(styleTextarea.value).toBe('默认简洁直接');
    fireEvent.change(styleTextarea, {
      target: { value: '回复简短直接、优先中文、避免客套话' },
    });
    fireEvent.click(screen.getByRole('button', { name: '保存风格' }));
    await waitFor(() => {
      expect(onUpdateSlackSettings).toHaveBeenCalledWith({
        slackAgyStylePrompt: '回复简短直接、优先中文、避免客套话',
      });
    });

    // 2. Unmute channel chip
    expect(screen.getByText('#noisy-alerts')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '解除静音 #noisy-alerts' }));
    await waitFor(() => {
      expect(onUpdateSlackSettings).toHaveBeenCalledWith({
        slackMutedChannelIds: [],
        slackMutedChannelNames: {},
      });
    });

    // 3. Add muted bot & remove allowed bot
    const mutedBotInput = screen.getByLabelText('屏蔽的 Bot IDs');
    fireEvent.change(mutedBotInput, { target: { value: 'B_NEW_BOT' } });
    fireEvent.submit(mutedBotInput.closest('form')!);
    await waitFor(() => {
      expect(onUpdateSlackSettings).toHaveBeenCalledWith({
        slackMutedBotIds: ['B_SPAM', 'B_NEW_BOT'],
      });
    });

    fireEvent.click(screen.getByRole('button', { name: '移除允许 Bot B_OPS' }));
    await waitFor(() => {
      expect(onUpdateSlackSettings).toHaveBeenCalledWith({
        slackAllowedBotIds: [],
      });
    });

    // 4. Toggle DM-only desktop notifications, commit DND window on blur (not per keystroke), & clear DND window
    fireEvent.click(screen.getByLabelText('仅私信触发桌面通知'));
    await waitFor(() => {
      expect(onUpdateSlackSettings).toHaveBeenCalledWith({
        slackNotifyDmOnly: true,
      });
    });

    const dndStartInput = screen.getByLabelText('免打扰开始时间');
    const callsBeforeDndEdit = onUpdateSlackSettings.mock.calls.length;
    fireEvent.change(dndStartInput, { target: { value: '23:00' } });
    // Editing does not prematurely submit or disable input before blur
    expect(onUpdateSlackSettings).toHaveBeenCalledTimes(callsBeforeDndEdit);
    expect(dndStartInput).not.toBeDisabled();

    fireEvent.blur(dndStartInput);
    await waitFor(() => {
      expect(onUpdateSlackSettings).toHaveBeenCalledWith({
        slackDndStart: '23:00',
      });
    });

    fireEvent.click(screen.getByRole('button', { name: '清空免打扰' }));
    await waitFor(() => {
      expect(onUpdateSlackSettings).toHaveBeenCalledWith({
        slackDndStart: '',
        slackDndEnd: '',
      });
    });
  });

  it('retains SlackSettingsSection bot inputs on save failure and renders Mobile Window Control Accessibility card', async () => {
    const onUpdateSlackSettings = vi.fn(async () => {
      throw new Error('写入偏好失败');
    });
    const onOpenMacPrivacySettings = vi.fn(async () => undefined);

    const { rerender } = render(
      <SettingsView
        {...buildSettingsProps({
          activeSection: 'slack',
          onUpdateSlackSettings,
          onOpenMacPrivacySettings,
        })}
      />,
    );

    const mutedBotInput = screen.getByLabelText('屏蔽的 Bot IDs') as HTMLInputElement;
    fireEvent.change(mutedBotInput, { target: { value: 'B_KEEP_ME' } });
    fireEvent.submit(mutedBotInput.closest('form')!);

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('写入偏好失败');
    });
    // Input must remain intact after failed IPC write
    expect(mutedBotInput.value).toBe('B_KEEP_ME');

    // Switch to mobile section -> shows Mobile Window Control Accessibility permission card
    rerender(
      <SettingsView
        {...buildSettingsProps({
          activeSection: 'mobile',
          onOpenMacPrivacySettings,
        })}
      />,
    );

    expect(screen.getByText('移动窗口控制辅助功能')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '前往辅助功能设置' }));
    await waitFor(() => {
      expect(onOpenMacPrivacySettings).toHaveBeenCalledWith('accessibility');
    });

    // When live macOS Accessibility trust is granted, status pill flips to 已授权
    rerender(
      <SettingsView
        {...buildSettingsProps({
          activeSection: 'mobile',
          macSystemStatus: {
            macName: 'studio-mbp',
            battery: {
              hasBattery: true,
              percent: 100,
              charging: false,
              pluggedIn: true,
              powerSource: 'ac',
              remainingMinutes: null,
            },
            keepAwake: {
              active: false,
              expiresAt: null,
              remainingSec: 0,
              durationMinutes: null,
            },
            accessibilityGranted: true,
            updatedAt: Date.now(),
          },
          onOpenMacPrivacySettings,
        })}
      />,
    );
    expect(screen.getByText('已授权')).toBeInTheDocument();
    expect(screen.queryByText('需授权 Spacefold Desk')).not.toBeInTheDocument();
  });

  it('supports clean Appearance & Typography customization (preset, hex colors, UI font, zoom scale, and reset)', async () => {
    const onChangeTheme = vi.fn(async () => undefined);
    const onUpdateAppearance = vi.fn(async () => undefined);
    const onChangeSshFontSize = vi.fn(async () => undefined);

    const { rerender } = render(
      <SettingsView
        {...buildSettingsProps({
          activeSection: 'general',
          onChangeTheme,
          onUpdateAppearance,
          onChangeSshFontSize,
        })}
      />,
    );

    // Default state hides the Reset button
    expect(screen.queryByRole('button', { name: '恢复默认' })).not.toBeInTheDocument();

    // Switch dark theme preset via themed SpacefoldSelect popover -> calls onUpdateAppearance
    fireEvent.click(screen.getByRole('combobox', { name: '深色主题预设' }));
    fireEvent.click(screen.getByRole('option', { name: 'Tokyo Night' }));
    await waitFor(() => {
      expect(onUpdateAppearance).toHaveBeenCalledWith({ darkPreset: 'tokyo-night' });
    });

    // Open themed SpacefoldColorPicker popover and pick a curated swatch -> commits hex
    fireEvent.click(screen.getByRole('button', { name: '选择背景颜色' }));
    fireEvent.click(screen.getByRole('button', { name: '选择色板 #2E3440' }));
    await waitFor(() => {
      expect(onUpdateAppearance).toHaveBeenCalledWith({ darkBgColor: '#2E3440' });
    });

    // Type custom 6-char hex background color -> commits uppercase #RRGGBB
    const bgHexInput = screen.getByLabelText('背景色十六进制值') as HTMLInputElement;
    fireEvent.change(bgHexInput, { target: { value: '#1f2335' } });
    await waitFor(() => {
      expect(onUpdateAppearance).toHaveBeenCalledWith({ darkBgColor: '#1F2335' });
    });

    // Switch UI font family via themed SpacefoldSelect popover
    fireEvent.click(screen.getByRole('combobox', { name: '界面字体选择' }));
    fireEvent.click(screen.getByRole('option', { name: '圆润无衬线 (SF Pro Rounded)' }));
    await waitFor(() => {
      expect(onUpdateAppearance).toHaveBeenCalledWith({ uiFontFamily: 'rounded' });
    });

    // Switch UI zoom scale
    fireEvent.click(screen.getByRole('radio', { name: '115%' }));
    await waitFor(() => {
      expect(onUpdateAppearance).toHaveBeenCalledWith({ uiZoomFactor: 1.15 });
    });

    // Rerender with customized appearance -> Reset button appears and restores defaults cleanly
    rerender(
      <SettingsView
        {...buildSettingsProps({
          activeSection: 'general',
          preferences: {
            ...SAMPLE_PREFERENCES,
            theme: 'light',
            darkPreset: 'custom',
            darkBgColor: '#1F2335',
            darkFgColor: '#E6ECFF',
            uiFontFamily: 'rounded',
            uiZoomFactor: 1.15,
            sshFontSize: 16,
          },
          onChangeTheme,
          onUpdateAppearance,
          onChangeSshFontSize,
        })}
      />,
    );

    const resetBtn = screen.getByRole('button', { name: '恢复默认' });
    fireEvent.click(resetBtn);
    await waitFor(() => {
      expect(onChangeTheme).toHaveBeenCalledWith('dark');
      expect(onUpdateAppearance).toHaveBeenCalledWith({
        darkPreset: 'catppuccin',
        darkBgColor: '#24273A',
        darkFgColor: '#F0F4FF',
        uiFontFamily: 'system',
        uiZoomFactor: 1.08,
      });
      expect(onChangeSshFontSize).toHaveBeenCalledWith(13);
    });
  });
});
