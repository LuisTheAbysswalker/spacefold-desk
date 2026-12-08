import { deflateSync } from 'node:zlib';

function crc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    const byte = buf[i] ?? 0;
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * Signed distance to a single sweeping logarithmic-style Spacefold vortex arm
 * wrapping around the hollow circular event horizon (`r_hole ≈ 0.36`).
 * Evaluated over 28 analytical spline segments for clean, bold, tapered tails.
 */
interface VortexArmSample {
  readonly x: number;
  readonly y: number;
  readonly halfWidth: number;
}

function buildVortexArm(startAngleRad: number, sweepRad: number, weightBoost: number): readonly VortexArmSample[] {
  const steps = 44;
  const pts: VortexArmSample[] = [];
  for (let i = 0; i <= steps; i += 1) {
    const u = i / steps; // 0 = seamless tangent on photon ring -> 1 = razor-tapered cosmic tail
    const theta = startAngleRad + u * sweepRad;
    // Starts cleanly on r=0.40 tangent to the inner photon ring, then sweeps smoothly outward
    const r = 0.40 + 0.50 * Math.pow(u, 1.52);
    // Slightly eccentric tilt matching Spacefold's official app logo vortex
    const lx = Math.cos(theta) * r;
    const ly = Math.sin(theta) * r * 0.92;
    const cosTilt = Math.cos(-0.34);
    const sinTilt = Math.sin(-0.34);
    const x = lx * cosTilt - ly * sinTilt;
    const y = lx * sinTilt + ly * cosTilt;

    // Seamless blend from inner ring -> bold Doppler crescent body -> pointed tapered outer tip
    const leadIn = Math.sin(clamp(u / 0.30, 0, 1) * (Math.PI / 2));
    const tailOut = Math.pow(1 - u, 1.05);
    const halfWidth = (0.012 + 0.132 * leadIn * tailOut) * weightBoost;
    pts.push({ x, y, halfWidth });
  }
  return pts;
}

// Two opposing spiral arms mirroring Spacefold's official logo (brighter left/top-left Doppler sweep + right/bottom-right sweep)
const VORTEX_ARMS: readonly (readonly VortexArmSample[])[] = [
  // Primary bold left-sweeping Doppler vortex arm (wraps bottom-left -> left -> top -> upper-right tail)
  buildVortexArm(Math.PI * 0.58, Math.PI * 1.48, 1.08),
  // Secondary balancing right-sweeping vortex arm (wraps top-right -> right -> bottom -> lower-left tail)
  buildVortexArm(-Math.PI * 0.42, Math.PI * 1.44, 0.98),
];

function isInsideArm(nx: number, ny: number, arm: readonly VortexArmSample[]): boolean {
  for (let i = 0; i < arm.length - 1; i += 1) {
    const a = arm[i]!;
    const b = arm[i + 1]!;
    const abx = b.x - a.x;
    const aby = b.y - a.y;
    const abLen2 = abx * abx + aby * aby;
    const t = abLen2 > 1e-6 ? clamp(((nx - a.x) * abx + (ny - a.y) * aby) / abLen2, 0, 1) : 0;
    const px = a.x + abx * t;
    const py = a.y + aby * t;
    const hw = a.halfWidth + (b.halfWidth - a.halfWidth) * t;
    const dx = nx - px;
    const dy = ny - py;
    if (dx * dx + dy * dy <= hw * hw) {
      return true;
    }
  }
  return false;
}

/**
 * Evaluates a crisp monochrome distillation of Spacefold's official vortex wormhole logo
 * in normalized coordinates `nx, ny ∈ [-1, 1]` for macOS `setTemplateImage(true)`:
 * - Hollow circular event-horizon center with crisp central 4-point star spark
 * - Dual bold, tapered counter-sweeping spiral vortex arms (heavier left Doppler sweep)
 */
function sampleSpacefoldLogoTrayMask(nx: number, ny: number): number {
  const r = Math.hypot(nx, ny);

  // Crisp 4-point pinpoint star spark centered inside the hollow event horizon (mirrors app-icon.png)
  const ax = Math.abs(nx);
  const ay = Math.abs(ny);
  const starRadius = 0.21;
  if (ax <= starRadius && ay <= starRadius) {
    const astroid = Math.pow(ax / starRadius, 0.68) + Math.pow(ay / starRadius, 0.68);
    if (astroid <= 1.0) {
      return 1;
    }
  }

  // Keep a crisp hollow event-horizon moat around the center star
  if (r < 0.33) {
    return 0;
  }

  // Thin crisp inner photon ring framing the hollow black-hole core (slightly stronger on upper-left)
  const photonBoost = 0.5 + 0.5 * (-nx * 0.7 - ny * 0.7) / Math.max(r, 0.001);
  const photonHalfWidth = 0.036 + 0.022 * clamp(photonBoost, 0, 1);
  if (Math.abs(r - 0.38) <= photonHalfWidth) {
    return 1;
  }

  for (const arm of VORTEX_ARMS) {
    if (isInsideArm(nx, ny, arm)) {
      return 1;
    }
  }

  return 0;
}

/**
 * Generates a 4x4 supersampled Retina 36x36 (18x18pt @2x) monochrome PNG buffer matching
 * Spacefold's swirling wormhole vortex logo for macOS menu bar `setTemplateImage(true)`.
 */
export function buildMonochromeTrayPng(size: number = 36): Buffer {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const samplesPerAxis = 4;
  const totalSamples = samplesPerAxis * samplesPerAxis;
  const half = size / 2;

  for (let y = 0; y < size; y += 1) {
    const rowStart = y * (size * 4 + 1);
    raw[rowStart] = 0; // PNG filter type 0 (None)
    for (let x = 0; x < size; x += 1) {
      let coverage = 0;
      for (let sy = 0; sy < samplesPerAxis; sy += 1) {
        const py = y + (sy + 0.5) / samplesPerAxis;
        const ny = (py - half) / (half * 0.94);
        for (let sx = 0; sx < samplesPerAxis; sx += 1) {
          const px = x + (sx + 0.5) / samplesPerAxis;
          const nx = (px - half) / (half * 0.94);
          coverage += sampleSpacefoldLogoTrayMask(nx, ny);
        }
      }

      const alphaByte = Math.max(
        0,
        Math.min(255, Math.round((coverage / totalSamples) * 255)),
      );

      const pxIdx = rowStart + 1 + x * 4;
      raw[pxIdx] = 0;
      raw[pxIdx + 1] = 0;
      raw[pxIdx + 2] = 0;
      raw[pxIdx + 3] = alphaByte;
    }
  }

  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}
