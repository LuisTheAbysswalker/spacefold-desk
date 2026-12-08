/**
 * 1:1 port of Spacefold mobile's foreground cosmic particle system
 * (`remotedesk/flutter/lib/all_in_one/abyss_visual_fx.dart` — `_AbyssParticleField`):
 * - 56 far drifting twinkling starlight sparks
 * - 44 curved, tapered, inward-accelerating spiral comet meteors plunging into the wormhole horizon
 * - 14 soft depth-of-field bokeh orbs
 * - 6 breathing 4-point celestial diamond starbursts
 */

export const WORMHOLE_DESKTOP_SCALE = 1.38;

interface DriftSparkSpec {
  readonly fx: number;
  readonly fy: number;
  readonly vx: number;
  readonly vy: number;
  readonly size: number;
  readonly twinkleFreq: number;
  readonly phase: number;
  readonly paletteSlot: number;
}

interface SpiralEmberSpec {
  readonly baseAngle: number;
  readonly phaseOffset: number;
  readonly speed: number;
  readonly maxRadiusFrac: number;
  readonly twistTurns: number;
  readonly baseSize: number;
  readonly paletteSlot: number;
  readonly eccentricity: number;
  readonly tilt: number;
}

interface BokehOrbSpec {
  readonly fx: number;
  readonly fy: number;
  readonly orbitRx: number;
  readonly orbitRy: number;
  readonly speed: number;
  readonly phase: number;
  readonly radius: number;
  readonly paletteSlot: number;
}

interface RgbTuple {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

function halton(index: number, base: number): number {
  let f = 1.0;
  let r = 0.0;
  let i = index;
  while (i > 0) {
    f /= base;
    r += f * (i % base);
    i = Math.floor(i / base);
  }
  return r;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function rgba(c: RgbTuple, alpha: number): string {
  const a = clamp(alpha, 0, 1);
  return `rgba(${c.r},${c.g},${c.b},${a.toFixed(3)})`;
}

function lerpRgb(a: RgbTuple, b: RgbTuple, t: number): RgbTuple {
  const k = clamp(t, 0, 1);
  return {
    r: Math.round(a.r + (b.r - a.r) * k),
    g: Math.round(a.g + (b.g - a.g) * k),
    b: Math.round(a.b + (b.b - a.b) * k),
  };
}

const DARK_PALETTE: readonly RgbTuple[] = [
  { r: 255, g: 255, b: 255 }, // pure starlight
  { r: 230, g: 232, b: 240 }, // moonlit silver
  { r: 196, g: 200, b: 214 }, // cool platinum
  { r: 220, g: 232, b: 244 }, // ice-white glint
  { r: 158, g: 163, b: 180 }, // titanium mist
  { r: 186, g: 204, b: 224 }, // faint stellar blue-silver
];

const LIGHT_PALETTE: readonly RgbTuple[] = [
  { r: 15, g: 15, b: 21 }, // obsidian ink
  { r: 38, g: 38, b: 50 }, // deep graphite
  { r: 68, g: 69, b: 84 }, // cool charcoal-slate
  { r: 52, g: 54, b: 68 }, // titanium charcoal
  { r: 25, g: 25, b: 34 }, // midnight ink
  { r: 102, g: 104, b: 120 }, // smoked silver-slate
];

const WHITE_RGB: RgbTuple = { r: 255, g: 255, b: 255 };
const INK_CORE_RGB: RgbTuple = { r: 9, g: 7, b: 16 };

const GLOW_SPRITE_SIZE = 64;
const DARK_GLOW_PALETTE: readonly RgbTuple[] = [
  { r: 230, g: 232, b: 240 }, // moonlit silver
  { r: 196, g: 200, b: 214 }, // cool platinum
  { r: 220, g: 232, b: 244 }, // ice-white glint
];
const LIGHT_GLOW_PALETTE: readonly RgbTuple[] = [
  { r: 38, g: 38, b: 50 }, // deep graphite
  { r: 68, g: 69, b: 84 }, // cool charcoal-slate
  { r: 102, g: 104, b: 120 }, // smoked silver-slate
];

let cachedDarkGlowSprites: readonly HTMLCanvasElement[] | null | undefined;
let cachedLightGlowSprites: readonly HTMLCanvasElement[] | null | undefined;

function buildGlowSprite(color: RgbTuple): HTMLCanvasElement | null {
  if (typeof document === 'undefined') {
    return null;
  }
  const sprite = document.createElement('canvas');
  sprite.width = GLOW_SPRITE_SIZE;
  sprite.height = GLOW_SPRITE_SIZE;
  let sCtx: CanvasRenderingContext2D | null = null;
  try {
    sCtx = sprite.getContext('2d');
  } catch {
    return null;
  }
  if (!sCtx || typeof sCtx.createRadialGradient !== 'function') {
    return null;
  }
  const half = GLOW_SPRITE_SIZE * 0.5;
  const grad = sCtx.createRadialGradient(half, half, 0, half, half, half);
  grad.addColorStop(0, rgba(color, 1));
  grad.addColorStop(0.52, rgba(color, 0.42));
  grad.addColorStop(1, rgba(color, 0));
  sCtx.fillStyle = grad;
  sCtx.fillRect(0, 0, GLOW_SPRITE_SIZE, GLOW_SPRITE_SIZE);
  return sprite;
}

function getGlowSprites(isDark: boolean): readonly HTMLCanvasElement[] | null {
  if (isDark) {
    if (cachedDarkGlowSprites !== undefined) {
      return cachedDarkGlowSprites;
    }
    const sprites: HTMLCanvasElement[] = [];
    for (const color of DARK_GLOW_PALETTE) {
      const sprite = buildGlowSprite(color);
      if (sprite) {
        sprites.push(sprite);
      }
    }
    cachedDarkGlowSprites = sprites.length > 0 ? sprites : null;
    return cachedDarkGlowSprites;
  }
  if (cachedLightGlowSprites !== undefined) {
    return cachedLightGlowSprites;
  }
  const sprites: HTMLCanvasElement[] = [];
  for (const color of LIGHT_GLOW_PALETTE) {
    const sprite = buildGlowSprite(color);
    if (sprite) {
      sprites.push(sprite);
    }
  }
  cachedLightGlowSprites = sprites.length > 0 ? sprites : null;
  return cachedLightGlowSprites;
}

function emberColor(slot: number, isDark: boolean): RgbTuple {
  const palette = isDark ? DARK_PALETTE : LIGHT_PALETTE;
  const idx = ((slot % palette.length) + palette.length) % palette.length;
  return palette[idx] ?? palette[0]!;
}

const FAR_SPARKS: readonly DriftSparkSpec[] = Array.from({ length: 56 }, (_, i) => {
  const h1 = halton(i + 1, 2);
  const h2 = halton(i + 1, 3);
  const h3 = halton(i + 1, 5);
  return {
    fx: h1,
    fy: h2,
    vx: (h3 - 0.5) * 0.0085,
    vy: -0.004 - h3 * 0.0095,
    size: 0.65 + (i % 4) * 0.32,
    twinkleFreq: 0.75 + h3 * 2.1,
    phase: h1 * 17.3 + h2 * 9.7,
    paletteSlot: i % 5,
  };
});

const MID_EMBERS: readonly SpiralEmberSpec[] = Array.from({ length: 44 }, (_, i) => {
  const h1 = halton(i + 7, 2);
  const h2 = halton(i + 7, 3);
  const h3 = halton(i + 7, 5);
  return {
    baseAngle: h1 * Math.PI * 2,
    phaseOffset: h2,
    speed: 0.044 + h3 * 0.058,
    maxRadiusFrac: 0.42 + h3 * 0.62,
    twistTurns: 2.7 + (i % 5) * 0.42,
    baseSize: 1.0 + (i % 4) * 0.38,
    paletteSlot: i % 6,
    eccentricity: 0.72 + (i % 5) * 0.075,
    tilt: -0.26 + ((i % 7) - 3) * 0.09,
  };
});

const NEAR_BOKEH: readonly BokehOrbSpec[] = Array.from({ length: 14 }, (_, i) => {
  const h1 = halton(i + 3, 2);
  const h2 = halton(i + 3, 3);
  const h3 = halton(i + 3, 5);
  return {
    fx: 0.06 + h1 * 0.88,
    fy: 0.08 + h2 * 0.86,
    orbitRx: 14.0 + h3 * 26.0,
    orbitRy: 12.0 + h2 * 22.0,
    speed: 0.12 + h3 * 0.2,
    phase: h1 * 12.0 + h2 * 7.0,
    radius: 8.5 + h3 * 14.0,
    paletteSlot: i % 4,
  };
});

const DIAMOND_ANCHORS: readonly (readonly [number, number, number, number])[] = [
  [0.10, 0.18, 0.9, 0.4],
  [0.88, 0.20, 1.1, 2.1],
  [0.14, 0.56, 0.85, 3.8],
  [0.90, 0.54, 1.05, 5.2],
  [0.24, 0.86, 0.95, 1.5],
  [0.64, 0.86, 1.15, 4.4],
];

function spiralPoint(
  cx: number,
  cy: number,
  reachSpan: number,
  coreR: number,
  e: SpiralEmberSpec,
  phase: number,
): readonly [number, number] {
  const maxR = reachSpan * e.maxRadiusFrac;
  const r = coreR * 0.88 + maxR * Math.pow(1.0 - phase, 1.42);
  const theta = e.baseAngle + phase * e.twistTurns * Math.PI * 0.65;
  const lx = Math.cos(theta) * r;
  const ly = Math.sin(theta) * r * e.eccentricity;
  const ct = Math.cos(e.tilt);
  const st = Math.sin(e.tilt);
  return [cx + lx * ct - ly * st, cy + lx * st + ly * ct];
}

export function getWormholeCenterPx(
  cssW: number,
  cssH: number,
  t: number,
): { readonly cx: number; readonly cy: number; readonly coreR: number; readonly minSide: number } {
  const minSide = Math.min(cssW, cssH);
  const cx = cssW * (0.80 + 0.006 * Math.sin(t * 0.21));
  const cy = cssH * (0.79 + 0.007 * Math.cos(t * 0.17));
  const coreR = (minSide / WORMHOLE_DESKTOP_SCALE) * (0.132 + 0.004 * Math.sin(t * 0.65));
  return { cx, cy, coreR, minSide };
}

/**
 * Renders the multi-depth cosmic particle & inward-accelerating meteor layer onto a 2D canvas,
 * aligned pixel-for-pixel with the WebGL2 `abyss_void.frag` wormhole singularity.
 */
export function paintAbyssParticles(
  ctx: CanvasRenderingContext2D,
  cssW: number,
  cssH: number,
  t: number,
  isDark: boolean,
): void {
  ctx.clearRect(0, 0, cssW, cssH);
  if (cssW <= 1 || cssH <= 1) {
    return;
  }

  const { cx, cy, coreR, minSide } = getWormholeCenterPx(cssW, cssH, t);
  const prevComposite = ctx.globalCompositeOperation;
  ctx.globalCompositeOperation = isDark ? 'lighter' : 'source-over';

  // 1. Far drifting starlight sparks
  for (const s of FAR_SPARKS) {
    const nx = (((s.fx + t * s.vx) % 1) + 1) % 1;
    const ny = (((s.fy + t * s.vy) % 1) + 1) % 1;
    const x = nx * cssW;
    const y = ny * cssH;
    const dist = Math.hypot(x - cx, y - cy);
    if (dist < coreR * 0.96) continue;

    const horizonFade = clamp((dist - coreR * 0.96) / Math.max(coreR * 0.55, 1), 0, 1);
    const verticalMask = isDark ? 1.0 : clamp((y / cssH - 0.36) / 0.42, 0, 1);
    if (verticalMask <= 0.01) continue;

    const twinkle = 0.34 + 0.66 * (0.5 + 0.5 * Math.sin(t * s.twinkleFreq + s.phase));
    const col = emberColor(s.paletteSlot, isDark);
    const alpha = (isDark ? 0.54 : 0.30) * twinkle * horizonFade * verticalMask;

    ctx.fillStyle = rgba(col, alpha * (isDark ? 0.28 : 0.30));
    ctx.beginPath();
    ctx.arc(x, y, s.size * 2.5, 0, Math.PI * 2);
    ctx.fill();

    const coreCol = isDark ? col : lerpRgb(col, WHITE_RGB, 0.45);
    ctx.fillStyle = rgba(coreCol, alpha);
    ctx.beginPath();
    ctx.arc(x, y, s.size, 0, Math.PI * 2);
    ctx.fill();
  }

  // 2. Curved, tapered, inward-accelerating spiral comet meteors plunging into the wormhole
  const trailSteps = 5;
  const reachSpan = minSide * 0.92;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';

  for (const e of MID_EMBERS) {
    const phase = (((t * e.speed + e.phaseOffset) % 1) + 1) % 1;
    const fadeIn = clamp(phase / 0.16, 0, 1);
    const fadeOut = clamp((1.0 - phase) / 0.14, 0, 1);
    const intensity = fadeIn * fadeOut;
    if (intensity <= 0.02) continue;

    const col = emberColor(e.paletteSlot, isDark);
    const accelBoost = 0.78 + 0.62 * phase;
    const headR = e.baseSize * (0.74 + 0.36 * (1.0 - phase * 0.42));
    const baseAlpha = (isDark ? 0.88 : 0.52) * intensity;

    // Longer, more readable inward meteor streak as gravity pulls it toward the singularity
    const trailSpan = 0.056 + 0.052 * phase;
    const tailPhase = clamp(phase - trailSpan, 0, 1);
    const [tx, ty] = spiralPoint(cx, cy, reachSpan, coreR, e, tailPhase);

    const trailPts: (readonly [number, number])[] = [[tx, ty]];
    for (let s = 1; s <= trailSteps; s += 1) {
      const u = s / trailSteps;
      const pPhase = clamp(phase - trailSpan * (1.0 - u), 0, 1);
      trailPts.push(spiralPoint(cx, cy, reachSpan, coreR, e, pPhase));
    }

    const headPt = trailPts[trailPts.length - 1]!;
    const headX = headPt[0];
    const headY = headPt[1];
    if (Math.hypot(headX - tx, headY - ty) > 1.2) {
      const tipAlpha = clamp(baseAlpha * 0.62 * accelBoost, 0, 0.84);
      const headWidth = clamp(headR * 0.96, 0.75, 2.25);
      const splitIdx = 2;

      // Two-stage tapered comet stroke eliminates per-frame createLinearGradient allocations
      ctx.beginPath();
      ctx.moveTo(tx, ty);
      for (let s = 1; s <= splitIdx; s += 1) {
        const prev = trailPts[s - 1]!;
        const curr = trailPts[s]!;
        ctx.quadraticCurveTo(prev[0], prev[1], (prev[0] + curr[0]) * 0.5, (prev[1] + curr[1]) * 0.5);
      }
      const midPt = trailPts[splitIdx]!;
      ctx.lineTo(midPt[0], midPt[1]);
      ctx.strokeStyle = rgba(col, tipAlpha * 0.34);
      ctx.lineWidth = Math.max(0.55, headWidth * 0.58);
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(midPt[0], midPt[1]);
      for (let s = splitIdx + 1; s < trailPts.length; s += 1) {
        const prev = trailPts[s - 1]!;
        const curr = trailPts[s]!;
        if (s < trailPts.length - 1) {
          ctx.quadraticCurveTo(prev[0], prev[1], (prev[0] + curr[0]) * 0.5, (prev[1] + curr[1]) * 0.5);
        } else {
          ctx.quadraticCurveTo(prev[0], prev[1], curr[0], curr[1]);
        }
      }
      ctx.strokeStyle = rgba(col, tipAlpha * 0.88);
      ctx.lineWidth = headWidth;
      ctx.stroke();
    }

    // Soft outer bloom + inner halo + crisp pearlescent head
    ctx.fillStyle = rgba(col, clamp(baseAlpha * (isDark ? 0.15 : 0.18), 0, 0.28));
    ctx.beginPath();
    ctx.arc(headX, headY, headR * 2.9, 0, Math.PI * 2);
    ctx.fill();

    ctx.fillStyle = rgba(col, clamp(baseAlpha * (isDark ? 0.38 : 0.42), 0, 0.58));
    ctx.beginPath();
    ctx.arc(headX, headY, headR * 1.5, 0, Math.PI * 2);
    ctx.fill();

    const coreCol = isDark ? lerpRgb(col, WHITE_RGB, 0.6) : lerpRgb(col, INK_CORE_RGB, 0.35);
    ctx.fillStyle = rgba(coreCol, clamp(baseAlpha * (isDark ? 0.96 : 0.80), 0, 1));
    ctx.beginPath();
    ctx.arc(headX, headY, headR * 0.82, 0, Math.PI * 2);
    ctx.fill();
  }

  // 3. Soft near-field bokeh orbs (pre-rendered offscreen radial glow sprites, 0 gradients/frame)
  const glowSprites = getGlowSprites(isDark);
  const prevAlpha = ctx.globalAlpha;
  for (const b of NEAR_BOKEH) {
    const bx = b.fx * cssW + Math.sin(t * b.speed + b.phase) * b.orbitRx;
    const by = b.fy * cssH + Math.cos(t * b.speed * 0.83 + b.phase) * b.orbitRy;
    const pulse = 0.65 + 0.35 * Math.sin(t * b.speed * 1.7 + b.phase * 1.3);
    const rad = b.radius * (0.9 + 0.14 * pulse);
    const peakAlpha = (isDark ? 0.12 : 0.08) * pulse;

    const sprite = glowSprites ? glowSprites[b.paletteSlot % glowSprites.length] : null;
    if (sprite && typeof ctx.drawImage === 'function') {
      ctx.globalAlpha = clamp(peakAlpha, 0, 1);
      ctx.drawImage(sprite, bx - rad, by - rad, rad * 2, rad * 2);
    } else {
      const col = emberColor(b.paletteSlot + 1, isDark);
      ctx.fillStyle = rgba(col, peakAlpha * 0.6);
      ctx.beginPath();
      ctx.arc(bx, by, rad, 0, Math.PI * 2);
      ctx.fill();
    }
  }
  ctx.globalAlpha = prevAlpha;

  // 4. Delicate 4-point celestial diamond starbursts
  for (let i = 0; i < DIAMOND_ANCHORS.length; i += 1) {
    const [fx, fy, freq, phase] = DIAMOND_ANCHORS[i]!;
    const px = fx * cssW + Math.sin(t * 0.25 + phase) * 6.0;
    const py = fy * cssH + Math.cos(t * 0.21 + phase) * 5.0;
    if (Math.hypot(px - cx, py - cy) < coreR * 1.45) continue;

    const pulse = Math.pow(0.5 + 0.5 * Math.sin(t * freq + phase), 2.2);
    if (pulse < 0.08) continue;

    const arm = (4.6 + (i % 3) * 2.0) * (0.55 + 0.6 * pulse);
    const col: RgbTuple =
      i % 2 === 0
        ? isDark
          ? WHITE_RGB
          : { r: 20, g: 20, b: 27 }
        : isDark
          ? { r: 208, g: 212, b: 226 }
          : { r: 88, g: 90, b: 106 };
    const alpha = (isDark ? 0.68 : fy < 0.45 ? 0.14 : 0.28) * pulse;
    const glowRad = arm * 1.45;
    const glowSprite = glowSprites ? glowSprites[i % glowSprites.length] : null;
    if (glowSprite && typeof ctx.drawImage === 'function') {
      ctx.globalAlpha = clamp(alpha * 0.46, 0, 1);
      ctx.drawImage(glowSprite, px - glowRad, py - glowRad, glowRad * 2, glowRad * 2);
      ctx.globalAlpha = prevAlpha;
    } else {
      ctx.fillStyle = rgba(col, alpha * 0.24);
      ctx.beginPath();
      ctx.arc(px, py, glowRad, 0, Math.PI * 2);
      ctx.fill();
    }

    const w = arm * 0.16;
    ctx.fillStyle = rgba(col, alpha);
    ctx.beginPath();
    ctx.moveTo(px, py - arm);
    ctx.quadraticCurveTo(px + w, py - w, px + arm, py);
    ctx.quadraticCurveTo(px + w, py + w, px, py + arm);
    ctx.quadraticCurveTo(px - w, py + w, px - arm, py);
    ctx.quadraticCurveTo(px - w, py - w, px, py - arm);
    ctx.closePath();
    ctx.fill();
  }

  ctx.globalCompositeOperation = prevComposite;
}
