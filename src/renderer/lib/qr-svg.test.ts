import { describe, expect, it } from 'vitest';
import {
  MAX_QR_BYTE_LENGTH,
  encodeQrMatrix,
  qrMatrixToSvgPath,
  type QrMatrix,
} from './qr-svg';

interface IsoMBlockSpec {
  readonly ecPerBlock: number;
  readonly g1Blocks: number;
  readonly g1Data: number;
  readonly g2Blocks: number;
  readonly g2Data: number;
  readonly alignment: readonly number[];
}

const ISO_M_SPECS: Readonly<Record<number, IsoMBlockSpec>> = {
  1: { ecPerBlock: 10, g1Blocks: 1, g1Data: 16, g2Blocks: 0, g2Data: 0, alignment: [] },
  2: { ecPerBlock: 16, g1Blocks: 1, g1Data: 28, g2Blocks: 0, g2Data: 0, alignment: [6, 18] },
  3: { ecPerBlock: 26, g1Blocks: 1, g1Data: 44, g2Blocks: 0, g2Data: 0, alignment: [6, 22] },
  4: { ecPerBlock: 18, g1Blocks: 2, g1Data: 32, g2Blocks: 0, g2Data: 0, alignment: [6, 26] },
  5: { ecPerBlock: 24, g1Blocks: 2, g1Data: 43, g2Blocks: 0, g2Data: 0, alignment: [6, 30] },
  6: { ecPerBlock: 16, g1Blocks: 4, g1Data: 27, g2Blocks: 0, g2Data: 0, alignment: [6, 34] },
  7: { ecPerBlock: 18, g1Blocks: 4, g1Data: 31, g2Blocks: 0, g2Data: 0, alignment: [6, 22, 38] },
  8: { ecPerBlock: 22, g1Blocks: 2, g1Data: 38, g2Blocks: 2, g2Data: 39, alignment: [6, 24, 42] },
  9: { ecPerBlock: 22, g1Blocks: 3, g1Data: 36, g2Blocks: 2, g2Data: 37, alignment: [6, 26, 46] },
  10: { ecPerBlock: 26, g1Blocks: 4, g1Data: 43, g2Blocks: 1, g2Data: 44, alignment: [6, 28, 50] },
};

// Independent GF(256) log/antilog table for RS syndrome verification
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if ((x & 0x100) !== 0) {
      x ^= 0x11d;
    }
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255]!;
  }
})();

function gfMulTable(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function evalPolyAtRoot(codeword: Uint8Array, alphaPower: number): number {
  const x = GF_EXP[alphaPower % 255]!;
  let acc = 0;
  for (let i = 0; i < codeword.length; i += 1) {
    acc = gfMulTable(acc, x) ^ codeword[i]!;
  }
  return acc;
}

function readFormatCopy1(m: QrMatrix): number {
  let bits = 0;
  for (let i = 0; i <= 5; i += 1) {
    if (m.modules[i]![8]) bits |= 1 << i;
  }
  if (m.modules[7]![8]) bits |= 1 << 6;
  if (m.modules[8]![8]) bits |= 1 << 7;
  if (m.modules[8]![7]) bits |= 1 << 8;
  for (let i = 9; i < 15; i += 1) {
    if (m.modules[8]![14 - i]) bits |= 1 << i;
  }
  return bits;
}

function readFormatCopy2(m: QrMatrix): number {
  let bits = 0;
  for (let i = 0; i < 8; i += 1) {
    if (m.modules[8]![m.size - 1 - i]) bits |= 1 << i;
  }
  for (let i = 8; i < 15; i += 1) {
    if (m.modules[m.size - 15 + i]![8]) bits |= 1 << i;
  }
  return bits;
}

function readVersionCopies(m: QrMatrix): { topRight: number; bottomLeft: number } {
  let topRight = 0;
  let bottomLeft = 0;
  for (let i = 0; i < 18; i += 1) {
    const a = m.size - 11 + (i % 3);
    const b = Math.floor(i / 3);
    if (m.modules[b]![a]) topRight |= 1 << i;
    if (m.modules[a]![b]) bottomLeft |= 1 << i;
  }
  return { topRight, bottomLeft };
}

function bchRemainder(value: number, poly: number, degree: number, totalBits: number): number {
  let rem = value;
  for (let i = totalBits - 1; i >= degree; i -= 1) {
    if (((rem >>> i) & 1) !== 0) {
      rem ^= poly << (i - degree);
    }
  }
  return rem;
}

function maskBit(mask: number, row: number, col: number): boolean {
  switch (mask) {
    case 0:
      return (row + col) % 2 === 0;
    case 1:
      return row % 2 === 0;
    case 2:
      return col % 3 === 0;
    case 3:
      return (row + col) % 3 === 0;
    case 4:
      return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
    case 5:
      return ((row * col) % 2) + ((row * col) % 3) === 0;
    case 6:
      return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0;
    case 7:
      return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0;
    default:
      throw new Error(`Invalid mask ${mask}`);
  }
}

function buildFunctionMask(version: number, size: number): boolean[][] {
  const fn = Array.from({ length: size }, () => Array<boolean>(size).fill(false));
  // Finder + separator + format area
  for (let r = 0; r < 9; r += 1) {
    for (let c = 0; c < 9; c += 1) fn[r]![c] = true;
  }
  for (let r = 0; r < 9; r += 1) {
    for (let c = size - 8; c < size; c += 1) fn[r]![c] = true;
  }
  for (let r = size - 8; r < size; r += 1) {
    for (let c = 0; c < 9; c += 1) fn[r]![c] = true;
  }
  // Timing
  for (let i = 0; i < size; i += 1) {
    fn[6]![i] = true;
    fn[i]![6] = true;
  }
  // Alignment
  const centers = ISO_M_SPECS[version]!.alignment;
  for (let i = 0; i < centers.length; i += 1) {
    for (let j = 0; j < centers.length; j += 1) {
      if ((i === 0 && j === 0) || (i === 0 && j === centers.length - 1) || (i === centers.length - 1 && j === 0)) {
        continue;
      }
      const cr = centers[i]!;
      const cc = centers[j]!;
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          fn[cr + dy]![cc + dx] = true;
        }
      }
    }
  }
  // Version info
  if (version >= 7) {
    for (let i = 0; i < 6; i += 1) {
      for (let j = size - 11; j < size - 8; j += 1) {
        fn[i]![j] = true;
        fn[j]![i] = true;
      }
    }
  }
  return fn;
}

/**
 * Independent ISO/IEC 18004 decoder + Reed-Solomon syndrome verifier for QR matrix validation.
 */
function decodeAndVerifyQrMatrix(matrix: QrMatrix): {
  readonly version: number;
  readonly mask: number;
  readonly text: string;
} {
  const version = (matrix.size - 17) / 4;
  expect(Number.isInteger(version)).toBe(true);
  expect(version).toBe(matrix.version);

  // Verify format info copies + BCH(15, 5) syndrome
  const fmt1 = readFormatCopy1(matrix);
  const fmt2 = readFormatCopy2(matrix);
  expect(fmt1).toBe(fmt2);
  const unmaskedFmt = fmt1 ^ 0x5412;
  expect(bchRemainder(unmaskedFmt, 0x537, 10, 15)).toBe(0);
  const ecLevelBits = (unmaskedFmt >>> 13) & 0b11;
  expect(ecLevelBits).toBe(0b00); // Level M
  const mask = (unmaskedFmt >>> 10) & 0b111;

  // Verify fixed dark module
  expect(matrix.modules[matrix.size - 8]![8]).toBe(true);

  // Verify version info copies + Golay(18, 6) syndrome for V7..10
  if (version >= 7) {
    const { topRight, bottomLeft } = readVersionCopies(matrix);
    expect(topRight).toBe(bottomLeft);
    expect(bchRemainder(topRight, 0x1f25, 12, 18)).toBe(0);
    expect(topRight >>> 12).toBe(version);
  }

  // Extract raw bits in zig-zag order with demasking
  const spec = ISO_M_SPECS[version]!;
  const fnMask = buildFunctionMask(version, matrix.size);
  const rawBits: number[] = [];
  let upward = true;
  for (let right = matrix.size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < matrix.size; step += 1) {
      const r = upward ? matrix.size - 1 - step : step;
      for (let off = 0; off < 2; off += 1) {
        const c = right - off;
        if (!fnMask[r]![c]) {
          const val = matrix.modules[r]![c]! !== maskBit(mask, r, c);
          rawBits.push(val ? 1 : 0);
        }
      }
    }
    upward = !upward;
  }

  const totalCodewords =
    spec.g1Blocks * (spec.g1Data + spec.ecPerBlock) +
    spec.g2Blocks * (spec.g2Data + spec.ecPerBlock);
  const codewords = new Uint8Array(totalCodewords);
  for (let i = 0; i < totalCodewords; i += 1) {
    let byte = 0;
    for (let b = 0; b < 8; b += 1) {
      byte = (byte << 1) | rawBits[i * 8 + b]!;
    }
    codewords[i] = byte;
  }

  // Deinterleave blocks and verify ALL Reed-Solomon syndromes === 0
  const totalBlocks = spec.g1Blocks + spec.g2Blocks;
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  for (let b = 0; b < spec.g1Blocks; b += 1) {
    dataBlocks.push(new Uint8Array(spec.g1Data));
    ecBlocks.push(new Uint8Array(spec.ecPerBlock));
  }
  for (let b = 0; b < spec.g2Blocks; b += 1) {
    dataBlocks.push(new Uint8Array(spec.g2Data));
    ecBlocks.push(new Uint8Array(spec.ecPerBlock));
  }

  let idx = 0;
  const maxDataLen = Math.max(spec.g1Data, spec.g2Data);
  for (let i = 0; i < maxDataLen; i += 1) {
    for (let b = 0; b < totalBlocks; b += 1) {
      if (i < dataBlocks[b]!.length) {
        dataBlocks[b]![i] = codewords[idx]!;
        idx += 1;
      }
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (let b = 0; b < totalBlocks; b += 1) {
      ecBlocks[b]![i] = codewords[idx]!;
      idx += 1;
    }
  }
  expect(idx).toBe(totalCodewords);

  // Verify every block is an exact multiple of the RS generator polynomial
  for (let b = 0; b < totalBlocks; b += 1) {
    const fullBlock = new Uint8Array(dataBlocks[b]!.length + ecBlocks[b]!.length);
    fullBlock.set(dataBlocks[b]!, 0);
    fullBlock.set(ecBlocks[b]!, dataBlocks[b]!.length);
    for (let root = 0; root < spec.ecPerBlock; root += 1) {
      expect(evalPolyAtRoot(fullBlock, root)).toBe(0);
    }
  }

  // Concatenate data blocks and parse Byte mode payload
  const allData = new Uint8Array(spec.g1Blocks * spec.g1Data + spec.g2Blocks * spec.g2Data);
  let pos = 0;
  for (const block of dataBlocks) {
    allData.set(block, pos);
    pos += block.length;
  }

  const dataBits: number[] = [];
  for (let i = 0; i < allData.length; i += 1) {
    for (let bit = 7; bit >= 0; bit -= 1) {
      dataBits.push((allData[i]! >>> bit) & 1);
    }
  }

  const readInt = (offset: number, len: number): number => {
    let out = 0;
    for (let i = 0; i < len; i += 1) {
      out = (out << 1) | dataBits[offset + i]!;
    }
    return out;
  };

  const mode = readInt(0, 4);
  expect(mode).toBe(0b0100);
  const countBits = version <= 9 ? 8 : 16;
  const byteLen = readInt(4, countBits);
  const payload = new Uint8Array(byteLen);
  for (let i = 0; i < byteLen; i += 1) {
    payload[i] = readInt(4 + countBits + i * 8, 8);
  }

  return {
    version,
    mask,
    text: new TextDecoder().decode(payload),
  };
}

describe('Offline ISO/IEC 18004 QR Code SVG Generator (qr-svg)', () => {
  it('draws exact 7x7 finder patterns, white separators, and alternating timing patterns', () => {
    const matrix = encodeQrMatrix(
      'spacefold-pair://v1?host=100.64.0.1&port=19488&code=482913&name=MacBook-Pro',
    );
    expect(matrix.size).toBe(17 + matrix.version * 4);
    expect(matrix.modules.length).toBe(matrix.size);
    for (const row of matrix.modules) {
      expect(row.length).toBe(matrix.size);
    }

    const assertFinderAt = (top: number, left: number): void => {
      for (let r = 0; r < 7; r += 1) {
        for (let c = 0; c < 7; c += 1) {
          const onOuterRing = r === 0 || r === 6 || c === 0 || c === 6;
          const inCenter = r >= 2 && r <= 4 && c >= 2 && c <= 4;
          expect(matrix.modules[top + r]![left + c]).toBe(onOuterRing || inCenter);
        }
      }
    };

    assertFinderAt(0, 0);
    assertFinderAt(0, matrix.size - 7);
    assertFinderAt(matrix.size - 7, 0);

    // 1-module white separator around top-left finder
    for (let i = 0; i <= 7; i += 1) {
      expect(matrix.modules[7]![i]).toBe(false);
      expect(matrix.modules[i]![7]).toBe(false);
    }

    // Horizontal & vertical timing patterns between separators
    for (let i = 8; i <= matrix.size - 9; i += 1) {
      expect(matrix.modules[6]![i]).toBe(i % 2 === 0);
      expect(matrix.modules[i]![6]).toBe(i % 2 === 0);
    }
  });

  it('produces Reed-Solomon & BCH/Golay verified matrices across Versions 1 through 10', () => {
    const samples: ReadonlyArray<{ readonly label: string; readonly text: string; readonly expectedVersion: number }> = [
      { label: 'empty string (V1)', text: '', expectedVersion: 1 },
      { label: 'short code (V1)', text: '482913', expectedVersion: 1 },
      { label: 'V2 payload', text: 'spacefold-pair://v1?c=1', expectedVersion: 2 },
      { label: 'V3 payload', text: 'spacefold-pair://v1?host=100.64.0.1&c=1234', expectedVersion: 3 },
      {
        label: 'realistic pairing URI (V4/V5)',
        text: 'spacefold-pair://v1?host=100.100.10.2&port=19488&code=482913&name=MacBook-Pro',
        expectedVersion: 5,
      },
      {
        label: 'UTF-8 Chinese Mac name URI',
        text: 'spacefold-pair://v1?host=100.64.0.9&port=19488&code=901234&name=%E5%B7%A5%E4%BD%9C%E7%94%B5%E8%84%91-Mac',
        expectedVersion: 6,
      },
      {
        label: 'Version 7 boundary (120 bytes with version info)',
        text: `spacefold-pair://v1?host=100.64.0.1&port=19488&code=112233&name=${'A'.repeat(56)}`,
        expectedVersion: 7,
      },
      {
        label: 'Version 8 dual-group interleaving (140 bytes)',
        text: `spacefold-pair://v1?host=100.64.0.1&port=19488&code=445566&name=${'B'.repeat(76)}`,
        expectedVersion: 8,
      },
      {
        label: 'Version 9 dual-group interleaving (170 bytes)',
        text: `spacefold-pair://v1?host=100.64.0.1&port=19488&code=778899&name=${'C'.repeat(106)}`,
        expectedVersion: 9,
      },
      {
        label: 'Version 10 16-bit length header max capacity (213 bytes)',
        text: 'Z'.repeat(MAX_QR_BYTE_LENGTH),
        expectedVersion: 10,
      },
    ];

    for (const sample of samples) {
      const matrix = encodeQrMatrix(sample.text);
      expect(matrix.version, sample.label).toBe(sample.expectedVersion);
      const decoded = decodeAndVerifyQrMatrix(matrix);
      expect(decoded.version, sample.label).toBe(sample.expectedVersion);
      expect(decoded.text, sample.label).toBe(sample.text);
    }
  });

  it('serializes dark module runs into a single compact SVG path matching every module exactly', () => {
    const matrix = encodeQrMatrix('spacefold-pair://v1?host=100.64.0.1&port=19488&code=482913');
    const path = qrMatrixToSvgPath(matrix);
    expect(path.length).toBeGreaterThan(20);
    expect(path.startsWith('M0,0h7v1h-7z')).toBe(true);

    // Rasterize SVG path commands back onto a grid and verify 100% module equality
    const raster = Array.from({ length: matrix.size }, () => Array<boolean>(matrix.size).fill(false));
    const cmdRegex = /M(\d+),(\d+)h(\d+)v1h-\d+z/g;
    let match: RegExpExecArray | null = cmdRegex.exec(path);
    while (match !== null) {
      const x = Number(match[1]);
      const y = Number(match[2]);
      const w = Number(match[3]);
      for (let dx = 0; dx < w; dx += 1) {
        raster[y]![x + dx] = true;
      }
      match = cmdRegex.exec(path);
    }
    expect(raster).toEqual(matrix.modules);

    // Quiet zone offset shifts all coordinates cleanly
    const offsetPath = qrMatrixToSvgPath(matrix, 4);
    expect(offsetPath.startsWith('M4,4h7v1h-7z')).toBe(true);
  });

  it('throws a descriptive RangeError when payload exceeds Version 10 ECC-M capacity', () => {
    expect(() => encodeQrMatrix('x'.repeat(MAX_QR_BYTE_LENGTH + 1))).toThrow(RangeError);
  });
});
