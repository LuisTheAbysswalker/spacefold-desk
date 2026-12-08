/**
 * Offline ISO/IEC 18004 QR Code encoder (Byte mode, Error Correction Level M, Versions 1..10)
 * and crisp single-path SVG serializer. Zero external dependencies, zero network calls.
 */

export interface QrMatrix {
  readonly version: number;
  readonly size: number;
  readonly modules: readonly (readonly boolean[])[];
}

interface QrVersionSpec {
  readonly version: number;
  readonly totalCodewords: number;
  readonly ecCodewordsPerBlock: number;
  readonly group1Blocks: number;
  readonly group1DataCodewords: number;
  readonly group2Blocks: number;
  readonly group2DataCodewords: number;
  readonly alignmentCenters: readonly number[];
}

// ISO/IEC 18004 Table 9 (Error Correction Level M) & Annex E (Alignment pattern positions)
const QR_VERSION_M_SPECS: readonly QrVersionSpec[] = [
  {
    version: 1,
    totalCodewords: 26,
    ecCodewordsPerBlock: 10,
    group1Blocks: 1,
    group1DataCodewords: 16,
    group2Blocks: 0,
    group2DataCodewords: 0,
    alignmentCenters: [],
  },
  {
    version: 2,
    totalCodewords: 44,
    ecCodewordsPerBlock: 16,
    group1Blocks: 1,
    group1DataCodewords: 28,
    group2Blocks: 0,
    group2DataCodewords: 0,
    alignmentCenters: [6, 18],
  },
  {
    version: 3,
    totalCodewords: 70,
    ecCodewordsPerBlock: 26,
    group1Blocks: 1,
    group1DataCodewords: 44,
    group2Blocks: 0,
    group2DataCodewords: 0,
    alignmentCenters: [6, 22],
  },
  {
    version: 4,
    totalCodewords: 100,
    ecCodewordsPerBlock: 18,
    group1Blocks: 2,
    group1DataCodewords: 32,
    group2Blocks: 0,
    group2DataCodewords: 0,
    alignmentCenters: [6, 26],
  },
  {
    version: 5,
    totalCodewords: 134,
    ecCodewordsPerBlock: 24,
    group1Blocks: 2,
    group1DataCodewords: 43,
    group2Blocks: 0,
    group2DataCodewords: 0,
    alignmentCenters: [6, 30],
  },
  {
    version: 6,
    totalCodewords: 172,
    ecCodewordsPerBlock: 16,
    group1Blocks: 4,
    group1DataCodewords: 27,
    group2Blocks: 0,
    group2DataCodewords: 0,
    alignmentCenters: [6, 34],
  },
  {
    version: 7,
    totalCodewords: 196,
    ecCodewordsPerBlock: 18,
    group1Blocks: 4,
    group1DataCodewords: 31,
    group2Blocks: 0,
    group2DataCodewords: 0,
    alignmentCenters: [6, 22, 38],
  },
  {
    version: 8,
    totalCodewords: 242,
    ecCodewordsPerBlock: 22,
    group1Blocks: 2,
    group1DataCodewords: 38,
    group2Blocks: 2,
    group2DataCodewords: 39,
    alignmentCenters: [6, 24, 42],
  },
  {
    version: 9,
    totalCodewords: 292,
    ecCodewordsPerBlock: 22,
    group1Blocks: 3,
    group1DataCodewords: 36,
    group2Blocks: 2,
    group2DataCodewords: 37,
    alignmentCenters: [6, 26, 46],
  },
  {
    version: 10,
    totalCodewords: 346,
    ecCodewordsPerBlock: 26,
    group1Blocks: 4,
    group1DataCodewords: 43,
    group2Blocks: 1,
    group2DataCodewords: 44,
    alignmentCenters: [6, 28, 50],
  },
];

// Byte mode max capacity at Version 10, Error Correction Level M:
// 216 data codewords = 1728 bits; 4-bit mode + 16-bit count = 20 bits -> floor(1708 / 8) = 213 bytes.
export const MAX_QR_BYTE_LENGTH = 213;

// ECC Level M format indicator bits = 00 (L=01, M=00, Q=11, H=10)
const EC_LEVEL_M_FORMAT_BITS = 0b00;
const FORMAT_INFO_MASK = 0x5412;
const FORMAT_BCH_POLY = 0x537;
const VERSION_GOLAY_POLY = 0x1f25;
const GF256_PRIMITIVE_POLY = 0x11d;

function totalDataCodewords(spec: QrVersionSpec): number {
  return (
    spec.group1Blocks * spec.group1DataCodewords +
    spec.group2Blocks * spec.group2DataCodewords
  );
}

function charCountBitLength(version: number): number {
  return version <= 9 ? 8 : 16;
}

function selectVersionForByteLength(byteLength: number): QrVersionSpec {
  for (const spec of QR_VERSION_M_SPECS) {
    const dataBitsCapacity = totalDataCodewords(spec) * 8;
    const neededBits = 4 + charCountBitLength(spec.version) + byteLength * 8;
    if (neededBits <= dataBitsCapacity) {
      return spec;
    }
  }
  throw new RangeError(
    `QR payload length (${byteLength} bytes) exceeds Version 10 ECC-M capacity (${MAX_QR_BYTE_LENGTH} bytes)`,
  );
}

function gfMul(a: number, b: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i -= 1) {
    z = (z << 1) ^ ((z >>> 7) * GF256_PRIMITIVE_POLY);
    z ^= ((b >>> i) & 1) * a;
  }
  return z;
}

function rsComputeDivisor(degree: number): Uint8Array {
  const result = new Uint8Array(degree);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i += 1) {
    for (let j = 0; j < degree; j += 1) {
      result[j] = gfMul(result[j]!, root);
      if (j + 1 < degree) {
        result[j]! ^= result[j + 1]!;
      }
    }
    root = gfMul(root, 0x02);
  }
  return result;
}

function rsComputeRemainder(data: Uint8Array, divisor: Uint8Array): Uint8Array {
  const result = new Uint8Array(divisor.length);
  for (let d = 0; d < data.length; d += 1) {
    const factor = data[d]! ^ result[0]!;
    result.copyWithin(0, 1);
    result[result.length - 1] = 0;
    for (let i = 0; i < divisor.length; i += 1) {
      result[i]! ^= gfMul(divisor[i]!, factor);
    }
  }
  return result;
}

function appendBits(target: number[], value: number, bitCount: number): void {
  for (let i = bitCount - 1; i >= 0; i -= 1) {
    target.push((value >>> i) & 1);
  }
}

function buildDataCodewords(bytes: Uint8Array, spec: QrVersionSpec): Uint8Array {
  const dataCapacity = totalDataCodewords(spec);
  const totalBits = dataCapacity * 8;
  const bits: number[] = [];

  // Byte mode indicator: 0100
  appendBits(bits, 0b0100, 4);
  appendBits(bits, bytes.length, charCountBitLength(spec.version));
  for (let i = 0; i < bytes.length; i += 1) {
    appendBits(bits, bytes[i]!, 8);
  }

  // Terminator (up to 4 zero bits)
  const terminatorBits = Math.min(4, totalBits - bits.length);
  for (let i = 0; i < terminatorBits; i += 1) {
    bits.push(0);
  }

  // Pad to byte boundary
  while (bits.length % 8 !== 0) {
    bits.push(0);
  }

  const codewords = new Uint8Array(dataCapacity);
  const byteCount = bits.length / 8;
  for (let i = 0; i < byteCount; i += 1) {
    let val = 0;
    for (let b = 0; b < 8; b += 1) {
      val = (val << 1) | bits[i * 8 + b]!;
    }
    codewords[i] = val;
  }

  // Alternate pad codewords 0xEC, 0x11
  let padToggle = false;
  for (let i = byteCount; i < dataCapacity; i += 1) {
    codewords[i] = padToggle ? 0x11 : 0xec;
    padToggle = !padToggle;
  }

  return codewords;
}

function buildFinalCodewords(dataCodewords: Uint8Array, spec: QrVersionSpec): Uint8Array {
  const divisor = rsComputeDivisor(spec.ecCodewordsPerBlock);
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];

  let offset = 0;
  for (let b = 0; b < spec.group1Blocks; b += 1) {
    const slice = dataCodewords.subarray(offset, offset + spec.group1DataCodewords);
    dataBlocks.push(slice);
    ecBlocks.push(rsComputeRemainder(slice, divisor));
    offset += spec.group1DataCodewords;
  }
  for (let b = 0; b < spec.group2Blocks; b += 1) {
    const slice = dataCodewords.subarray(offset, offset + spec.group2DataCodewords);
    dataBlocks.push(slice);
    ecBlocks.push(rsComputeRemainder(slice, divisor));
    offset += spec.group2DataCodewords;
  }

  const result = new Uint8Array(spec.totalCodewords);
  let out = 0;
  const maxDataLen = Math.max(spec.group1DataCodewords, spec.group2DataCodewords);
  for (let i = 0; i < maxDataLen; i += 1) {
    for (let b = 0; b < dataBlocks.length; b += 1) {
      const block = dataBlocks[b]!;
      if (i < block.length) {
        result[out] = block[i]!;
        out += 1;
      }
    }
  }
  for (let i = 0; i < spec.ecCodewordsPerBlock; i += 1) {
    for (let b = 0; b < ecBlocks.length; b += 1) {
      result[out] = ecBlocks[b]![i]!;
      out += 1;
    }
  }

  return result;
}

function computeFormatBits(maskPattern: number): number {
  const data = (EC_LEVEL_M_FORMAT_BITS << 3) | maskPattern;
  let rem = data << 10;
  for (let i = 14; i >= 10; i -= 1) {
    if (((rem >>> i) & 1) !== 0) {
      rem ^= FORMAT_BCH_POLY << (i - 10);
    }
  }
  return ((data << 10) | rem) ^ FORMAT_INFO_MASK;
}

function computeVersionBits(version: number): number {
  let rem = version << 12;
  for (let i = 17; i >= 12; i -= 1) {
    if (((rem >>> i) & 1) !== 0) {
      rem ^= VERSION_GOLAY_POLY << (i - 12);
    }
  }
  return (version << 12) | rem;
}

function createGrid(size: number): boolean[][] {
  return Array.from({ length: size }, () => Array<boolean>(size).fill(false));
}

function setFunctionModule(
  modules: boolean[][],
  isFunction: boolean[][],
  row: number,
  col: number,
  isDark: boolean,
): void {
  modules[row]![col] = isDark;
  isFunction[row]![col] = true;
}

function drawFinderPattern(
  modules: boolean[][],
  isFunction: boolean[][],
  size: number,
  centerRow: number,
  centerCol: number,
): void {
  for (let dy = -4; dy <= 4; dy += 1) {
    for (let dx = -4; dx <= 4; dx += 1) {
      const r = centerRow + dy;
      const c = centerCol + dx;
      if (r < 0 || r >= size || c < 0 || c >= size) {
        continue;
      }
      const dist = Math.max(Math.abs(dx), Math.abs(dy));
      const isDark = dist !== 2 && dist !== 4;
      setFunctionModule(modules, isFunction, r, c, isDark);
    }
  }
}

function drawAlignmentPattern(
  modules: boolean[][],
  isFunction: boolean[][],
  centerRow: number,
  centerCol: number,
): void {
  for (let dy = -2; dy <= 2; dy += 1) {
    for (let dx = -2; dx <= 2; dx += 1) {
      const dist = Math.max(Math.abs(dx), Math.abs(dy));
      setFunctionModule(modules, isFunction, centerRow + dy, centerCol + dx, dist !== 1);
    }
  }
}

function drawFormatBits(
  modules: boolean[][],
  isFunction: boolean[][],
  size: number,
  maskPattern: number,
): void {
  const bits = computeFormatBits(maskPattern);

  // Copy 1: around top-left finder
  for (let i = 0; i <= 5; i += 1) {
    setFunctionModule(modules, isFunction, i, 8, ((bits >>> i) & 1) !== 0);
  }
  setFunctionModule(modules, isFunction, 7, 8, ((bits >>> 6) & 1) !== 0);
  setFunctionModule(modules, isFunction, 8, 8, ((bits >>> 7) & 1) !== 0);
  setFunctionModule(modules, isFunction, 8, 7, ((bits >>> 8) & 1) !== 0);
  for (let i = 9; i < 15; i += 1) {
    setFunctionModule(modules, isFunction, 8, 14 - i, ((bits >>> i) & 1) !== 0);
  }

  // Copy 2: top-right & bottom-left
  for (let i = 0; i < 8; i += 1) {
    setFunctionModule(modules, isFunction, 8, size - 1 - i, ((bits >>> i) & 1) !== 0);
  }
  for (let i = 8; i < 15; i += 1) {
    setFunctionModule(modules, isFunction, size - 15 + i, 8, ((bits >>> i) & 1) !== 0);
  }

  // Fixed dark module
  setFunctionModule(modules, isFunction, size - 8, 8, true);
}

function drawVersionBits(
  modules: boolean[][],
  isFunction: boolean[][],
  size: number,
  version: number,
): void {
  if (version < 7) {
    return;
  }
  const bits = computeVersionBits(version);
  for (let i = 0; i < 18; i += 1) {
    const bit = ((bits >>> i) & 1) !== 0;
    const a = size - 11 + (i % 3);
    const b = Math.floor(i / 3);
    setFunctionModule(modules, isFunction, b, a, bit);
    setFunctionModule(modules, isFunction, a, b, bit);
  }
}

function drawFunctionPatterns(
  modules: boolean[][],
  isFunction: boolean[][],
  size: number,
  spec: QrVersionSpec,
): void {
  // Timing patterns (row 6 and col 6)
  for (let i = 0; i < size; i += 1) {
    setFunctionModule(modules, isFunction, 6, i, i % 2 === 0);
    setFunctionModule(modules, isFunction, i, 6, i % 2 === 0);
  }

  // Three 7x7 finder patterns + 1-module separators
  drawFinderPattern(modules, isFunction, size, 3, 3);
  drawFinderPattern(modules, isFunction, size, 3, size - 4);
  drawFinderPattern(modules, isFunction, size, size - 4, 3);

  // Alignment patterns (skip corners overlapping finder patterns)
  const centers = spec.alignmentCenters;
  for (let i = 0; i < centers.length; i += 1) {
    for (let j = 0; j < centers.length; j += 1) {
      const isTopLeft = i === 0 && j === 0;
      const isTopRight = i === 0 && j === centers.length - 1;
      const isBottomLeft = i === centers.length - 1 && j === 0;
      if (isTopLeft || isTopRight || isBottomLeft) {
        continue;
      }
      drawAlignmentPattern(modules, isFunction, centers[i]!, centers[j]!);
    }
  }

  // Reserve format & version information regions
  drawFormatBits(modules, isFunction, size, 0);
  drawVersionBits(modules, isFunction, size, spec.version);
}

function placeCodewords(
  modules: boolean[][],
  isFunction: boolean[][],
  size: number,
  codewords: Uint8Array,
): void {
  let bitIndex = 0;
  const totalBits = codewords.length * 8;
  let upward = true;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) {
      right = 5;
    }
    for (let step = 0; step < size; step += 1) {
      const row = upward ? size - 1 - step : step;
      for (let colOffset = 0; colOffset < 2; colOffset += 1) {
        const col = right - colOffset;
        if (!isFunction[row]![col]) {
          let dark = false;
          if (bitIndex < totalBits) {
            const byteVal = codewords[bitIndex >>> 3]!;
            dark = ((byteVal >>> (7 - (bitIndex & 7))) & 1) !== 0;
          }
          modules[row]![col] = dark;
          bitIndex += 1;
        }
      }
    }
    upward = !upward;
  }
}

function shouldFlipMask(mask: number, row: number, col: number): boolean {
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
      return false;
  }
}

function applyMask(
  modules: boolean[][],
  isFunction: boolean[][],
  size: number,
  mask: number,
): void {
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (!isFunction[r]![c] && shouldFlipMask(mask, r, c)) {
        modules[r]![c] = !modules[r]![c];
      }
    }
  }
}

function matchesFinderLike(line: readonly boolean[], start: number): boolean {
  // 10111010000 or 00001011101
  const forward =
    line[start] === true &&
    line[start + 1] === false &&
    line[start + 2] === true &&
    line[start + 3] === true &&
    line[start + 4] === true &&
    line[start + 5] === false &&
    line[start + 6] === true &&
    line[start + 7] === false &&
    line[start + 8] === false &&
    line[start + 9] === false &&
    line[start + 10] === false;

  if (forward) {
    return true;
  }

  return (
    line[start] === false &&
    line[start + 1] === false &&
    line[start + 2] === false &&
    line[start + 3] === false &&
    line[start + 4] === true &&
    line[start + 5] === false &&
    line[start + 6] === true &&
    line[start + 7] === true &&
    line[start + 8] === true &&
    line[start + 9] === false &&
    line[start + 10] === true
  );
}

function computePenaltyScore(modules: readonly (readonly boolean[])[], size: number): number {
  let penalty = 0;

  // Rule 1: Runs of >= 5 same-color modules in rows & columns
  for (let r = 0; r < size; r += 1) {
    let runColor = modules[r]![0]!;
    let runLen = 1;
    for (let c = 1; c < size; c += 1) {
      if (modules[r]![c] === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) {
          penalty += 3 + (runLen - 5);
        }
        runColor = modules[r]![c]!;
        runLen = 1;
      }
    }
    if (runLen >= 5) {
      penalty += 3 + (runLen - 5);
    }
  }

  const colLine = new Array<boolean>(size);
  for (let c = 0; c < size; c += 1) {
    let runColor = modules[0]![c]!;
    let runLen = 1;
    colLine[0] = runColor;
    for (let r = 1; r < size; r += 1) {
      const val = modules[r]![c]!;
      colLine[r] = val;
      if (val === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) {
          penalty += 3 + (runLen - 5);
        }
        runColor = val;
        runLen = 1;
      }
    }
    if (runLen >= 5) {
      penalty += 3 + (runLen - 5);
    }
    // Rule 3 (column)
    for (let r = 0; r <= size - 11; r += 1) {
      if (matchesFinderLike(colLine, r)) {
        penalty += 40;
      }
    }
  }

  // Rule 3 (row)
  for (let r = 0; r < size; r += 1) {
    const rowLine = modules[r]!;
    for (let c = 0; c <= size - 11; c += 1) {
      if (matchesFinderLike(rowLine, c)) {
        penalty += 40;
      }
    }
  }

  // Rule 2: 2x2 blocks of same color
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const color = modules[r]![c];
      if (
        color === modules[r]![c + 1] &&
        color === modules[r + 1]![c] &&
        color === modules[r + 1]![c + 1]
      ) {
        penalty += 3;
      }
    }
  }

  // Rule 4: Balance of dark/light modules
  let darkCount = 0;
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (modules[r]![c]) {
        darkCount += 1;
      }
    }
  }
  const total = size * size;
  const k = Math.floor(Math.abs(darkCount * 20 - total * 10) / total);
  penalty += k * 10;

  return penalty;
}

/**
 * Encodes a UTF-8 string into an ISO/IEC 18004 QR Code matrix (Byte mode, ECC Level M, Version 1..10).
 */
export function encodeQrMatrix(text: string): QrMatrix {
  const bytes = new TextEncoder().encode(text);
  const spec = selectVersionForByteLength(bytes.length);
  const size = 17 + spec.version * 4;

  const dataCodewords = buildDataCodewords(bytes, spec);
  const finalCodewords = buildFinalCodewords(dataCodewords, spec);

  const modules = createGrid(size);
  const isFunction = createGrid(size);

  drawFunctionPatterns(modules, isFunction, size, spec);
  placeCodewords(modules, isFunction, size, finalCodewords);

  let bestMask = 0;
  let bestPenalty = Number.POSITIVE_INFINITY;

  for (let mask = 0; mask < 8; mask += 1) {
    applyMask(modules, isFunction, size, mask);
    drawFormatBits(modules, isFunction, size, mask);
    const penalty = computePenaltyScore(modules, size);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = mask;
    }
    applyMask(modules, isFunction, size, mask);
  }

  applyMask(modules, isFunction, size, bestMask);
  drawFormatBits(modules, isFunction, size, bestMask);

  return {
    version: spec.version,
    size,
    modules,
  };
}

/**
 * Serializes a QR matrix into a single compact SVG `<path d="..." />` string by coalescing
 * contiguous horizontal dark runs. Optional `quietZone` offsets all coordinates by that many modules.
 */
export function qrMatrixToSvgPath(
  matrix: Pick<QrMatrix, 'size' | 'modules'>,
  quietZone = 0,
): string {
  const { size, modules } = matrix;
  const commands: string[] = [];

  for (let row = 0; row < size; row += 1) {
    const line = modules[row];
    if (!line) {
      continue;
    }
    let col = 0;
    while (col < size) {
      if (!line[col]) {
        col += 1;
        continue;
      }
      const startCol = col;
      while (col < size && line[col]) {
        col += 1;
      }
      const runWidth = col - startCol;
      commands.push(`M${startCol + quietZone},${row + quietZone}h${runWidth}v1h-${runWidth}z`);
    }
  }

  return commands.join('');
}
