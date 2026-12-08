import { memo, useEffect, useRef, useState, type ReactElement } from 'react';
import { useIsDarkTheme, usePrefersReducedMotion } from '../../lib/theme';
import { createFullscreenProgram, type FullscreenProgramHandle } from '../../lib/webgl';
import { paintAbyssParticles } from './abyss-particles';

/**
 * Faithful WebGL2 (#version 300 es) port of mobile `abyss_void.frag`:
 * - Dark mode: 3D Gargantua monochrome silver-white accretion wormhole + 3-layer parallax stars + fluid nebula
 * - Light mode: Sumi-e obsidian ink wormhole singularity on crisp porcelain white
 * - Desktop widescreen framing places the singularity gracefully in the lower-right cosmic showcase
 * - Smooth Dark/Light blending during theme transitions with zero steady-state branching overhead
 */
export const ABYSS_VOID_FRAG_SHADER = `#version 300 es
precision highp float;

uniform vec2 uSize;
uniform float uTime;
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

vec2 hash22(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.xx + p3.yz) * p3.zy);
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

float fbm4(vec2 p) {
  float v = 0.0;
  float amp = 0.5;
  mat2 m = mat2(0.80, -0.60, 0.60, 0.80);
  for (int i = 0; i < 4; i++) {
    v += amp * noise(p);
    p = m * p * 2.03 + vec2(17.1, 31.7);
    amp *= 0.5;
  }
  return v;
}

float ridgedFbm(vec2 p) {
  float v = 0.0;
  float amp = 0.54;
  mat2 m = mat2(0.80, -0.60, 0.60, 0.80);
  for (int i = 0; i < 3; i++) {
    float n = 1.0 - abs(noise(p) * 2.0 - 1.0);
    v += amp * (n * n);
    p = m * p * 2.12 + vec2(11.3, 23.9);
    amp *= 0.48;
  }
  return v;
}

vec3 starLayer(vec2 uv, float scale, float seed, float time, float isDark) {
  vec2 gv = uv * scale;
  vec2 id = floor(gv);
  vec2 f = fract(gv) - 0.5;

  // 3x3 neighborhood gather with compact radial window (max |offset| = 0.36 -> nearest
  // outer 3x3 edge is 1.5 - 0.36 = 1.14 > 1.08) so star halos & diffraction flares never
  // clip against grid cell boundaries.
  vec3 acc = vec3(0.0);
  for (int oy = -1; oy <= 1; oy++) {
    for (int ox = -1; ox <= 1; ox++) {
      vec2 neighbor = vec2(float(ox), float(oy));
      vec2 nid = id + neighbor;

      vec2 rnd = hash22(nid + seed);
      if (rnd.x < 0.58) continue;

      // Remap conditional rnd.x in [0.58, 1.0] back to [0.0, 1.0] so stars spread evenly across cells
      float rx = (rnd.x - 0.58) / 0.42;
      vec2 offset = (vec2(rx, rnd.y) - 0.5) * 0.72;
      vec2 d = f - neighbor - offset;
      float dist2 = dot(d, d);
      if (dist2 > 1.1664) continue;

      float dist = sqrt(dist2);
      float edgeFade = smoothstep(1.08, 0.52, dist);

      float sizeHash = hash21(nid * 1.73 + seed + 9.1);
      float twinkleSpeed = 0.9 + sizeHash * 2.4;
      float twinkle = 0.52 + 0.48 * sin(time * twinkleSpeed + rnd.y * 28.0);

      float core = smoothstep(0.065 + sizeHash * 0.045, 0.0, dist);
      float halo = exp(-dist * (12.0 - sizeHash * 4.0)) * 0.38;
      float flare = 0.0;
      if (sizeHash > 0.82) {
        float hx = exp(-abs(d.x) * 42.0) * exp(-abs(d.y) * 9.5);
        float hy = exp(-abs(d.y) * 42.0) * exp(-abs(d.x) * 9.5);
        flare = (hx + hy) * 0.45;
      }

      float lum = (core + halo + flare) * edgeFade * twinkle * (0.45 + 0.55 * sizeHash);

      vec3 starCol;
      if (isDark > 0.5) {
        vec3 c1 = vec3(0.98, 0.98, 1.00);
        vec3 c2 = vec3(0.76, 0.79, 0.86);
        vec3 c3 = vec3(0.70, 0.87, 0.94);
        starCol = sizeHash > 0.90 ? c3 : mix(c1, c2, rnd.y);
      } else {
        vec3 c1 = vec3(1.00, 1.00, 1.00);
        vec3 c2 = vec3(0.55, 0.57, 0.65);
        vec3 c3 = vec3(0.32, 0.34, 0.42);
        starCol = sizeHash > 0.88 ? c3 : mix(c1, c2, rnd.y * 0.55);
      }
      acc += starCol * lum;
    }
  }
  return acc;
}

vec3 evalAbyssTheme(
  vec2 uv,
  vec2 p,
  float r,
  float coreR,
  float t,
  float zWarp,
  float zMask,
  vec2 lensedP,
  float starFade,
  float neb,
  vec2 qWarp,
  float sharpFilaments,
  float nebEnv,
  float innerEnv,
  vec2 tp,
  float dr,
  float diskTurb,
  float diskStreaks,
  float diskDensity,
  float doppler,
  float einsteinHalo,
  float coreGlow,
  float backMask,
  float frontMask,
  float shadowMask,
  float sRad,
  vec2 throatUv,
  float throatNeb,
  float throatAura,
  float photonRing,
  float frontDisk,
  float isDark
) {
  vec3 stars = vec3(0.0);
  float lowerAura = isDark > 0.5 ? 1.0 : smoothstep(0.44, 0.86, uv.y) * smoothstep(0.80, 0.16, r);
  if (starFade > 0.001 && lowerAura > 0.001) {
    stars += starLayer(lensedP + vec2(t * 0.004, -t * 0.002), 7.5, 1.3, t, isDark) * 0.95;
    stars += starLayer(rot2(0.45) * lensedP + vec2(-t * 0.006, t * 0.003), 13.5, 7.9, t * 1.2, isDark) * 0.72;
    stars += starLayer(rot2(-0.72) * lensedP + vec2(t * 0.009, t * 0.005), 22.0, 19.4, t * 1.5, isDark) * 0.50;
  }

  if (isDark > 0.5) {
    // Deep OLED obsidian void matching --sf-bg (#060609) with desktop restraint
    vec3 topVoid = vec3(0.020, 0.021, 0.028);
    vec3 midVoid = vec3(0.036, 0.038, 0.048);
    vec3 botVoid = vec3(0.014, 0.015, 0.020);
    vec3 col = uv.y < 0.55
      ? mix(topVoid, midVoid, smoothstep(0.0, 0.55, uv.y))
      : mix(midVoid, botVoid, smoothstep(0.55, 1.0, uv.y));

    // Restrained zenith silver mist so foreground frosted cards remain effortless to read
    col += mix(vec3(0.10, 0.11, 0.15), vec3(0.22, 0.24, 0.30), zWarp) * zMask * 0.26;
    col += stars * starFade * 0.84;

    vec3 deepSlate   = vec3(0.11, 0.12, 0.16);
    vec3 platinum    = vec3(0.42, 0.44, 0.52);
    vec3 silverGlow  = vec3(0.72, 0.74, 0.82);
    vec3 moonlight   = vec3(0.94, 0.95, 0.98);
    vec3 iceGlint    = vec3(0.68, 0.84, 0.92);

    vec3 nebCol = mix(deepSlate, platinum, smoothstep(0.28, 0.74, neb));
    nebCol = mix(nebCol, silverGlow, smoothstep(0.58, 0.92, qWarp.x) * 0.42);
    col += nebCol * neb * nebEnv * 0.62;

    vec3 filCol = mix(platinum, moonlight, smoothstep(0.35, 0.85, qWarp.y));
    filCol = mix(filCol, iceGlint, smoothstep(0.76, 0.95, qWarp.x) * 0.24);
    col += filCol * sharpFilaments * innerEnv * 0.74;

    vec3 diskHot = vec3(1.00, 1.00, 1.00);
    vec3 diskMid = vec3(0.66, 0.68, 0.76);
    vec3 diskCool = vec3(0.22, 0.24, 0.32);

    vec3 diskCol = mix(diskCool, diskMid, smoothstep(0.15, 0.65, diskDensity * doppler));
    diskCol = mix(diskCol, diskHot, smoothstep(0.62, 1.18, diskDensity * doppler));

    col += vec3(0.36, 0.38, 0.46) * coreGlow * 0.28;
    col += mix(diskMid, diskHot, 0.60) * einsteinHalo * (0.58 * doppler);
    col += diskCol * diskDensity * doppler * 0.96 * backMask;

    if (shadowMask > 0.001) {
      vec3 throatStars = starLayer(throatUv * 1.35, 9.0, 41.7, t * 1.25, 1.0) * 0.56 * smoothstep(0.24, 0.95, sRad);
      vec3 abyssPit = mix(vec3(0.005, 0.005, 0.008), vec3(0.030, 0.032, 0.043), smoothstep(0.0, coreR, r));
      abyssPit += mix(vec3(0.44, 0.54, 0.66), vec3(0.74, 0.76, 0.84), throatNeb) * throatAura * 0.32;
      abyssPit += throatStars;
      col = mix(col, abyssPit, shadowMask);
    }

    col += mix(vec3(0.80, 0.82, 0.88), vec3(1.00, 1.00, 1.00), 0.72) * photonRing * (0.82 * doppler);
    col += diskCol * frontDisk * doppler * 0.94;

    float vig = smoothstep(1.36, 0.32, length((uv - 0.5) * vec2(1.0, 1.15)));
    col *= mix(0.76, 1.0, vig);
    return col;
  }

  // Light mode: crisp porcelain-white sky + monochrome sumi-e obsidian wormhole
  vec3 topSky = vec3(0.982, 0.982, 0.988);
  vec3 midSky = vec3(0.968, 0.969, 0.978);
  vec3 botSky = vec3(0.936, 0.938, 0.950);
  vec3 col = uv.y < 0.55
    ? mix(topSky, midSky, smoothstep(0.0, 0.55, uv.y))
    : mix(midSky, botSky, smoothstep(0.55, 1.0, uv.y));

  vec3 silverMist = mix(vec3(0.92, 0.92, 0.95), vec3(0.90, 0.90, 0.93), zWarp);
  col = mix(col, silverMist, zMask * 0.16);

  float glint = clamp(length(stars) * starFade * lowerAura * 0.36, 0.0, 0.40);
  col = mix(col, vec3(0.14, 0.14, 0.18), glint);

  vec3 mistSilver = vec3(0.74, 0.75, 0.80);
  vec3 inkSlate   = vec3(0.22, 0.23, 0.29);
  vec3 deepInk    = vec3(0.08, 0.08, 0.11);
  vec3 coolGraph  = vec3(0.32, 0.34, 0.42);

  vec3 nebTint = mix(mistSilver, inkSlate, smoothstep(0.26, 0.76, neb));
  nebTint = mix(nebTint, coolGraph, smoothstep(0.62, 0.94, qWarp.x) * 0.20);
  float nebAmt = clamp(neb * nebEnv * 0.34, 0.0, 0.42);
  col = mix(col, nebTint, nebAmt);

  vec3 filTint = mix(deepInk, inkSlate, smoothstep(0.40, 0.88, qWarp.y) * 0.45);
  float filAmt = clamp(sharpFilaments * innerEnv * 0.46, 0.0, 0.54);
  col = mix(col, filTint, filAmt);

  vec3 diskBlack = vec3(0.055, 0.055, 0.075);
  vec3 diskSlate = vec3(0.24, 0.25, 0.31);
  vec3 diskHint  = vec3(0.36, 0.38, 0.46);
  vec3 diskPearl = vec3(1.00, 1.00, 1.00);

  vec3 lightDiskCol = mix(diskSlate, diskBlack, smoothstep(0.16, 0.62, diskDensity * doppler));
  lightDiskCol = mix(lightDiskCol, diskHint, smoothstep(0.55, 0.92, diskTurb) * 0.20);
  lightDiskCol = mix(lightDiskCol, diskPearl, smoothstep(0.76, 1.24, diskDensity * doppler) * 0.72);

  col = mix(col, mix(diskSlate, diskHint, 0.20), clamp(coreGlow * 0.24, 0.0, 0.28));
  col = mix(col, diskBlack, clamp(einsteinHalo * 0.54 * doppler, 0.0, 0.62));
  col = mix(col, lightDiskCol, clamp(diskDensity * doppler * 0.68 * backMask, 0.0, 0.78));

  if (shadowMask > 0.001) {
    vec3 throatSpark = starLayer(throatUv * 1.35, 9.0, 41.7, t * 1.25, 1.0) * 0.52 * smoothstep(0.24, 0.95, sRad);
    vec3 obsidianPit = mix(vec3(0.012, 0.012, 0.018), vec3(0.062, 0.064, 0.088), smoothstep(0.0, 0.94, sRad));
    obsidianPit += mix(vec3(0.24, 0.25, 0.32), vec3(0.46, 0.48, 0.56), throatNeb) * throatAura * 0.30;
    obsidianPit += throatSpark;
    col = mix(col, clamp(obsidianPit, 0.0, 1.0), shadowMask);
  }

  col = mix(col, diskPearl, clamp(photonRing * 0.94 * doppler, 0.0, 0.98));

  vec3 frontDark = mix(diskSlate, diskBlack, smoothstep(0.18, 0.72, frontDisk * doppler));
  vec3 frontBright = mix(diskSlate, diskPearl, smoothstep(0.22, 0.85, frontDisk * doppler));
  vec3 frontCol = mix(
    frontDark,
    frontBright,
    clamp(shadowMask * 0.92 + smoothstep(0.95, 1.32, frontDisk * doppler) * 0.35, 0.0, 1.0)
  );
  col = mix(col, frontCol, clamp(frontDisk * doppler * 0.84, 0.0, 0.90));
  return col;
}

void main() {
  vec2 res = max(uSize, vec2(1.0));
  vec2 fragCoord = vec2(gl_FragCoord.x, res.y - gl_FragCoord.y);
  vec2 uv = fragCoord / res;
  float minDim = min(res.x, res.y);
  float t = uTime;

  // Desktop widescreen cosmic showcase placement (poised compact lower-right wormhole)
  const float WORMHOLE_SCALE = 1.38;
  vec2 centerUv = vec2(
    0.80 + 0.006 * sin(t * 0.21),
    0.79 + 0.007 * cos(t * 0.17)
  );
  vec2 p = ((fragCoord - centerUv * res) / max(minDim, 1.0)) * WORMHOLE_SCALE;
  float r = length(p);
  float coreR = 0.132 + 0.004 * sin(t * 0.65);

  // Upper zenith mist coordinates (pruned outside upper 72% band)
  float zWarp = 0.0;
  float zMask = 0.0;
  if (uv.y < 0.72) {
    vec2 zenithP = vec2((uv.x - 0.5) * 1.9, uv.y * 1.6);
    zWarp = fbm4(zenithP * 1.7 + vec2(t * 0.04, -t * 0.03));
    float zCloud = fbm4(zenithP * 2.5 + vec2(zWarp * 1.4, t * 0.05));
    zMask = smoothstep(0.72, 0.0, uv.y) * smoothstep(0.28, 0.85, zCloud);
  }

  // Gravitational-lensed starfield coordinates
  float lensFactor = 1.0 - 0.034 / (r * r + 0.045);
  vec2 lensedP = p * max(lensFactor, 0.25);
  float starFade = smoothstep(coreR * 0.92, coreR * 1.65, r);

  // Seamless 360-deg domain-warped cosmic nebula & inner filaments (radially pruned)
  float nebEnv = smoothstep(1.05, 0.14, r) * smoothstep(coreR * 0.78, coreR * 1.60, r);
  float innerEnv = smoothstep(0.66, 0.13, r) * smoothstep(coreR * 0.82, coreR * 1.28, r);
  vec2 qWarp = vec2(0.0);
  float neb = 0.0;
  float sharpFilaments = 0.0;
  if (nebEnv > 0.0001 || innerEnv > 0.0001) {
    float outerTwist = 2.15 / (r + 0.28) - t * 0.16;
    vec2 swP = rot2(outerTwist) * p;
    qWarp = vec2(
      fbm4(swP * 2.4 + vec2(0.0, t * 0.07)),
      fbm4(swP * 2.4 + vec2(5.2, -t * 0.06))
    );
    if (nebEnv > 0.0001) {
      neb = fbm4(swP * 3.1 + qWarp * 1.65 - vec2(t * 0.05, t * 0.04));
    }
    if (innerEnv > 0.0001) {
      float innerTwist = 3.25 / (r + 0.20) - t * 0.27;
      vec2 swInner = rot2(innerTwist) * p;
      float filaments = ridgedFbm(swInner * 3.8 + qWarp * 1.35 + vec2(-t * 0.08, t * 0.06));
      float clampedFil = clamp(filaments, 0.0, 1.0);
      sharpFilaments = clampedFil > 0.0001 ? pow(clampedFil, 2.7) : 0.0;
    }
  }

  // Tilted 3D Gargantua accretion disk + Doppler beaming (band-pruned)
  vec2 tp = rot2(-0.26) * p;
  vec2 diskCoord = vec2(tp.x, tp.y * 2.65);
  float dr = length(diskCoord);
  float diskBand = smoothstep(coreR * 0.95, coreR * 1.48, dr) *
                   smoothstep(0.52, coreR * 1.75, dr);
  float frontBand = smoothstep(coreR * 0.72, coreR * 1.05, dr) *
                    smoothstep(0.50, coreR * 1.55, dr) *
                    smoothstep(0.075, 0.0, abs(tp.y - 0.028 * (1.0 - smoothstep(0.0, 0.35, abs(tp.x)))));
  float photonRingEnv = exp(-abs(r - coreR) * 58.0);
  float diskTurb = 0.0;
  float diskStreaks = 0.0;
  float diskDensity = 0.0;
  if (diskBand > 0.0001 || frontBand > 0.0001 || photonRingEnv > 0.001) {
    float diskTwist = 3.8 / (dr + 0.14) - t * 0.62;
    vec2 diskSwirl = rot2(diskTwist) * diskCoord;
    diskTurb = fbm4(diskSwirl * 6.5 + vec2(t * 0.18, -t * 0.14));
    if (diskBand > 0.0001 || frontBand > 0.0001) {
      diskStreaks = ridgedFbm(diskSwirl * 10.5 - vec2(t * 0.26, 0.0));
      if (diskBand > 0.0001) {
        float rings = 0.68 + 0.32 * sin(dr * 52.0 - t * 2.4 + diskTurb * 5.0);
        diskDensity = diskBand * (0.45 + 0.55 * diskTurb) * (0.55 + 0.65 * diskStreaks) * rings;
      }
    }
  }

  float doppler = clamp(0.68 - tp.x * 1.15, 0.32, 1.38);

  float haloDiff = (r - coreR * 1.14) * 14.5;
  float haloShell = exp(-(haloDiff * haloDiff));
  float einsteinHalo = 0.0;
  if (haloShell > 0.001) {
    float polarRatio = max(abs(tp.y) / max(r, 0.001), 0.0001);
    float polarBias = 0.52 + 0.48 * pow(polarRatio, 1.4);
    float lensedNoise = 0.65 + 0.35 * fbm4(rot2(t * 0.35) * p * 7.5);
    einsteinHalo = haloShell * polarBias * lensedNoise;
  }

  float coreGlow = exp(-max(r - coreR, 0.0) * 5.2);
  float backMask = smoothstep(-0.02, 0.05, -tp.y);
  float frontMask = smoothstep(-0.015, 0.055, tp.y);

  // 3D spherical wormhole throat coordinates (shadow-pruned)
  float shadowMask = smoothstep(coreR * 1.04, coreR * 0.88, r);
  float sRad = 1.0;
  vec2 throatUv = vec2(0.0);
  float throatNeb = 0.0;
  float throatAura = 0.0;
  if (shadowMask > 0.001) {
    vec2 sphereN = p / max(coreR, 0.001);
    float sRad2 = dot(sphereN, sphereN);
    sRad = sqrt(min(sRad2, 1.0));
    float zSphere = sqrt(max(0.0, 1.0 - min(sRad2, 1.0)));
    throatUv = rot2(-t * 0.14) * (sphereN / (0.52 + zSphere * 1.15));
    throatNeb = fbm4(throatUv * 2.9 + vec2(t * 0.09, -t * 0.07));
    throatAura = smoothstep(0.42, 0.86, throatNeb) * smoothstep(0.24, 0.95, sRad);
  }

  float photonRing = photonRingEnv > 0.001
    ? photonRingEnv * (0.74 + 0.26 * sin(atan(p.y, p.x + 1e-5) * 3.0 - t * 1.6 + diskTurb * 4.0))
    : 0.0;

  float frontDisk = max(diskDensity * frontMask, frontBand * (0.55 + 0.45 * diskStreaks) * 0.75);

  float darkMix = clamp(uIsDark, 0.0, 1.0);
  vec3 col;
  if (darkMix >= 0.999) {
    col = evalAbyssTheme(
      uv, p, r, coreR, t, zWarp, zMask, lensedP, starFade, neb, qWarp, sharpFilaments,
      nebEnv, innerEnv, tp, dr, diskTurb, diskStreaks, diskDensity, doppler, einsteinHalo,
      coreGlow, backMask, frontMask, shadowMask, sRad, throatUv, throatNeb, throatAura,
      photonRing, frontDisk, 1.0
    );
  } else if (darkMix <= 0.001) {
    col = evalAbyssTheme(
      uv, p, r, coreR, t, zWarp, zMask, lensedP, starFade, neb, qWarp, sharpFilaments,
      nebEnv, innerEnv, tp, dr, diskTurb, diskStreaks, diskDensity, doppler, einsteinHalo,
      coreGlow, backMask, frontMask, shadowMask, sRad, throatUv, throatNeb, throatAura,
      photonRing, frontDisk, 0.0
    );
  } else {
    vec3 darkCol = evalAbyssTheme(
      uv, p, r, coreR, t, zWarp, zMask, lensedP, starFade, neb, qWarp, sharpFilaments,
      nebEnv, innerEnv, tp, dr, diskTurb, diskStreaks, diskDensity, doppler, einsteinHalo,
      coreGlow, backMask, frontMask, shadowMask, sRad, throatUv, throatNeb, throatAura,
      photonRing, frontDisk, 1.0
    );
    vec3 lightCol = evalAbyssTheme(
      uv, p, r, coreR, t, zWarp, zMask, lensedP, starFade, neb, qWarp, sharpFilaments,
      nebEnv, innerEnv, tp, dr, diskTurb, diskStreaks, diskDensity, doppler, einsteinHalo,
      coreGlow, backMask, frontMask, shadowMask, sRad, throatUv, throatNeb, throatAura,
      photonRing, frontDisk, 0.0
    );
    col = mix(lightCol, darkCol, smoothstep(0.0, 1.0, darkMix));
  }

  float dither = (hash21(fragCoord + fract(t) * 19.0) - 0.5) / 255.0;
  col = clamp(col + dither, 0.0, 1.0);
  fragColor = vec4(col, 1.0);
}
`;

export interface SpacefoldAmbientCanvasProps {
  readonly className?: string;
  readonly paused?: boolean;
}

function AmbientFallbackBackdrop({
  isDark,
  className = '',
}: {
  readonly isDark: boolean;
  readonly className?: string;
}): ReactElement {
  return (
    <div
      aria-hidden="true"
      data-testid="spacefold-ambient-fallback"
      className={`pointer-events-none fixed inset-0 z-0 overflow-hidden transition-colors duration-300 ${className}`.trim()}
      style={{
        background: isDark
          ? 'radial-gradient(circle at 76% 78%, rgba(196, 200, 214, 0.14) 0%, rgba(42, 45, 58, 0.10) 24%, rgba(6, 6, 9, 0.96) 62%, #060609 100%)'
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
            stroke={isDark ? 'rgba(244,244,247,0.22)' : 'rgba(20,20,27,0.18)'}
            strokeWidth="2.5"
          />
          <circle
            r="74"
            fill={isDark ? '#050508' : '#0B0B10'}
            stroke={isDark ? 'rgba(255,255,255,0.42)' : 'rgba(255,255,255,0.82)'}
            strokeWidth="2"
          />
          <ellipse
            rx="168"
            ry="44"
            transform="rotate(-15)"
            stroke={isDark ? 'rgba(255,255,255,0.34)' : 'rgba(34,35,44,0.28)'}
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
  const reducedMotion = usePrefersReducedMotion();
  const [fallbackMode, setFallbackMode] = useState<boolean>(false);

  const targetDarkRef = useRef<number>(isDark ? 1.0 : 0.0);
  const currentDarkRef = useRef<number>(isDark ? 1.0 : 0.0);
  const reducedMotionRef = useRef<boolean>(reducedMotion);
  const pausedRef = useRef<boolean>(paused);
  const renderOnceRef = useRef<(() => void) | null>(null);

  targetDarkRef.current = isDark ? 1.0 : 0.0;
  reducedMotionRef.current = reducedMotion;
  pausedRef.current = paused;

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
        if (themeChangedWhileFrozen || !hasPaintedInitialFrame) {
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

  // Trigger a clean repaint or pause/resume when theme, reduced-motion, or opaque coverage changes
  useEffect(() => {
    renderOnceRef.current?.();
  }, [isDark, reducedMotion, paused]);

  if (fallbackMode) {
    return <AmbientFallbackBackdrop isDark={isDark} className={className} />;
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
