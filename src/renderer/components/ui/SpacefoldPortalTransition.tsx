import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useRef,
  type ReactElement,
} from 'react';
import { useIsDarkTheme, usePrefersReducedMotion } from '../../lib/theme';
import { createFullscreenProgram, type FullscreenProgramHandle } from '../../lib/webgl';

/**
 * Faithful WebGL2 (#version 300 es) 1:1 port of mobile `abyss_portal_transition.frag`:
 * - Click-origin expanding volumetric abyssal plasma rift + velvety smoke collar
 * - Early-phase miniature Gargantua singularity ignition + 4-point celestial starburst
 * - Monochrome obsidian silver-white (Dark) & sumi-e ink-silver (Light), premultiplied alpha
 */
export const ABYSS_PORTAL_FRAG_SHADER = `#version 300 es
precision highp float;

uniform vec2 uSize;
uniform vec2 uOrigin;
uniform float uRadius;
uniform float uProgress;
uniform float uReversing;
uniform float uIsDark;

out vec4 fragColor;

const float PI = 3.14159265359;

mat2 rot2(float a) {
  float c = cos(a);
  float s = sin(a);
  return mat2(c, -s, s, c);
}

float hash21(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float fbm3(vec2 p) {
  float v = 0.0;
  float amp = 0.52;
  mat2 m = mat2(0.80, -0.60, 0.60, 0.80);
  for (int i = 0; i < 3; i++) {
    v += amp * noise(p);
    p = m * p * 2.06 + vec2(13.7, 27.3);
    amp *= 0.48;
  }
  return v;
}

float ridged3(vec2 p) {
  float v = 0.0;
  float amp = 0.55;
  mat2 m = mat2(0.80, -0.60, 0.60, 0.80);
  for (int i = 0; i < 3; i++) {
    float n = 1.0 - abs(noise(p) * 2.0 - 1.0);
    v += amp * (n * n);
    p = m * p * 2.15 + vec2(9.2, 19.8);
    amp *= 0.47;
  }
  return v;
}

void main() {
  vec2 res = max(uSize, vec2(1.0));
  vec2 fragCoord = vec2(gl_FragCoord.x, res.y - gl_FragCoord.y);
  float minDim = max(min(res.x, res.y), 1.0);
  float prog = clamp(uProgress, 0.0, 1.0);
  float rev = uReversing;
  float isDark = uIsDark;

  float intensity = pow(sin(prog * PI), 0.92);
  if (intensity <= 0.004) {
    fragColor = vec4(0.0);
    return;
  }

  vec2 p = (fragCoord - uOrigin) / minDim;
  float r = length(p);
  float targetR = max(uRadius, 0.0) / minDim;
  float dir = rev > 0.5 ? -1.0 : 1.0;

  // Desktop calibration: softly restrain glow while the portal circle is still small
  // so clicking never flashes a harsh white hotspot at the cursor.
  float earlySoft = 0.34 + 0.66 * smoothstep(0.02, 0.26, targetR);

  float spin = dir * prog * 3.8;
  float vortexTwist = spin + dir * (1.8 / (r + 0.26));
  vec2 swP = rot2(vortexTwist) * p;
  vec2 swFast = rot2(spin * 1.35 + dir * (2.6 / (r + 0.20))) * p;

  float cloud = fbm3(swP * 3.8 + vec2(prog * 1.5 * dir, -prog * 1.1));
  float plasma = ridged3(swFast * 5.0 + vec2(cloud * 1.35, -prog * 2.0 * dir));
  float fineFilaments = pow(clamp(plasma, 0.0, 1.0), 2.5);

  float edgeWarp = (cloud - 0.48) * 0.068 * intensity +
                   (fineFilaments - 0.35) * 0.036 * intensity;
  float d = r - (targetR + edgeWarp);

  float innerFeather = smoothstep(-0.13 * intensity - 0.015, 0.0, d);
  float outerFeather = smoothstep(0.18 * intensity + 0.028, 0.0, d);
  float rimBand = innerFeather * outerFeather;

  float smokeDensity = exp(-pow(d / (0.062 * intensity + 0.016), 2.0));
  float smokeAlpha = smokeDensity * (0.58 + 0.42 * cloud) * 0.50 * intensity * earlySoft;

  float innerMist = smoothstep(-0.20 * intensity, -0.01, d) * step(d, 0.015) *
                    (0.35 + 0.65 * cloud) * 0.22 * (1.0 - prog) * intensity * earlySoft;

  float shockGlow = exp(-abs(d) * (14.5 - 3.5 * cloud)) * (0.45 + 0.55 * cloud);
  float tendrils = exp(-abs(d - 0.022 * intensity) * 10.5) * fineFilaments * 0.92;

  float doppler = clamp(0.75 + 0.38 * sin(atan(p.y, p.x + 1e-5) * 2.0 - spin * 1.6 + cloud * 4.2), 0.42, 1.18);
  float photonLip = exp(-abs(d) * 46.0) * (0.55 + 0.45 * fineFilaments) * doppler;
  float outerHalo = exp(-abs(d - 0.044 * intensity) * 28.0) * (0.42 + 0.52 * plasma);

  float flashEnv = 0.0;
  float corePitAlpha = 0.0;
  float coreBurst = 0.0;
  float coreDisk = 0.0;
  float starCross = 0.0;
  if (prog < 0.34) {
    float fadeIn = smoothstep(0.0, 0.09, prog);
    float fadeOut = pow(clamp(1.0 - prog / 0.34, 0.0, 1.0), 1.65);
    flashEnv = fadeIn * fadeOut;
    float singR = 0.020 + 0.045 * (1.0 - fadeOut);
    corePitAlpha = smoothstep(singR * 1.15, singR * 0.65, r) * flashEnv * 0.42;
    coreBurst = exp(-abs(r - singR) * 44.0) * flashEnv * 0.28;

    vec2 tp = rot2(-0.26 + spin * 0.32) * p;
    float dr = length(vec2(tp.x, tp.y * 2.8));
    coreDisk = exp(-abs(dr - singR * 1.35) * 26.0) * (0.55 + 0.45 * plasma) * flashEnv * 0.24;

    float sx = exp(-abs(p.x) * 74.0) * exp(-abs(p.y) * (14.0 + 14.0 * prog));
    float sy = exp(-abs(p.y) * 74.0) * exp(-abs(p.x) * (14.0 + 14.0 * prog));
    starCross = (sx + sy) * flashEnv * 0.18;
  }

  vec3 obsidianCol = isDark > 0.5 ? vec3(0.018, 0.019, 0.026) : vec3(0.06, 0.06, 0.09);
  vec3 deepSlate   = isDark > 0.5 ? vec3(0.20, 0.22, 0.28) : vec3(0.15, 0.16, 0.22);
  vec3 platinum    = isDark > 0.5 ? vec3(0.56, 0.59, 0.68) : vec3(0.32, 0.34, 0.42);
  vec3 silverGlow  = isDark > 0.5 ? vec3(0.76, 0.79, 0.86) : vec3(0.54, 0.56, 0.64);
  vec3 pearlLight  = vec3(0.92, 0.94, 0.97);
  vec3 iceGlint    = isDark > 0.5 ? vec3(0.66, 0.80, 0.88) : vec3(0.40, 0.44, 0.54);

  vec3 plasmaRgb = vec3(0.0);
  plasmaRgb += mix(deepSlate, platinum, cloud) * (shockGlow * 0.46 + innerMist * 0.42);
  plasmaRgb += mix(platinum, silverGlow, smoothstep(0.3, 0.85, plasma)) * tendrils * 0.56;
  plasmaRgb += mix(platinum, iceGlint, smoothstep(0.62, 0.92, cloud) * 0.36) * outerHalo * 0.36;
  plasmaRgb += mix(platinum, pearlLight, 0.68) * photonLip * 0.56;
  plasmaRgb += mix(platinum, pearlLight, 0.58) * (coreBurst + coreDisk) * 0.55;
  plasmaRgb += pearlLight * starCross * 0.55;
  plasmaRgb *= intensity * earlySoft * (isDark > 0.5 ? 0.66 : 0.74);

  float visibleRim = clamp(rimBand + flashEnv * 0.65 + smoothstep(0.20, 0.0, abs(d)), 0.0, 1.0);
  plasmaRgb *= visibleRim;

  float baseSmokeA = clamp((smokeAlpha + innerMist + corePitAlpha) * visibleRim, 0.0, 0.68);
  float glowLum = max(plasmaRgb.r, max(plasmaRgb.g, plasmaRgb.b));
  float outAlpha = clamp(max(baseSmokeA, glowLum), 0.0, 0.88);

  // Premultiplied alpha compositing for WebGL2 transparent canvas with smooth highlight compression
  vec3 outRgb = obsidianCol * baseSmokeA + plasmaRgb;
  outRgb = outRgb / (1.0 + outRgb * 0.72);
  float finalAlpha = clamp(max(outAlpha, max(outRgb.r, max(outRgb.g, outRgb.b))), 0.0, 0.88);
  outRgb = clamp(outRgb, 0.0, finalAlpha);

  fragColor = vec4(outRgb, finalAlpha);
}
`;

export interface PortalOrigin {
  readonly x: number;
  readonly y: number;
}

export interface PortalTriggerOptions {
  readonly durationMs?: number;
  readonly reversing?: boolean;
  readonly clipTarget?: HTMLElement | null;
}

export interface SpacefoldPortalHandle {
  readonly trigger: (origin: PortalOrigin, options?: PortalTriggerOptions) => void;
  readonly cancel: () => void;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function easeOutQuart(t: number): number {
  const u = 1 - clamp(t, 0, 1);
  return 1 - u * u * u * u;
}

function easeInOutCubic(t: number): number {
  const x = clamp(t, 0, 1);
  return x < 0.5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2;
}

function farthestCornerDistance(w: number, h: number, ox: number, oy: number): number {
  const dx = Math.max(ox, w - ox);
  const dy = Math.max(oy, h - oy);
  return Math.hypot(dx, dy) + 18;
}

function paintShockwaveSparks(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  radius: number,
  progress: number,
  reversing: boolean,
  isDark: boolean,
  includeFallbackRim: boolean,
): void {
  const p = clamp(progress, 0, 1);
  const intensity = Math.pow(Math.sin(p * Math.PI), 0.92);
  if (intensity <= 0.008) {
    return;
  }

  const prevComposite = ctx.globalCompositeOperation;
  // Soften early small-circle glow so sparks & fallback rim never pile into a bright flash at click origin
  const radiusGate = clamp((radius - 28) / 140, 0, 1);

  // Fallback volumetric rim if WebGL2 context is unavailable
  if (includeFallbackRim && radius > 6) {
    const rimAlphaScale = 0.35 + 0.65 * radiusGate;
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, cy, radius, 0, Math.PI * 2);
    ctx.strokeStyle = isDark
      ? `rgba(218, 222, 234, ${(0.44 * intensity * rimAlphaScale).toFixed(3)})`
      : `rgba(20, 20, 27, ${(0.34 * intensity * rimAlphaScale).toFixed(3)})`;
    ctx.lineWidth = Math.max(1.2, 3.0 * intensity);
    ctx.stroke();

    ctx.beginPath();
    ctx.arc(cx, cy, radius + 3, 0, Math.PI * 2);
    ctx.strokeStyle = isDark
      ? `rgba(170, 176, 194, ${(0.20 * intensity * rimAlphaScale).toFixed(3)})`
      : `rgba(68, 70, 86, ${(0.16 * intensity * rimAlphaScale).toFixed(3)})`;
    ctx.lineWidth = Math.max(3, 10 * intensity);
    ctx.stroke();
    ctx.restore();
  }

  if (radiusGate <= 0.02) {
    ctx.globalCompositeOperation = prevComposite;
    return;
  }

  // Desktop-calibrated golden-angle curved comet trails (20 restrained sparks, non-additive to prevent hotspots)
  const dir = reversing ? -1.0 : 1.0;
  const spin = dir * p * Math.PI * 3.0;
  ctx.globalCompositeOperation = 'source-over';
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  const sparkCount = 20;
  const trailSteps = 4;

  for (let i = 0; i < sparkCount; i += 1) {
    const baseAngle = i * 2.3999632; // golden-angle spread
    const angSpeed = 0.92 + (i % 4) * 0.22;
    const aHead = baseAngle + spin * angSpeed;
    const radialOffset = ((i * 11) % 30 - 11) * intensity;
    const rHead = Math.max(6.0, radius + 4.0 + radialOffset);

    let rCol: number;
    let gCol: number;
    let bCol: number;
    if (isDark) {
      if (i % 8 === 0) {
        rCol = 236; gCol = 238; bCol = 246;
      } else if (i % 9 === 0) {
        rCol = 176; gCol = 204; bCol = 228;
      } else if (i % 5 === 0) {
        rCol = 216; gCol = 220; bCol = 232;
      } else if (i % 2 === 0) {
        rCol = 196; gCol = 200; bCol = 216;
      } else {
        rCol = 152; gCol = 158; bCol = 178;
      }
    } else {
      if (i % 8 === 0) {
        rCol = 18; gCol = 18; bCol = 26;
      } else if (i % 5 === 0) {
        rCol = 42; gCol = 44; bCol = 56;
      } else if (i % 2 === 0) {
        rCol = 70; gCol = 72; bCol = 88;
      } else {
        rCol = 106; gCol = 109; bCol = 128;
      }
    }

    const dot = (0.95 + (i % 3) * 0.42) * (0.55 + 0.45 * intensity);
    const alpha = (isDark ? 0.50 : 0.34) * intensity * radiusGate;

    const arcSpan = dir * (0.12 + (i % 3) * 0.045) * (0.6 + 0.4 * intensity);
    const rSpan = (6.0 + (i % 4) * 3.2) * intensity;
    const tailR = Math.max(4.0, rHead + rSpan);
    const tailX = cx + Math.cos(aHead - arcSpan) * tailR;
    const tailY = cy + Math.sin(aHead - arcSpan) * tailR;

    ctx.beginPath();
    ctx.moveTo(tailX, tailY);
    let prevX = tailX;
    let prevY = tailY;
    for (let s = 1; s <= trailSteps; s += 1) {
      const u = s / trailSteps;
      const a = aHead - arcSpan * (1.0 - u);
      const r = Math.max(4.0, rHead + rSpan * (1.0 - u));
      const px = cx + Math.cos(a) * r;
      const py = cy + Math.sin(a) * r;
      if (s < trailSteps) {
        ctx.quadraticCurveTo(prevX, prevY, (prevX + px) * 0.5, (prevY + py) * 0.5);
      } else {
        ctx.quadraticCurveTo(prevX, prevY, px, py);
      }
      prevX = px;
      prevY = py;
    }

    const headX = prevX;
    const headY = prevY;
    if (Math.hypot(headX - tailX, headY - tailY) > 1.0) {
      const grad = ctx.createLinearGradient(tailX, tailY, headX, headY);
      grad.addColorStop(0, `rgba(${rCol},${gCol},${bCol},0)`);
      grad.addColorStop(1, `rgba(${rCol},${gCol},${bCol},${clamp(alpha * 0.48, 0, 0.55).toFixed(3)})`);
      ctx.strokeStyle = grad;
      ctx.lineWidth = clamp(dot * 0.85, 0.55, 1.8);
      ctx.stroke();
    }

    ctx.fillStyle = `rgba(${rCol},${gCol},${bCol},${clamp(alpha * 0.18, 0, 0.24).toFixed(3)})`;
    ctx.beginPath();
    ctx.arc(headX, headY, dot * 1.9, 0, Math.PI * 2);
    ctx.fill();

    const coreR = isDark ? Math.round(rCol + (255 - rCol) * 0.28) : rCol;
    const coreG = isDark ? Math.round(gCol + (255 - gCol) * 0.28) : gCol;
    const coreB = isDark ? Math.round(bCol + (255 - bCol) * 0.28) : bCol;
    ctx.fillStyle = `rgba(${coreR},${coreG},${coreB},${clamp(alpha * 0.9, 0, 0.72).toFixed(3)})`;
    ctx.beginPath();
    ctx.arc(headX, headY, dot * 0.8, 0, Math.PI * 2);
    ctx.fill();
  }

  ctx.globalCompositeOperation = prevComposite;
}

interface PortalGlState {
  readonly gl: WebGL2RenderingContext;
  readonly handle: FullscreenProgramHandle;
  readonly uSize: WebGLUniformLocation | null;
  readonly uOrigin: WebGLUniformLocation | null;
  readonly uRadius: WebGLUniformLocation | null;
  readonly uProgress: WebGLUniformLocation | null;
  readonly uReversing: WebGLUniformLocation | null;
  readonly uIsDark: WebGLUniformLocation | null;
}

/**
 * Full-window Spacefold Gravitational Vortex Portal transition overlay (1:1 port of mobile
 * `AbyssVortexPageRoute` + `abyss_portal_transition.frag` + 32 curved comet-trail sparks).
 * - Zero GPU/CPU cost at rest (WebGL2 context lazily initialized only on first trigger)
 * - Direct DOM style choreography on the target workspace node (0 React re-renders during flight)
 * - Fully respects `prefers-reduced-motion`
 */
export const SpacefoldPortalOverlay = forwardRef<SpacefoldPortalHandle>(
  function SpacefoldPortalOverlay(_props, ref): ReactElement {
    const glCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const fxCanvasRef = useRef<HTMLCanvasElement | null>(null);
    const isDark = useIsDarkTheme();
    const reducedMotion = usePrefersReducedMotion();

    const isDarkRef = useRef(isDark);
    const reducedMotionRef = useRef(reducedMotion);
    isDarkRef.current = isDark;
    reducedMotionRef.current = reducedMotion;

    const glStateRef = useRef<PortalGlState | null>(null);
    const glInitAttemptedRef = useRef<boolean>(false);
    const rafIdRef = useRef<number | null>(null);
    const activeClipTargetRef = useRef<HTMLElement | null>(null);

    const clearTargetStyles = (target: HTMLElement | null): void => {
      if (!target) return;
      target.style.clipPath = '';
      target.style.transform = '';
      target.style.transformOrigin = '';
    };

    const setCanvasesVisible = (visible: boolean): void => {
      const display = visible ? 'block' : 'none';
      if (glCanvasRef.current) {
        glCanvasRef.current.style.display = display;
      }
      if (fxCanvasRef.current) {
        fxCanvasRef.current.style.display = display;
      }
    };

    const shrinkCanvases = (): void => {
      if (glCanvasRef.current && (glCanvasRef.current.width !== 1 || glCanvasRef.current.height !== 1)) {
        glCanvasRef.current.width = 1;
        glCanvasRef.current.height = 1;
      }
      if (fxCanvasRef.current && (fxCanvasRef.current.width !== 1 || fxCanvasRef.current.height !== 1)) {
        fxCanvasRef.current.width = 1;
        fxCanvasRef.current.height = 1;
      }
    };

    const stopActiveAnimation = (): void => {
      if (rafIdRef.current !== null) {
        window.cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      clearTargetStyles(activeClipTargetRef.current);
      activeClipTargetRef.current = null;
      setCanvasesVisible(false);
      shrinkCanvases();
    };

    const ensureGlState = (): PortalGlState | null => {
      if (glStateRef.current) {
        if (glStateRef.current.gl.isContextLost()) {
          glStateRef.current = null;
          glInitAttemptedRef.current = false;
        } else {
          return glStateRef.current;
        }
      }
      if (glInitAttemptedRef.current) {
        return null;
      }
      glInitAttemptedRef.current = true;

      const canvas = glCanvasRef.current;
      if (!canvas) {
        return null;
      }

      let gl: WebGL2RenderingContext | null = null;
      try {
        gl = canvas.getContext('webgl2', {
          alpha: true,
          premultipliedAlpha: true,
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
        return null;
      }

      const handle = createFullscreenProgram(gl, ABYSS_PORTAL_FRAG_SHADER);
      if (!handle) {
        if (!gl.isContextLost()) {
          gl.getExtension('WEBGL_lose_context')?.loseContext();
        }
        return null;
      }

      const state: PortalGlState = {
        gl,
        handle,
        uSize: gl.getUniformLocation(handle.program, 'uSize'),
        uOrigin: gl.getUniformLocation(handle.program, 'uOrigin'),
        uRadius: gl.getUniformLocation(handle.program, 'uRadius'),
        uProgress: gl.getUniformLocation(handle.program, 'uProgress'),
        uReversing: gl.getUniformLocation(handle.program, 'uReversing'),
        uIsDark: gl.getUniformLocation(handle.program, 'uIsDark'),
      };
      glStateRef.current = state;
      return state;
    };

    useImperativeHandle(
      ref,
      () => ({
        cancel: () => {
          stopActiveAnimation();
        },
        trigger: (origin: PortalOrigin, options: PortalTriggerOptions = {}) => {
          stopActiveAnimation();
          if (reducedMotionRef.current || document.hidden) {
            return;
          }

          const cssW = Math.max(1, window.innerWidth || 1);
          const cssH = Math.max(1, window.innerHeight || 1);
          const ox = clamp(origin.x, 0, cssW);
          const oy = clamp(origin.y, 0, cssH);
          const dpr = Math.min(window.devicePixelRatio || 1, 1.25);
          const pxW = Math.max(1, Math.round(cssW * dpr));
          const pxH = Math.max(1, Math.round(cssH * dpr));

          const glCanvas = glCanvasRef.current;
          const fxCanvas = fxCanvasRef.current;
          if (!glCanvas || !fxCanvas) {
            return;
          }

          if (glCanvas.width !== pxW || glCanvas.height !== pxH) {
            glCanvas.width = pxW;
            glCanvas.height = pxH;
          }
          if (fxCanvas.width !== pxW || fxCanvas.height !== pxH) {
            fxCanvas.width = pxW;
            fxCanvas.height = pxH;
          }

          const glState = ensureGlState();
          let fxCtx: CanvasRenderingContext2D | null = null;
          try {
            fxCtx = fxCanvas.getContext('2d');
          } catch {
            fxCtx = null;
          }

          const clipTarget = options.clipTarget ?? null;
          activeClipTargetRef.current = clipTarget;
          const targetRect = clipTarget ? clipTarget.getBoundingClientRect() : null;
          const localX = targetRect ? ox - targetRect.left : ox;
          const localY = targetRect ? oy - targetRect.top : oy;

          const durationMs = Math.max(200, options.durationMs ?? 380);
          const reversing = options.reversing === true;
          const maxRadius = farthestCornerDistance(cssW, cssH, ox, oy);
          const startMs = performance.now();

          setCanvasesVisible(true);
          if (clipTarget) {
            clipTarget.style.transformOrigin = `${localX.toFixed(1)}px ${localY.toFixed(1)}px`;
          }

          const step = (nowMs: number): void => {
            rafIdRef.current = null;
            const rawP = clamp((nowMs - startMs) / durationMs, 0, 1);

            if (rawP >= 1) {
              if (glState && !glState.gl.isContextLost()) {
                glState.gl.viewport(0, 0, pxW, pxH);
                glState.gl.clearColor(0, 0, 0, 0);
                glState.gl.clear(glState.gl.COLOR_BUFFER_BIT);
              }
              if (fxCtx) {
                fxCtx.setTransform(1, 0, 0, 1, 0, 0);
                fxCtx.clearRect(0, 0, pxW, pxH);
              }
              stopActiveAnimation();
              return;
            }

            const clipProgress = easeInOutCubic(rawP);
            const settleCurved = easeOutQuart(rawP);
            const portalRadius = maxRadius * clipProgress;

            // Synchronized gravitational clip-path reveal + refined desktop micro-scale/twist settle
            if (clipTarget) {
              const innerScale = 0.976 + 0.024 * settleCurved;
              const twistDeg = (1 - settleCurved) * (reversing ? -0.55 : 0.55);
              clipTarget.style.clipPath = `circle(${portalRadius.toFixed(1)}px at ${localX.toFixed(1)}px ${localY.toFixed(1)}px)`;
              clipTarget.style.transform = `scale(${innerScale.toFixed(4)}) rotate(${twistDeg.toFixed(3)}deg)`;
            }

            // 1. WebGL2 GPU volumetric portal rift shader
            if (glState && !glState.gl.isContextLost()) {
              const { gl, handle } = glState;
              gl.viewport(0, 0, pxW, pxH);
              gl.clearColor(0, 0, 0, 0);
              gl.clear(gl.COLOR_BUFFER_BIT);
              gl.useProgram(handle.program);
              if (glState.uSize) gl.uniform2f(glState.uSize, pxW, pxH);
              if (glState.uOrigin) gl.uniform2f(glState.uOrigin, ox * dpr, oy * dpr);
              if (glState.uRadius) gl.uniform1f(glState.uRadius, portalRadius * dpr);
              if (glState.uProgress) gl.uniform1f(glState.uProgress, rawP);
              if (glState.uReversing) gl.uniform1f(glState.uReversing, reversing ? 1.0 : 0.0);
              if (glState.uIsDark) gl.uniform1f(glState.uIsDark, isDarkRef.current ? 1.0 : 0.0);
              handle.draw();
            }

            // 2. 32 curved golden-angle comet-trail sparks whipping along the rift rim
            if (fxCtx) {
              fxCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
              fxCtx.clearRect(0, 0, cssW, cssH);
              paintShockwaveSparks(
                fxCtx,
                ox,
                oy,
                portalRadius,
                rawP,
                reversing,
                isDarkRef.current,
                glState === null,
              );
            }

            rafIdRef.current = window.requestAnimationFrame(step);
          };

          // Paint initial frame immediately so click feels 0ms-latency responsive
          step(startMs + 8);
        },
      }),
      [],
    );

    useEffect(() => {
      return () => {
        stopActiveAnimation();
        if (glStateRef.current) {
          glStateRef.current.handle.dispose();
          glStateRef.current = null;
        }
        glInitAttemptedRef.current = false;
      };
    }, []);

    return (
      <>
        <canvas
          ref={glCanvasRef}
          width={1}
          height={1}
          aria-hidden="true"
          data-testid="spacefold-portal-gl"
          style={{ display: 'none' }}
          className="pointer-events-none fixed inset-0 z-40 h-full w-full"
        />
        <canvas
          ref={fxCanvasRef}
          width={1}
          height={1}
          aria-hidden="true"
          data-testid="spacefold-portal-sparks"
          style={{ display: 'none' }}
          className="pointer-events-none fixed inset-0 z-40 h-full w-full"
        />
      </>
    );
  },
);
