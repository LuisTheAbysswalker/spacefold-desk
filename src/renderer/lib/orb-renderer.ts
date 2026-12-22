import { assertNever } from './exhaustive';
import { createFullscreenProgram, type FullscreenProgramHandle } from './webgl';

export type OrbTone = 'neutral' | 'emerald' | 'amber' | 'crimson';

/**
 * Faithful WebGL2 (#version 300 es) port of mobile `shaders/spacefold_orb.frag`:
 * - Miniature 3D Gargantua silver-white (Dark) / sumi-e obsidian ink (Light) wormhole
 * - Retina-aware `uDpr` logical-size `compact` boost matching mobile Flutter logical dp
 * - Premultiplied alpha output with borderless circular clip
 * - Seamless 2*PI integer-harmonic phase wrapping
 */
export const SPACEFOLD_ORB_FRAG_SHADER = `#version 300 es
precision highp float;

uniform vec2 uSize;
uniform float uPhase;
uniform float uIsDark;
uniform float uIntensity;
uniform float uArmed;
uniform vec4 uTint;
uniform float uDpr;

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
  float amp = 0.54;
  mat2 m = mat2(0.80, -0.60, 0.60, 0.80);
  for (int i = 0; i < 3; i++) {
    v += amp * noise(p);
    p = m * p * 2.04 + vec2(13.7, 27.3);
    amp *= 0.48;
  }
  return v;
}

float ridged2(vec2 p) {
  float v = 0.0;
  float amp = 0.62;
  mat2 m = mat2(0.80, -0.60, 0.60, 0.80);
  for (int i = 0; i < 2; i++) {
    float n = 1.0 - abs(noise(p) * 2.0 - 1.0);
    v += amp * (n * n);
    p = m * p * 2.12 + vec2(9.3, 19.7);
    amp *= 0.45;
  }
  return v;
}

vec4 over(vec4 dst, vec3 srcRgb, float srcA) {
  float a = clamp(srcA, 0.0, 1.0);
  return vec4(srcRgb * a + dst.rgb * (1.0 - a), a + dst.a * (1.0 - a));
}

void main() {
  vec2 res = max(uSize, vec2(1.0));
  vec2 fragCoord = vec2(gl_FragCoord.x, res.y - gl_FragCoord.y);
  float minDim = max(min(res.x, res.y), 1.0);
  float logicalMinDim = minDim / max(uDpr, 1.0);
  float intensity = clamp(uIntensity, 0.0, 1.0);
  if (intensity <= 0.004) {
    fragColor = vec4(0.0);
    return;
  }

  vec2 p = (fragCoord - res * 0.5) / minDim;
  float r = length(p);

  float outerClip = smoothstep(0.495, 0.36, r);
  if (outerClip <= 0.002) {
    fragColor = vec4(0.0);
    return;
  }

  float phase = uPhase;
  float isDark = uIsDark;
  float armed = clamp(uArmed, 0.0, 1.0);
  float hasTint = step(0.5, uTint.a);
  float compact = clamp((26.0 - logicalMinDim) / 14.0, 0.0, 1.0);
  float energy = (1.0 + 0.24 * armed) * (1.0 + 0.16 * compact);

  float coreR = mix(0.168, 0.194, compact) + 0.004 * sin(phase);

  float outerTwist = 2.05 / (r + 0.18) - phase;
  vec2 swP = rot2(outerTwist) * p;
  vec2 qWarp = vec2(
    fbm3(swP * 4.4),
    fbm3(swP * 4.4 + vec2(4.7, -3.9))
  );
  float neb = fbm3(swP * 5.2 + qWarp * 1.15);

  float innerTwist = 3.15 / (r + 0.14) - phase * 2.0;
  vec2 swInner = rot2(innerTwist) * p;
  float filaments = ridged2(swInner * 6.2 + qWarp * 0.95);
  float clampedFil = clamp(filaments, 0.0, 1.0);
  float sharpFilaments = clampedFil > 0.0001 ? pow(clampedFil, 2.35) : 0.0;

  float nebEnv = smoothstep(0.485, 0.17, r) * smoothstep(coreR * 0.78, coreR * 1.38, r);
  float innerEnv = smoothstep(0.44, 0.16, r) * smoothstep(coreR * 0.80, coreR * 1.24, r);

  vec2 tp = rot2(-0.30) * p;
  vec2 diskCoord = vec2(tp.x, tp.y * 2.45);
  float dr = length(diskCoord);
  float diskTwist = 3.4 / (dr + 0.11) - phase * 2.0;
  vec2 diskSwirl = rot2(diskTwist) * diskCoord;
  float diskTurb = fbm3(diskSwirl * 8.2);
  float diskStreaks = ridged2(diskSwirl * 11.8);

  float diskBand = smoothstep(coreR * 0.90, coreR * 1.42, dr) *
                   smoothstep(0.475, coreR * 1.68, dr);
  float rings = 0.68 + 0.32 * sin(dr * 62.0 - phase * 3.0 + diskTurb * 4.0);
  float diskDensity = diskBand * (0.48 + 0.52 * diskTurb) * (0.58 + 0.62 * diskStreaks) * rings;

  float doppler = clamp(0.74 - tp.x * 1.45, 0.36, 1.42);

  float haloDiff = (r - coreR * 1.16) * 18.5;
  float haloShell = exp(-(haloDiff * haloDiff));
  float polarRatio = max(abs(tp.y) / max(r, 0.001), 0.0001);
  float polarBias = 0.54 + 0.46 * pow(polarRatio, 1.35);
  float lensedNoise = 0.66 + 0.34 * fbm3(rot2(phase) * p * 9.5);
  float einsteinHalo = haloShell * polarBias * lensedNoise;

  float coreGlow = exp(-max(r - coreR, 0.0) * 7.2) * outerClip;

  float backMask = smoothstep(-0.015, 0.04, -tp.y);
  float frontMask = smoothstep(-0.012, 0.045, tp.y);

  float shadowMask = smoothstep(coreR * 1.05, coreR * 0.87, r);
  vec2 sphereN = p / max(coreR, 0.001);
  float sRad2 = dot(sphereN, sphereN);
  float sRad = sqrt(min(sRad2, 1.0));
  float zSphere = sqrt(max(0.0, 1.0 - min(sRad2, 1.0)));
  vec2 throatUv = rot2(-phase) * (sphereN / (0.54 + zSphere * 1.12));
  float throatNeb = fbm3(throatUv * 3.2);
  float throatAura = smoothstep(0.42, 0.86, throatNeb) * smoothstep(0.24, 0.94, sRad);

  float corePinpoint = exp(-sRad * 6.8) * (0.42 + 0.25 * armed);

  float az = atan(p.y, p.x + 1e-5);
  float ringSharp = mix(44.0, 28.0, compact);
  float photonRing = exp(-abs(r - coreR) * ringSharp) *
                     (0.74 + 0.26 * sin(az * 3.0 - phase * 2.0 + diskTurb * 3.5));

  float bridgeWidth = mix(0.068, 0.088, compact);
  float frontBand = smoothstep(coreR * 0.68, coreR * 1.02, dr) *
                    smoothstep(0.465, coreR * 1.48, dr) *
                    smoothstep(bridgeWidth, 0.0, abs(tp.y - 0.022 * (1.0 - smoothstep(0.0, 0.34, abs(tp.x)))));
  float frontDisk = max(diskDensity * frontMask, frontBand * (0.58 + 0.42 * diskStreaks) * 0.82);

  vec4 acc = vec4(0.0);

  if (isDark > 0.5) {
    vec3 deepSlate  = vec3(0.16, 0.18, 0.24);
    vec3 platinum   = vec3(0.56, 0.59, 0.68);
    vec3 silverGlow = vec3(0.82, 0.84, 0.91);
    vec3 moonlight  = vec3(0.98, 0.99, 1.00);
    vec3 iceGlint   = vec3(0.74, 0.88, 0.96);

    if (hasTint > 0.5) {
      vec3 tCol = uTint.rgb;
      deepSlate  = tCol * 0.32;
      platinum   = tCol * 0.78;
      silverGlow = mix(tCol, vec3(1.0), 0.38);
      moonlight  = mix(tCol, vec3(1.0), 0.75);
      iceGlint   = mix(tCol, vec3(1.0), 0.52);
    }

    float darkBackdrop = smoothstep(0.45, coreR * 0.95, r) * 0.62 * outerClip;
    acc = over(acc, vec3(0.024, 0.025, 0.034), darkBackdrop);

    vec3 nebCol = mix(deepSlate, platinum, smoothstep(0.24, 0.74, neb));
    nebCol = mix(nebCol, silverGlow, smoothstep(0.56, 0.92, qWarp.x) * 0.48);
    float nebAlpha = clamp(neb * nebEnv * 0.82 * outerClip * energy, 0.0, 0.88);
    acc = over(acc, nebCol, nebAlpha);

    vec3 filCol = mix(platinum, moonlight, smoothstep(0.32, 0.84, qWarp.y));
    filCol = mix(filCol, iceGlint, smoothstep(0.72, 0.94, qWarp.x) * 0.28);
    float filAlpha = clamp(sharpFilaments * innerEnv * 0.86 * outerClip * energy, 0.0, 0.92);
    acc = over(acc, filCol, filAlpha);

    vec3 diskCol = mix(deepSlate * 1.4, silverGlow, smoothstep(0.14, 0.62, diskDensity * doppler));
    diskCol = mix(diskCol, moonlight, smoothstep(0.58, 1.12, diskDensity * doppler));

    acc = over(acc, platinum, clamp(coreGlow * 0.34 * energy, 0.0, 0.48));
    acc = over(acc, mix(silverGlow, moonlight, 0.62), clamp(einsteinHalo * 0.76 * doppler * energy, 0.0, 0.92));
    acc = over(acc, diskCol, clamp(diskDensity * doppler * 0.95 * backMask * outerClip * energy, 0.0, 0.96));

    vec3 abyssPit = mix(vec3(0.008, 0.009, 0.014), vec3(0.042, 0.045, 0.062), smoothstep(0.0, 0.95, sRad));
    abyssPit += mix(vec3(0.46, 0.56, 0.70), silverGlow, throatNeb) * throatAura * 0.36;
    abyssPit += moonlight * corePinpoint * 0.55;
    acc = over(acc, clamp(abyssPit, 0.0, 1.0), shadowMask);

    vec3 ringCol = mix(silverGlow, moonlight, 0.78);
    acc = over(acc, ringCol, clamp(photonRing * 0.96 * doppler * energy, 0.0, 1.0));

    vec3 frontCol = mix(diskCol, moonlight, smoothstep(0.48, 1.05, frontDisk * doppler));
    acc = over(acc, frontCol, clamp(frontDisk * doppler * 0.96 * outerClip * energy, 0.0, 0.98));
  } else {
    vec3 diskBlack = vec3(0.045, 0.045, 0.065);
    vec3 diskSlate = vec3(0.22, 0.23, 0.30);
    vec3 mistInk   = vec3(0.44, 0.46, 0.55);
    vec3 diskPearl = vec3(1.00, 1.00, 1.00);

    if (hasTint > 0.5) {
      vec3 tCol = uTint.rgb;
      diskBlack = tCol * 0.55;
      diskSlate = tCol * 0.82;
      mistInk   = mix(tCol, vec3(0.88), 0.30);
    }

    vec3 nebInk = mix(mistInk, diskSlate, smoothstep(0.24, 0.76, neb));
    float nebAlpha = clamp(neb * nebEnv * 0.56 * outerClip * energy, 0.0, 0.68);
    acc = over(acc, nebInk, nebAlpha);

    vec3 filInk = mix(diskBlack, diskSlate, smoothstep(0.38, 0.86, qWarp.y) * 0.45);
    float filAlpha = clamp(sharpFilaments * innerEnv * 0.66 * outerClip * energy, 0.0, 0.78);
    acc = over(acc, filInk, filAlpha);

    acc = over(acc, diskSlate, clamp(coreGlow * 0.24 * energy, 0.0, 0.34));
    acc = over(acc, diskBlack, clamp(einsteinHalo * 0.66 * doppler * energy, 0.0, 0.80));

    vec3 lightDiskCol = mix(diskSlate, diskBlack, smoothstep(0.16, 0.66, diskDensity * doppler));
    lightDiskCol = mix(lightDiskCol, diskPearl, smoothstep(0.78, 1.26, diskDensity * doppler) * 0.55);
    acc = over(acc, lightDiskCol, clamp(diskDensity * doppler * 0.84 * backMask * outerClip * energy, 0.0, 0.90));

    vec3 obsidianPit = mix(vec3(0.015, 0.015, 0.022), vec3(0.070, 0.072, 0.098), smoothstep(0.0, 0.94, sRad));
    obsidianPit += mix(vec3(0.26, 0.28, 0.36), vec3(0.56, 0.58, 0.68), throatNeb) * throatAura * 0.34;
    obsidianPit += diskPearl * corePinpoint * 0.48;
    acc = over(acc, clamp(obsidianPit, 0.0, 1.0), shadowMask);

    acc = over(acc, diskPearl, clamp(photonRing * 0.96 * doppler * energy, 0.0, 0.98));

    vec3 frontDark = mix(diskSlate, diskBlack, smoothstep(0.16, 0.72, frontDisk * doppler));
    vec3 frontBright = mix(diskSlate, diskPearl, smoothstep(0.20, 0.82, frontDisk * doppler));
    vec3 frontCol = mix(
      frontDark,
      frontBright,
      clamp(shadowMask * 0.94 + smoothstep(0.92, 1.30, frontDisk * doppler) * 0.34, 0.0, 1.0)
    );
    acc = over(acc, frontCol, clamp(frontDisk * doppler * 0.90 * outerClip * energy, 0.0, 0.95));
  }

  acc *= intensity;
  float finalAlpha = clamp(acc.a, 0.0, 1.0);
  vec3 finalRgb = clamp(acc.rgb, 0.0, finalAlpha);

  fragColor = vec4(finalRgb, finalAlpha);
}
`;

export interface OrbRenderConfig {
  readonly size: number;
  readonly ambient: boolean;
  readonly armed: boolean;
  readonly effectiveDark: boolean;
  readonly tone: OrbTone | undefined;
  readonly reducedMotion: boolean;
}

export interface OrbSubscription {
  readonly update: (nextConfig: OrbRenderConfig) => void;
  readonly unsubscribe: () => void;
}

interface OrbSubscriberEntry {
  readonly canvas: HTMLCanvasElement;
  readonly ctx2d: CanvasRenderingContext2D;
  readonly onFallback: () => void;
  config: OrbRenderConfig;
  phase: number;
  lastRenderMs: number;
  isVisible: boolean;
  needsRender: boolean;
}

interface SharedWebGlState {
  readonly canvas: HTMLCanvasElement;
  readonly gl: WebGL2RenderingContext;
  readonly handle: FullscreenProgramHandle;
  readonly uSizeLoc: WebGLUniformLocation | null;
  readonly uPhaseLoc: WebGLUniformLocation | null;
  readonly uIsDarkLoc: WebGLUniformLocation | null;
  readonly uIntensityLoc: WebGLUniformLocation | null;
  readonly uArmedLoc: WebGLUniformLocation | null;
  readonly uTintLoc: WebGLUniformLocation | null;
  readonly uDprLoc: WebGLUniformLocation | null;
  readonly handleContextLost: (event: Event) => void;
  width: number;
  height: number;
}

const MAX_OFFSCREEN_DIM = 512;
const INITIAL_OFFSCREEN_DIM = 128;
const AMBIENT_FRAME_INTERVAL_MS = 1000 / 30;
const BLUR_FREEZE_DELAY_MS = 2000;
const LOADING_PERIOD_SEC = 2.2;
const AMBIENT_PERIOD_SEC = 9.0;

function resolveTintUniform(
  tone: OrbTone | undefined,
  isDark: boolean,
): readonly [number, number, number, number] {
  if (!tone || tone === 'neutral') {
    return [0.0, 0.0, 0.0, 0.0];
  }
  switch (tone) {
    case 'emerald':
      return isDark ? [0.204, 0.827, 0.6, 1.0] : [0.02, 0.588, 0.412, 1.0];
    case 'amber':
      return isDark ? [0.961, 0.62, 0.043, 1.0] : [0.851, 0.467, 0.024, 1.0];
    case 'crimson':
      return isDark ? [0.957, 0.247, 0.369, 1.0] : [0.863, 0.149, 0.149, 1.0];
    default:
      return assertNever(tone, 'Unhandled OrbTone');
  }
}

function isCanvasLayoutVisible(canvas: HTMLCanvasElement): boolean {
  if (!canvas.isConnected) {
    return false;
  }
  if (typeof canvas.getClientRects === 'function') {
    return canvas.getClientRects().length > 0;
  }
  return true;
}

class SharedOrbRenderer {
  private readonly subscribers = new Set<OrbSubscriberEntry>();
  private readonly canvasToEntry = new Map<Element, OrbSubscriberEntry>();
  private gpu: SharedWebGlState | null = null;
  private intersectionObserver: IntersectionObserver | null = null;
  private rafId: number | null = null;
  private frameTimer: number | null = null;
  private blurTimer: number | null = null;
  private blurFrozen = false;
  private lastTickMs = 0;
  private listeningVisibility = false;

  private readonly onIntersection = (entries: readonly IntersectionObserverEntry[]): void => {
    let visibilityChanged = false;
    for (const ioEntry of entries) {
      const sub = this.canvasToEntry.get(ioEntry.target);
      if (!sub || !this.subscribers.has(sub)) {
        continue;
      }
      const nextVisible = ioEntry.isIntersecting && sub.canvas.isConnected;
      if (sub.isVisible !== nextVisible) {
        sub.isVisible = nextVisible;
        visibilityChanged = true;
        if (nextVisible) {
          sub.lastRenderMs = 0;
          if (this.gpu && !document.hidden && !this.blurFrozen) {
            this.renderSingle(this.gpu, sub);
            sub.needsRender = false;
          } else {
            sub.needsRender = true;
          }
        }
      }
    }
    if (visibilityChanged) {
      this.syncLoop();
    }
  };

  private readonly onVisibilityChange = (): void => {
    if (document.hidden) {
      this.clearBlurTimer();
      this.stopLoop();
    } else {
      if (typeof document.hasFocus === 'function' && document.hasFocus()) {
        this.clearBlurTimer();
        this.blurFrozen = false;
      }
      this.flushPendingRenders();
      this.syncLoop();
    }
  };

  private readonly onWindowBlur = (): void => {
    if (this.blurFrozen || this.blurTimer !== null) {
      return;
    }
    this.blurTimer = window.setTimeout(() => {
      this.blurTimer = null;
      this.blurFrozen = true;
      this.stopLoop();
    }, BLUR_FREEZE_DELAY_MS);
  };

  private readonly onWindowFocus = (): void => {
    this.clearBlurTimer();
    this.blurFrozen = false;
    if (!document.hidden) {
      this.flushPendingRenders();
      this.syncLoop();
    }
  };

  subscribe(
    targetCanvas: HTMLCanvasElement,
    initialConfig: OrbRenderConfig,
    onFallback: () => void,
  ): OrbSubscription | null {
    const gpu = this.ensureGpu();
    if (!gpu) {
      return null;
    }

    let ctx2d: CanvasRenderingContext2D | null = null;
    try {
      ctx2d = targetCanvas.getContext('2d', { alpha: true });
    } catch {
      ctx2d = null;
    }
    if (!ctx2d) {
      if (this.subscribers.size === 0) {
        this.disposeGpu();
      }
      return null;
    }

    const observer = this.ensureIntersectionObserver();
    const initialVisible = observer
      ? isCanvasLayoutVisible(targetCanvas)
      : targetCanvas.isConnected;
    const canRenderNow = initialVisible && !document.hidden && !this.blurFrozen;

    const entry: OrbSubscriberEntry = {
      canvas: targetCanvas,
      ctx2d,
      onFallback,
      config: initialConfig,
      phase: Math.PI * 0.5,
      lastRenderMs: 0,
      isVisible: initialVisible,
      needsRender: !canRenderNow,
    };

    this.subscribers.add(entry);
    this.canvasToEntry.set(targetCanvas, entry);
    observer?.observe(targetCanvas);
    this.ensureVisibilityListener();
    if (canRenderNow) {
      this.renderSingle(gpu, entry);
    }
    this.syncLoop();

    return {
      update: (nextConfig: OrbRenderConfig) => {
        if (!this.subscribers.has(entry)) {
          return;
        }
        const prev = entry.config;
        if (
          prev.size === nextConfig.size &&
          prev.ambient === nextConfig.ambient &&
          prev.armed === nextConfig.armed &&
          prev.effectiveDark === nextConfig.effectiveDark &&
          prev.tone === nextConfig.tone &&
          prev.reducedMotion === nextConfig.reducedMotion
        ) {
          return;
        }
        entry.config = nextConfig;
        if (this.gpu && this.isEntryVisible(entry) && !document.hidden && !this.blurFrozen) {
          this.renderSingle(this.gpu, entry);
          entry.needsRender = false;
        } else {
          entry.needsRender = true;
        }
        this.syncLoop();
      },
      unsubscribe: () => {
        if (!this.subscribers.delete(entry)) {
          return;
        }
        this.canvasToEntry.delete(entry.canvas);
        this.intersectionObserver?.unobserve(entry.canvas);
        if (this.subscribers.size === 0) {
          this.disposeAll();
        } else {
          this.syncLoop();
        }
      },
    };
  }

  resetForTest(): void {
    this.subscribers.clear();
    this.canvasToEntry.clear();
    this.disposeAll();
  }

  private ensureGpu(): SharedWebGlState | null {
    if (this.gpu && !this.gpu.gl.isContextLost()) {
      return this.gpu;
    }
    if (this.gpu) {
      this.disposeGpu();
    }

    const canvas = document.createElement('canvas');
    canvas.width = INITIAL_OFFSCREEN_DIM;
    canvas.height = INITIAL_OFFSCREEN_DIM;

    let gl: WebGL2RenderingContext | null = null;
    try {
      gl = canvas.getContext('webgl2', {
        alpha: true,
        premultipliedAlpha: true,
        antialias: false,
        depth: false,
        stencil: false,
        powerPreference: 'low-power',
      });
    } catch {
      gl = null;
    }
    if (!gl) {
      return null;
    }

    const handle = createFullscreenProgram(gl, SPACEFOLD_ORB_FRAG_SHADER);
    if (!handle) {
      if (!gl.isContextLost()) {
        gl.getExtension('WEBGL_lose_context')?.loseContext();
      }
      return null;
    }

    const handleContextLost = (event: Event): void => {
      event.preventDefault();
      this.stopLoop();
      const fallbacks = Array.from(this.subscribers, (item) => item.onFallback);
      this.subscribers.clear();
      this.canvasToEntry.clear();
      this.disposeAll();
      for (const fallback of fallbacks) {
        fallback();
      }
    };

    canvas.addEventListener('webglcontextlost', handleContextLost);

    this.gpu = {
      canvas,
      gl,
      handle,
      uSizeLoc: gl.getUniformLocation(handle.program, 'uSize'),
      uPhaseLoc: gl.getUniformLocation(handle.program, 'uPhase'),
      uIsDarkLoc: gl.getUniformLocation(handle.program, 'uIsDark'),
      uIntensityLoc: gl.getUniformLocation(handle.program, 'uIntensity'),
      uArmedLoc: gl.getUniformLocation(handle.program, 'uArmed'),
      uTintLoc: gl.getUniformLocation(handle.program, 'uTint'),
      uDprLoc: gl.getUniformLocation(handle.program, 'uDpr'),
      handleContextLost,
      width: INITIAL_OFFSCREEN_DIM,
      height: INITIAL_OFFSCREEN_DIM,
    };

    return this.gpu;
  }

  private ensureOffscreenCapacity(gpu: SharedWebGlState, neededDim: number): void {
    const clamped = Math.min(MAX_OFFSCREEN_DIM, Math.max(1, neededDim));
    if (clamped <= gpu.width && clamped <= gpu.height) {
      return;
    }
    const nextDim = Math.min(MAX_OFFSCREEN_DIM, Math.ceil(clamped / 64) * 64);
    gpu.canvas.width = nextDim;
    gpu.canvas.height = nextDim;
    gpu.width = nextDim;
    gpu.height = nextDim;
  }

  private renderSingle(gpu: SharedWebGlState, entry: OrbSubscriberEntry): void {
    const { gl, handle } = gpu;
    if (gl.isContextLost()) {
      return;
    }

    const dpr = Math.min(Math.max(window.devicePixelRatio || 1, 1), 2);
    const targetDim = Math.min(
      MAX_OFFSCREEN_DIM,
      Math.max(1, Math.round(entry.config.size * dpr)),
    );

    if (entry.canvas.width !== targetDim || entry.canvas.height !== targetDim) {
      entry.canvas.width = targetDim;
      entry.canvas.height = targetDim;
    }

    this.ensureOffscreenCapacity(gpu, targetDim);

    const tint = resolveTintUniform(entry.config.tone, entry.config.effectiveDark);

    // Render into WebGL's bottom-left (0, 0, targetDim, targetDim) viewport so
    // gl_FragCoord stays zero-offset without reallocating the offscreen buffer.
    if (typeof gl.scissor === 'function' && typeof gl.enable === 'function') {
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(0, 0, targetDim, targetDim);
    }
    gl.viewport(0, 0, targetDim, targetDim);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.useProgram(handle.program);

    if (gpu.uSizeLoc) {
      gl.uniform2f(gpu.uSizeLoc, targetDim, targetDim);
    }
    if (gpu.uPhaseLoc) {
      gl.uniform1f(gpu.uPhaseLoc, entry.phase);
    }
    if (gpu.uIsDarkLoc) {
      gl.uniform1f(gpu.uIsDarkLoc, entry.config.effectiveDark ? 1.0 : 0.0);
    }
    if (gpu.uIntensityLoc) {
      gl.uniform1f(gpu.uIntensityLoc, 1.0);
    }
    if (gpu.uArmedLoc) {
      gl.uniform1f(gpu.uArmedLoc, entry.config.armed ? 1.0 : 0.0);
    }
    if (gpu.uTintLoc) {
      gl.uniform4f(gpu.uTintLoc, tint[0], tint[1], tint[2], tint[3]);
    }
    if (gpu.uDprLoc) {
      gl.uniform1f(gpu.uDprLoc, dpr);
    }

    handle.draw();

    // WebGL's bottom-left viewport maps to top-down row (gpu.height - targetDim) in Canvas2D.
    const srcY = Math.max(0, gpu.height - targetDim);
    entry.ctx2d.clearRect(0, 0, targetDim, targetDim);
    entry.ctx2d.drawImage(gpu.canvas, 0, srcY, targetDim, targetDim, 0, 0, targetDim, targetDim);
  }

  private isEntryVisible(entry: OrbSubscriberEntry): boolean {
    return entry.isVisible && entry.canvas.isConnected;
  }

  private flushPendingRenders(): void {
    const gpu = this.gpu;
    if (!gpu || document.hidden || this.blurFrozen) {
      return;
    }
    for (const entry of this.subscribers) {
      if (entry.needsRender && this.isEntryVisible(entry)) {
        this.renderSingle(gpu, entry);
        entry.needsRender = false;
      }
    }
  }

  private hasAnimatingSubscriber(): boolean {
    for (const entry of this.subscribers) {
      if (!entry.config.reducedMotion && this.isEntryVisible(entry)) {
        return true;
      }
    }
    return false;
  }

  private hasActiveLoadingSubscriber(): boolean {
    for (const entry of this.subscribers) {
      if (!entry.config.reducedMotion && !entry.config.ambient && this.isEntryVisible(entry)) {
        return true;
      }
    }
    return false;
  }

  private syncLoop(): void {
    if (document.hidden || this.blurFrozen || !this.gpu || !this.hasAnimatingSubscriber()) {
      this.stopLoop();
      return;
    }
    if (this.hasActiveLoadingSubscriber() && this.frameTimer !== null) {
      window.clearTimeout(this.frameTimer);
      this.frameTimer = null;
    }
    if (this.rafId === null && this.frameTimer === null) {
      this.lastTickMs = 0;
    for (const entry of this.subscribers) {
      entry.lastRenderMs = 0;
    }
      this.rafId = window.requestAnimationFrame(this.tick);
    }
  }

  private readonly tick = (nowMs: number): void => {
    this.rafId = null;
    const gpu = this.gpu;
    if (!gpu || document.hidden || this.blurFrozen || !this.hasAnimatingSubscriber()) {
      return;
    }

    const hasLoading = this.hasActiveLoadingSubscriber();
    const dt =
      this.lastTickMs > 0 ? Math.min(0.1, Math.max(0, (nowMs - this.lastTickMs) / 1000)) : 0;
    this.lastTickMs = nowMs;

    for (const entry of this.subscribers) {
      if (entry.config.reducedMotion || !this.isEntryVisible(entry)) {
        continue;
      }
      if (
        entry.config.ambient &&
        entry.lastRenderMs > 0 &&
        nowMs - entry.lastRenderMs < AMBIENT_FRAME_INTERVAL_MS - 1
      ) {
        continue;
      }
      const entryDt =
        entry.lastRenderMs > 0
          ? Math.min(0.1, Math.max(0, (nowMs - entry.lastRenderMs) / 1000))
          : dt;
      if (entryDt > 0) {
        const periodSec = entry.config.ambient ? AMBIENT_PERIOD_SEC : LOADING_PERIOD_SEC;
        entry.phase = (entry.phase + (entryDt / periodSec) * Math.PI * 2) % (Math.PI * 2);
      }
      entry.lastRenderMs = nowMs;
      entry.needsRender = false;
      this.renderSingle(gpu, entry);
    }

    if (hasLoading) {
      this.rafId = window.requestAnimationFrame(this.tick);
      return;
    }

    // Timer-paced ~30fps wakeups for ambient orbs so 120Hz screens never burn idle rAF frames
    this.frameTimer = window.setTimeout(() => {
      this.frameTimer = null;
      if (
        this.gpu &&
        !document.hidden &&
        !this.blurFrozen &&
        this.hasAnimatingSubscriber() &&
        this.rafId === null
      ) {
        this.rafId = window.requestAnimationFrame(this.tick);
      }
    }, AMBIENT_FRAME_INTERVAL_MS);
  };

  private clearBlurTimer(): void {
    if (this.blurTimer !== null) {
      window.clearTimeout(this.blurTimer);
      this.blurTimer = null;
    }
  }

  private stopLoop(): void {
    if (this.rafId !== null) {
      window.cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
    if (this.frameTimer !== null) {
      window.clearTimeout(this.frameTimer);
      this.frameTimer = null;
    }
    this.lastTickMs = 0;
    for (const entry of this.subscribers) {
      entry.lastRenderMs = 0;
    }
  }

  private ensureVisibilityListener(): void {
    if (this.listeningVisibility) {
      return;
    }
    document.addEventListener('visibilitychange', this.onVisibilityChange);
    window.addEventListener('blur', this.onWindowBlur);
    window.addEventListener('focus', this.onWindowFocus);
    this.listeningVisibility = true;
  }

  private removeVisibilityListener(): void {
    if (!this.listeningVisibility) {
      return;
    }
    document.removeEventListener('visibilitychange', this.onVisibilityChange);
    window.removeEventListener('blur', this.onWindowBlur);
    window.removeEventListener('focus', this.onWindowFocus);
    this.listeningVisibility = false;
  }

  private ensureIntersectionObserver(): IntersectionObserver | null {
    if (this.intersectionObserver) {
      return this.intersectionObserver;
    }
    if (typeof IntersectionObserver !== 'function') {
      return null;
    }
    try {
      this.intersectionObserver = new IntersectionObserver(this.onIntersection);
      return this.intersectionObserver;
    } catch {
      return null;
    }
  }

  private disposeIntersectionObserver(): void {
    if (this.intersectionObserver) {
      this.intersectionObserver.disconnect();
      this.intersectionObserver = null;
    }
    this.canvasToEntry.clear();
  }

  private disposeGpu(): void {
    if (!this.gpu) {
      return;
    }
    const { canvas, handle, handleContextLost } = this.gpu;
    this.gpu = null;
    canvas.removeEventListener('webglcontextlost', handleContextLost);
    handle.dispose();
  }

  private disposeAll(): void {
    this.clearBlurTimer();
    this.blurFrozen = false;
    this.stopLoop();
    this.removeVisibilityListener();
    this.disposeIntersectionObserver();
    this.disposeGpu();
  }
}

const sharedRenderer = new SharedOrbRenderer();

export function subscribeOrbRender(
  targetCanvas: HTMLCanvasElement,
  initialConfig: OrbRenderConfig,
  onFallback: () => void,
): OrbSubscription | null {
  return sharedRenderer.subscribe(targetCanvas, initialConfig, onFallback);
}

export function resetSharedOrbRendererForTest(): void {
  sharedRenderer.resetForTest();
}
