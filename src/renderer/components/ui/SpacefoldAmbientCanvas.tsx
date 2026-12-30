import { memo, useEffect, useRef, useState, type ReactElement } from 'react';
import { ABYSS_VOID_FRAG_SHADER } from '../../../shared/abyss-void-shader';
import { hexToNormalizedRgb, mixRgb, parseHexRgb, rgbToHex } from '../../../shared/appearance';
import {
  useDarkAppearanceColors,
  useIsDarkTheme,
  usePrefersReducedMotion,
} from '../../lib/theme';
import { createFullscreenProgram, type FullscreenProgramHandle } from '../../lib/webgl';
import { paintAbyssParticles } from './abyss-particles';

export { ABYSS_VOID_FRAG_SHADER };

export interface SpacefoldAmbientCanvasProps {
  readonly className?: string;
  readonly paused?: boolean;
}

function AmbientFallbackBackdrop({
  isDark,
  darkBgColor,
  darkFgColor,
  className = '',
}: {
  readonly isDark: boolean;
  readonly darkBgColor: string;
  readonly darkFgColor: string;
  readonly className?: string;
}): ReactElement {
  const bgRgb = parseHexRgb(darkBgColor);
  const fgRgb = parseHexRgb(darkFgColor);
  const midRgb = mixRgb(bgRgb, fgRgb, 0.12);
  const pitHex = rgbToHex(mixRgb(bgRgb, { r: 0, g: 0, b: 0 }, 0.35));
  return (
    <div
      aria-hidden="true"
      data-testid="spacefold-ambient-fallback"
      className={`pointer-events-none fixed inset-0 z-0 overflow-hidden transition-colors duration-300 ${className}`.trim()}
      style={{
        background: isDark
          ? `radial-gradient(circle at 76% 78%, rgba(${fgRgb.r}, ${fgRgb.g}, ${fgRgb.b}, 0.14) 0%, rgba(${midRgb.r}, ${midRgb.g}, ${midRgb.b}, 0.24) 24%, rgba(${bgRgb.r}, ${bgRgb.g}, ${bgRgb.b}, 0.96) 62%, ${darkBgColor} 100%)`
          : 'radial-gradient(circle at 76% 78%, rgba(20, 20, 27, 0.11) 0%, rgba(110, 114, 130, 0.06) 24%, rgba(247, 247, 250, 0.96) 64%, #F7F7FA 100%)',
      }}
    >
      <svg
        className="absolute inset-0 h-full w-full opacity-55"
        viewBox="0 0 1200 800"
        preserveAspectRatio="xMidYMid slice"
        fill="none"
      >
        <g transform="translate(912 624)">
          <ellipse
            rx="210"
            ry="66"
            transform="rotate(-15)"
            stroke={
              isDark
                ? `rgba(${fgRgb.r},${fgRgb.g},${fgRgb.b},0.22)`
                : 'rgba(20,20,27,0.18)'
            }
            strokeWidth="2.5"
          />
          <circle
            r="74"
            fill={isDark ? pitHex : '#0B0B10'}
            stroke={
              isDark
                ? `rgba(${fgRgb.r},${fgRgb.g},${fgRgb.b},0.40)`
                : 'rgba(255,255,255,0.82)'
            }
            strokeWidth="2"
          />
          <ellipse
            rx="168"
            ry="44"
            transform="rotate(-15)"
            stroke={
              isDark
                ? `rgba(${fgRgb.r},${fgRgb.g},${fgRgb.b},0.32)`
                : 'rgba(34,35,44,0.28)'
            }
            strokeWidth="1.5"
          />
        </g>
      </svg>
    </div>
  );
}

/**
 * Full-screen WebGL2 3D Gargantua wormhole ambient backdrop.
 * - Caps DPR at 1.5 for thermal & battery efficiency
 * - Auto-pauses rendering when `document.hidden` is true
 * - Respects `prefers-reduced-motion` (single static frame, zero rAF)
 * - Releases all WebGL2 resources cleanly on unmount
 * - Degrades gracefully to CSS/SVG fallback when WebGL2 is unavailable
 */
export const SpacefoldAmbientCanvas = memo(function SpacefoldAmbientCanvas({
  className = '',
  paused = false,
}: SpacefoldAmbientCanvasProps): ReactElement {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const particleCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const isDark = useIsDarkTheme();
  const darkColors = useDarkAppearanceColors();
  const reducedMotion = usePrefersReducedMotion();
  const [fallbackMode, setFallbackMode] = useState<boolean>(false);

  const targetDarkRef = useRef<number>(isDark ? 1.0 : 0.0);
  const currentDarkRef = useRef<number>(isDark ? 1.0 : 0.0);
  const darkBgRgbRef = useRef<readonly [number, number, number]>(
    hexToNormalizedRgb(darkColors.darkBgColor),
  );
  const darkFgRgbRef = useRef<readonly [number, number, number]>(
    hexToNormalizedRgb(darkColors.darkFgColor),
  );
  const paletteDirtyRef = useRef<boolean>(false);
  const reducedMotionRef = useRef<boolean>(reducedMotion);
  const pausedRef = useRef<boolean>(paused);
  const renderOnceRef = useRef<(() => void) | null>(null);

  targetDarkRef.current = isDark ? 1.0 : 0.0;
  reducedMotionRef.current = reducedMotion;
  pausedRef.current = paused;
  const nextBgRgb = hexToNormalizedRgb(darkColors.darkBgColor);
  const nextFgRgb = hexToNormalizedRgb(darkColors.darkFgColor);
  if (
    nextBgRgb[0] !== darkBgRgbRef.current[0] ||
    nextBgRgb[1] !== darkBgRgbRef.current[1] ||
    nextBgRgb[2] !== darkBgRgbRef.current[2] ||
    nextFgRgb[0] !== darkFgRgbRef.current[0] ||
    nextFgRgb[1] !== darkFgRgbRef.current[1] ||
    nextFgRgb[2] !== darkFgRgbRef.current[2]
  ) {
    darkBgRgbRef.current = nextBgRgb;
    darkFgRgbRef.current = nextFgRgb;
    paletteDirtyRef.current = true;
  }

  useEffect(() => {
    if (fallbackMode) {
      return undefined;
    }
    const canvas = canvasRef.current;
    if (!canvas) {
      return undefined;
    }

    let gl: WebGL2RenderingContext | null = null;
    try {
      gl = canvas.getContext('webgl2', {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        powerPreference: 'low-power',
        preserveDrawingBuffer: false,
      });
    } catch {
      gl = null;
    }

    if (!gl) {
      setFallbackMode(true);
      return undefined;
    }

    const handle: FullscreenProgramHandle | null = createFullscreenProgram(
      gl,
      ABYSS_VOID_FRAG_SHADER,
    );
    if (!handle) {
      if (!gl.isContextLost()) {
        gl.getExtension('WEBGL_lose_context')?.loseContext();
      }
      setFallbackMode(true);
      return undefined;
    }

    const glCtx = gl;
    const uSizeLoc = glCtx.getUniformLocation(handle.program, 'uSize');
    const uTimeLoc = glCtx.getUniformLocation(handle.program, 'uTime');
    const uIsDarkLoc = glCtx.getUniformLocation(handle.program, 'uIsDark');
    const uDarkBgLoc = glCtx.getUniformLocation(handle.program, 'uDarkBg');
    const uDarkFgLoc = glCtx.getUniformLocation(handle.program, 'uDarkFg');

    const particleCanvas = particleCanvasRef.current;
    let particleCtx: CanvasRenderingContext2D | null = null;
    if (particleCanvas) {
      try {
        particleCtx = particleCanvas.getContext('2d');
      } catch {
        particleCtx = null;
      }
    }

    let width = 1;
    let height = 1;
    let cssWidth = 1;
    let cssHeight = 1;
    let particleDpr = 1;
    let elapsedSec = 12.0;
    let lastStampMs = 0;
    let rafId: number | null = null;
    let frameTimer: number | null = null;
    let blurTimer: number | null = null;
    let blurFrozen = typeof document.hasFocus === 'function' ? !document.hasFocus() : false;
    let hasPaintedInitialFrame = false;
    let destroyed = false;

    const BLUR_FREEZE_DELAY_MS = 2000;
    const AMBIENT_FRAME_INTERVAL_MS = 33; // ~30fps for slow cosmic drift (full-rate during theme crossfade)

    const resize = (): void => {
      if (destroyed) {
        return;
      }
      const dpr = Math.min(window.devicePixelRatio || 1, 1.25);
      const rect = canvas.getBoundingClientRect();
      const cssW = Math.max(1, rect.width || window.innerWidth || 1);
      const cssH = Math.max(1, rect.height || window.innerHeight || 1);
      const nextW = Math.max(1, Math.round(cssW * dpr));
      const nextH = Math.max(1, Math.round(cssH * dpr));
      cssWidth = cssW;
      cssHeight = cssH;
      particleDpr = dpr;
      if (nextW !== width || nextH !== height) {
        width = nextW;
        height = nextH;
        canvas.width = width;
        canvas.height = height;
        glCtx.viewport(0, 0, width, height);
        if (particleCanvas) {
          particleCanvas.width = width;
          particleCanvas.height = height;
        }
      }
    };

    const drawFrame = (): void => {
      if (destroyed || glCtx.isContextLost()) {
        return;
      }
      glCtx.useProgram(handle.program);
      if (uSizeLoc) {
        glCtx.uniform2f(uSizeLoc, width, height);
      }
      if (uTimeLoc) {
        glCtx.uniform1f(uTimeLoc, elapsedSec);
      }
      if (uIsDarkLoc) {
        glCtx.uniform1f(uIsDarkLoc, currentDarkRef.current);
      }
      if (uDarkBgLoc) {
        const [br, bg, bb] = darkBgRgbRef.current;
        glCtx.uniform4f(uDarkBgLoc, br, bg, bb, 1.0);
      }
      if (uDarkFgLoc) {
        const [fr, fg, fb] = darkFgRgbRef.current;
        glCtx.uniform4f(uDarkFgLoc, fr, fg, fb, 1.0);
      }
      paletteDirtyRef.current = false;
      handle.draw();
      hasPaintedInitialFrame = true;

      if (particleCtx) {
        particleCtx.setTransform(particleDpr, 0, 0, particleDpr, 0, 0);
        paintAbyssParticles(
          particleCtx,
          cssWidth,
          cssHeight,
          elapsedSec,
          currentDarkRef.current >= 0.5,
        );
      }
    };

    const clearBlurTimer = (): void => {
      if (blurTimer !== null) {
        window.clearTimeout(blurTimer);
        blurTimer = null;
      }
    };

    const stopLoop = (): void => {
      if (rafId !== null) {
        window.cancelAnimationFrame(rafId);
        rafId = null;
      }
      if (frameTimer !== null) {
        window.clearTimeout(frameTimer);
        frameTimer = null;
      }
      lastStampMs = 0;
    };

    const scheduleNextFrame = (isTransitioningTheme: boolean): void => {
      if (destroyed || document.hidden || blurFrozen || pausedRef.current || reducedMotionRef.current) {
        return;
      }
      if (isTransitioningTheme) {
        rafId = window.requestAnimationFrame(tick);
        return;
      }
      // Delay via timer before queuing rAF so 120Hz displays do not wake JS 4x per rendered frame
      frameTimer = window.setTimeout(() => {
        frameTimer = null;
        if (
          !destroyed &&
          !document.hidden &&
          !blurFrozen &&
          !pausedRef.current &&
          !reducedMotionRef.current &&
          rafId === null
        ) {
          rafId = window.requestAnimationFrame(tick);
        }
      }, AMBIENT_FRAME_INTERVAL_MS);
    };

    const tick = (nowMs: number): void => {
      rafId = null;
      if (destroyed || document.hidden || blurFrozen || pausedRef.current || reducedMotionRef.current) {
        return;
      }
      const target = targetDarkRef.current;
      if (lastStampMs > 0) {
        const dt = Math.min(0.1, Math.max(0, (nowMs - lastStampMs) / 1000));
        elapsedSec = (elapsedSec + dt) % 3600;
        const diff = target - currentDarkRef.current;
        if (Math.abs(diff) > 0.002) {
          currentDarkRef.current += diff * Math.min(1, dt * 7.5);
        } else {
          currentDarkRef.current = target;
        }
      }
      lastStampMs = nowMs;
      drawFrame();
      const stillTransitioning = Math.abs(target - currentDarkRef.current) > 0.002;
      scheduleNextFrame(stillTransitioning);
    };

    const startOrRender = (): void => {
      resize();
      if (pausedRef.current) {
        stopLoop();
        return;
      }
      if (reducedMotionRef.current) {
        stopLoop();
        currentDarkRef.current = targetDarkRef.current;
        if (!document.hidden) {
          drawFrame();
        }
        return;
      }
      if (document.hidden) {
        stopLoop();
        return;
      }
      if (blurFrozen) {
        stopLoop();
        const themeChangedWhileFrozen =
          Math.abs(targetDarkRef.current - currentDarkRef.current) > 0.002;
        if (themeChangedWhileFrozen || paletteDirtyRef.current || !hasPaintedInitialFrame) {
          currentDarkRef.current = targetDarkRef.current;
          drawFrame();
        }
        return;
      }
      const isTransitioningTheme = Math.abs(targetDarkRef.current - currentDarkRef.current) > 0.002;
      if (isTransitioningTheme && frameTimer !== null) {
        window.clearTimeout(frameTimer);
        frameTimer = null;
      }
      if (rafId === null && frameTimer === null) {
        lastStampMs = 0;
        rafId = window.requestAnimationFrame(tick);
      }
    };

    renderOnceRef.current = startOrRender;

    const handleVisibilityChange = (): void => {
      if (document.hidden) {
        clearBlurTimer();
        stopLoop();
      } else {
        if (typeof document.hasFocus === 'function' && document.hasFocus()) {
          clearBlurTimer();
          blurFrozen = false;
        }
        startOrRender();
      }
    };

    const handleWindowBlur = (): void => {
      if (destroyed || blurFrozen || blurTimer !== null) {
        return;
      }
      blurTimer = window.setTimeout(() => {
        blurTimer = null;
        if (!destroyed) {
          blurFrozen = true;
          stopLoop();
        }
      }, BLUR_FREEZE_DELAY_MS);
    };

    const handleWindowFocus = (): void => {
      clearBlurTimer();
      blurFrozen = false;
      if (!document.hidden) {
        startOrRender();
      }
    };

    const handleResize = (): void => {
      resize();
      if (!document.hidden && !pausedRef.current && (reducedMotionRef.current || blurFrozen)) {
        drawFrame();
      }
    };

    const handleContextLost = (event: Event): void => {
      event.preventDefault();
      clearBlurTimer();
      stopLoop();
      setFallbackMode(true);
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('blur', handleWindowBlur);
    window.addEventListener('focus', handleWindowFocus);
    window.addEventListener('resize', handleResize);
    canvas.addEventListener('webglcontextlost', handleContextLost);

    let resizeObserver: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(handleResize);
      resizeObserver.observe(canvas);
    }

    startOrRender();

    return () => {
      destroyed = true;
      renderOnceRef.current = null;
      clearBlurTimer();
      stopLoop();
      resizeObserver?.disconnect();
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('blur', handleWindowBlur);
      window.removeEventListener('focus', handleWindowFocus);
      window.removeEventListener('resize', handleResize);
      canvas.removeEventListener('webglcontextlost', handleContextLost);
      handle.dispose();
    };
  }, [fallbackMode]);

  // Trigger a clean repaint or pause/resume when theme, custom colors, reduced-motion, or opaque coverage changes
  useEffect(() => {
    renderOnceRef.current?.();
  }, [isDark, darkColors.darkBgColor, darkColors.darkFgColor, reducedMotion, paused]);

  if (fallbackMode) {
    return (
      <AmbientFallbackBackdrop
        isDark={isDark}
        darkBgColor={darkColors.darkBgColor}
        darkFgColor={darkColors.darkFgColor}
        className={className}
      />
    );
  }

  return (
    <>
      <canvas
        ref={canvasRef}
        aria-hidden="true"
        data-testid="spacefold-ambient-canvas"
        className={`pointer-events-none fixed inset-0 z-0 h-full w-full ${className}`.trim()}
      />
      <canvas
        ref={particleCanvasRef}
        aria-hidden="true"
        data-testid="spacefold-ambient-particles"
        className={`pointer-events-none fixed inset-0 z-0 h-full w-full ${className}`.trim()}
      />
    </>
  );
});
