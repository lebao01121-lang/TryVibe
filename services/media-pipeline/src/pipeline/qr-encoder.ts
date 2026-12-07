/**
 * Pure TypeScript ISO/IEC 18004 QR Code Encoder (Byte Mode, Error Correction Level M, Versions 1–12).
 * Zero external binary/OS dependencies; renders crisp vector SVG for sharp compositing.
 */

interface QrVersionSpec {
  version: number;
  size: number;
  alignmentCenters: readonly number[];
  ecCodewordsPerBlock: number;
  groups: ReadonlyArray<{ blocks: number; dataCodewords: number }>;
  totalDataCodewords: number;
  byteCapacity: number;
}

// ISO/IEC 18004 Table 9 — Error Correction Level M (15% recovery), Versions 1..12
const QR_VERSION_SPECS_M: readonly QrVersionSpec[] = [
  { version: 1, size: 21, alignmentCenters: [], ecCodewordsPerBlock: 10, groups: [{ blocks: 1, dataCodewords: 16 }], totalDataCodewords: 16, byteCapacity: 14 },
  { version: 2, size: 25, alignmentCenters: [6, 18], ecCodewordsPerBlock: 16, groups: [{ blocks: 1, dataCodewords: 28 }], totalDataCodewords: 28, byteCapacity: 26 },
  { version: 3, size: 29, alignmentCenters: [6, 22], ecCodewordsPerBlock: 26, groups: [{ blocks: 1, dataCodewords: 44 }], totalDataCodewords: 44, byteCapacity: 42 },
  { version: 4, size: 33, alignmentCenters: [6, 26], ecCodewordsPerBlock: 18, groups: [{ blocks: 2, dataCodewords: 32 }], totalDataCodewords: 64, byteCapacity: 62 },
  { version: 5, size: 37, alignmentCenters: [6, 30], ecCodewordsPerBlock: 24, groups: [{ blocks: 2, dataCodewords: 43 }], totalDataCodewords: 86, byteCapacity: 84 },
  { version: 6, size: 41, alignmentCenters: [6, 34], ecCodewordsPerBlock: 16, groups: [{ blocks: 4, dataCodewords: 27 }], totalDataCodewords: 108, byteCapacity: 106 },
  { version: 7, size: 45, alignmentCenters: [6, 22, 38], ecCodewordsPerBlock: 18, groups: [{ blocks: 4, dataCodewords: 31 }], totalDataCodewords: 124, byteCapacity: 122 },
  { version: 8, size: 49, alignmentCenters: [6, 24, 42], ecCodewordsPerBlock: 22, groups: [{ blocks: 2, dataCodewords: 38 }, { blocks: 2, dataCodewords: 39 }], totalDataCodewords: 154, byteCapacity: 152 },
  { version: 9, size: 53, alignmentCenters: [6, 26, 46], ecCodewordsPerBlock: 22, groups: [{ blocks: 3, dataCodewords: 36 }, { blocks: 2, dataCodewords: 37 }], totalDataCodewords: 182, byteCapacity: 180 },
  { version: 10, size: 57, alignmentCenters: [6, 28, 50], ecCodewordsPerBlock: 26, groups: [{ blocks: 4, dataCodewords: 43 }, { blocks: 1, dataCodewords: 44 }], totalDataCodewords: 216, byteCapacity: 213 },
  { version: 11, size: 61, alignmentCenters: [6, 30, 54], ecCodewordsPerBlock: 30, groups: [{ blocks: 1, dataCodewords: 50 }, { blocks: 4, dataCodewords: 51 }], totalDataCodewords: 254, byteCapacity: 251 },
  { version: 12, size: 65, alignmentCenters: [6, 32, 58], ecCodewordsPerBlock: 22, groups: [{ blocks: 6, dataCodewords: 36 }, { blocks: 2, dataCodewords: 37 }], totalDataCodewords: 290, byteCapacity: 287 },
];

// GF(256) tables with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);

(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) {
      x ^= 0x11d;
    }
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function buildRsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function computeRsEcc(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = buildRsGeneratorPoly(ecCount);
  const remainder = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i] ^ remainder[0];
    remainder.copyWithin(0, 1);
    remainder[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j += 1) {
        remainder[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return remainder;
}

function appendBits(bits: number[], value: number, bitLength: number): void {
  for (let i = bitLength - 1; i >= 0; i -= 1) {
    bits.push((value >>> i) & 1);
  }
}

function encodeDataCodewords(payloadBytes: Uint8Array, spec: QrVersionSpec): Uint8Array {
  const bits: number[] = [];
  // Byte mode indicator: 0100
  appendBits(bits, 0b0100, 4);
  // Character count indicator: 8 bits for versions 1–9, 16 bits for versions 10–26
  const countBits = spec.version <= 9 ? 8 : 16;
  appendBits(bits, payloadBytes.length, countBits);

  for (let i = 0; i < payloadBytes.length; i += 1) {
    appendBits(bits, payloadBytes[i], 8);
  }

  const maxBits = spec.totalDataCodewords * 8;
  // Terminator (up to 4 zero bits)
  const terminatorLen = Math.min(4, maxBits - bits.length);
  appendBits(bits, 0, terminatorLen);

  // Pad to byte boundary
  while (bits.length % 8 !== 0) {
    bits.push(0);
  }

  // Pad bytes alternating 0xEC and 0x11
  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (bits.length < maxBits) {
    appendBits(bits, padBytes[padIdx % 2], 8);
    padIdx += 1;
  }

  const codewords = new Uint8Array(spec.totalDataCodewords);
  for (let i = 0; i < codewords.length; i += 1) {
    let byte = 0;
    for (let b = 0; b < 8; b += 1) {
      byte = (byte << 1) | (bits[i * 8 + b] ?? 0);
    }
    codewords[i] = byte;
  }
  return codewords;
}

function interleaveBlocks(dataCodewords: Uint8Array, spec: QrVersionSpec): Uint8Array {
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];

  let offset = 0;
  let maxDataLen = 0;
  for (const group of spec.groups) {
    for (let b = 0; b < group.blocks; b += 1) {
      const slice = dataCodewords.slice(offset, offset + group.dataCodewords);
      offset += group.dataCodewords;
      dataBlocks.push(slice);
      ecBlocks.push(computeRsEcc(slice, spec.ecCodewordsPerBlock));
      if (group.dataCodewords > maxDataLen) {
        maxDataLen = group.dataCodewords;
      }
    }
  }

  const result: number[] = [];
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const block of dataBlocks) {
      if (i < block.length) {
        result.push(block[i]);
      }
    }
  }
  for (let i = 0; i < spec.ecCodewordsPerBlock; i += 1) {
    for (const block of ecBlocks) {
      result.push(block[i]);
    }
  }

  return Uint8Array.from(result);
}

function computeFormatBits(maskPattern: number): number {
  // Error Correction Level M indicator = 0b00
  const data = (0b00 << 3) | (maskPattern & 0b111);
  let rem = data << 10;
  for (let i = 14; i >= 10; i -= 1) {
    if ((rem >>> i) & 1) {
      rem ^= 0x537 << (i - 10);
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionBits(version: number): number {
  let rem = version << 12;
  for (let i = 17; i >= 12; i -= 1) {
    if ((rem >>> i) & 1) {
      rem ^= 0x1f25 << (i - 12);
    }
  }
  return (version << 12) | rem;
}

function shouldFlipMask(mask: number, x: number, y: number): boolean {
  switch (mask) {
    case 0:
      return (y + x) % 2 === 0;
    case 1:
      return y % 2 === 0;
    case 2:
      return x % 3 === 0;
    case 3:
      return (y + x) % 3 === 0;
    case 4:
      return (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0;
    case 5:
      return ((y * x) % 2) + ((y * x) % 3) === 0;
    case 6:
      return (((y * x) % 2) + ((y * x) % 3)) % 2 === 0;
    case 7:
      return (((y + x) % 2) + ((y * x) % 3)) % 2 === 0;
    default:
      return false;
  }
}

function evaluatePenalty(matrix: Uint8Array, size: number): number {
  let penalty = 0;
  const at = (x: number, y: number) => matrix[y * size + x];

  // Rule 1: Adjacent modules in row/column in same color (>= 5)
  for (let y = 0; y < size; y += 1) {
    let runVal = at(0, y);
    let runLen = 1;
    for (let x = 1; x < size; x += 1) {
      const v = at(x, y);
      if (v === runVal) {
        runLen += 1;
        if (runLen === 5) penalty += 3;
        else if (runLen > 5) penalty += 1;
      } else {
        runVal = v;
        runLen = 1;
      }
    }
  }
  for (let x = 0; x < size; x += 1) {
    let runVal = at(x, 0);
    let runLen = 1;
    for (let y = 1; y < size; y += 1) {
      const v = at(x, y);
      if (v === runVal) {
        runLen += 1;
        if (runLen === 5) penalty += 3;
        else if (runLen > 5) penalty += 1;
      } else {
        runVal = v;
        runLen = 1;
      }
    }
  }

  // Rule 2: 2x2 blocks of same color
  for (let y = 0; y < size - 1; y += 1) {
    for (let x = 0; x < size - 1; x += 1) {
      const v = at(x, y);
      if (v === at(x + 1, y) && v === at(x, y + 1) && v === at(x + 1, y + 1)) {
        penalty += 3;
      }
    }
  }

  // Rule 3: Finder-like 1:1:3:1:1 patterns with 4-module white border
  const matchesPattern = (seq: number[]): boolean => {
    const p1 = [1, 0, 1, 1, 1, 0, 1, 0, 0, 0, 0];
    const p2 = [0, 0, 0, 0, 1, 0, 1, 1, 1, 0, 1];
    let m1 = true;
    let m2 = true;
    for (let i = 0; i < 11; i += 1) {
      if (seq[i] !== p1[i]) m1 = false;
      if (seq[i] !== p2[i]) m2 = false;
    }
    return m1 || m2;
  };
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x <= size - 11; x += 1) {
      const seq: number[] = [];
      for (let k = 0; k < 11; k += 1) seq.push(at(x + k, y));
      if (matchesPattern(seq)) penalty += 40;
    }
  }
  for (let x = 0; x < size; x += 1) {
    for (let y = 0; y <= size - 11; y += 1) {
      const seq: number[] = [];
      for (let k = 0; k < 11; k += 1) seq.push(at(x, y + k));
      if (matchesPattern(seq)) penalty += 40;
    }
  }

  // Rule 4: Dark/light balance
  let dark = 0;
  for (let i = 0; i < matrix.length; i += 1) {
    if (matrix[i] === 1) dark += 1;
  }
  const pct = (dark * 100) / matrix.length;
  const k = Math.floor(Math.abs(pct - 50) / 5);
  penalty += k * 10;

  return penalty;
}

function buildBaseFunctionMatrix(spec: QrVersionSpec): {
  modules: Uint8Array;
  isFunction: Uint8Array;
} {
  const size = spec.size;
  const modules = new Uint8Array(size * size);
  const isFunction = new Uint8Array(size * size);

  const setFunc = (x: number, y: number, val: boolean) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const idx = y * size + x;
    modules[idx] = val ? 1 : 0;
    isFunction[idx] = 1;
  };

  // Finder patterns (7x7) + 1-module white separators
  const drawFinder = (cx: number, cy: number) => {
    for (let dy = -4; dy <= 4; dy += 1) {
      for (let dx = -4; dx <= 4; dx += 1) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        const dark = dist !== 2 && dist !== 4;
        setFunc(cx + dx, cy + dy, dark);
      }
    }
  };
  drawFinder(3, 3);
  drawFinder(size - 4, 3);
  drawFinder(3, size - 4);

  // Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    const dark = i % 2 === 0;
    setFunc(i, 6, dark);
    setFunc(6, i, dark);
  }

  // Alignment patterns
  const centers = spec.alignmentCenters;
  for (let i = 0; i < centers.length; i += 1) {
    for (let j = 0; j < centers.length; j += 1) {
      const cx = centers[i];
      const cy = centers[j];
      // Skip corners overlapping the 3 finder patterns
      if (
        (i === 0 && j === 0) ||
        (i === 0 && j === centers.length - 1) ||
        (i === centers.length - 1 && j === 0)
      ) {
        continue;
      }
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          const dist = Math.max(Math.abs(dx), Math.abs(dy));
          setFunc(cx + dx, cy + dy, dist !== 1);
        }
      }
    }
  }

  // Reserve format info areas (filled per mask later)
  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      setFunc(8, i, false);
      setFunc(i, 8, false);
    }
  }
  for (let i = size - 8; i < size; i += 1) {
    setFunc(8, i, false);
    setFunc(i, 8, false);
  }
  // Dark module (ISO/IEC 18004 Section 7.9)
  setFunc(8, 4 * spec.version + 9, true);

  // Version info areas (versions >= 7)
  if (spec.version >= 7) {
    const vBits = computeVersionBits(spec.version);
    for (let i = 0; i < 18; i += 1) {
      const dark = ((vBits >>> i) & 1) === 1;
      const a = Math.floor(i / 3);
      const b = size - 11 + (i % 3);
      setFunc(b, a, dark);
      setFunc(a, b, dark);
    }
  }

  return { modules, isFunction };
}

function drawFormatBits(modules: Uint8Array, size: number, maskPattern: number): void {
  const format = computeFormatBits(maskPattern);
  const set = (x: number, y: number, bit: number) => {
    modules[y * size + x] = bit;
  };

  // Around top-left finder
  for (let i = 0; i <= 5; i += 1) {
    set(8, i, (format >>> i) & 1);
  }
  set(8, 7, (format >>> 6) & 1);
  set(8, 8, (format >>> 7) & 1);
  set(7, 8, (format >>> 8) & 1);
  for (let i = 9; i < 15; i += 1) {
    set(14 - i, 8, (format >>> i) & 1);
  }

  // Bottom-left and top-right copies
  for (let i = 0; i < 8; i += 1) {
    set(size - 1 - i, 8, (format >>> i) & 1);
  }
  for (let i = 8; i < 15; i += 1) {
    set(8, size - 15 + i, (format >>> i) & 1);
  }
}

export interface QrMatrix {
  version: number;
  size: number;
  maskPattern: number;
  modules: Uint8Array;
}

export function encodeIsoQrMatrix(text: string): QrMatrix {
  const cleanText = text.trim() || 'https://tryvibe.vn';
  let payload = Buffer.from(cleanText, 'utf8');

  // If URL exceeds Version 12 Byte capacity (287 bytes), truncate query cleanly to stay scannable
  const maxSpec = QR_VERSION_SPECS_M[QR_VERSION_SPECS_M.length - 1];
  if (payload.length > maxSpec.byteCapacity) {
    payload = payload.subarray(0, maxSpec.byteCapacity);
  }

  const spec =
    QR_VERSION_SPECS_M.find((s) => payload.length <= s.byteCapacity) ?? maxSpec;
  const dataCodewords = encodeDataCodewords(payload, spec);
  const fullStream = interleaveBlocks(dataCodewords, spec);

  const { modules: baseModules, isFunction } = buildBaseFunctionMatrix(spec);
  const size = spec.size;

  // Place data bits in 2-column zigzag from bottom-right
  let bitIdx = 0;
  const totalBits = fullStream.length * 8;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5; // Skip vertical timing column
    for (let step = 0; step < size; step += 1) {
      const y = upward ? size - 1 - step : step;
      for (let col = 0; col < 2; col += 1) {
        const x = right - col;
        const idx = y * size + x;
        if (isFunction[idx]) continue;
        let bit = 0;
        if (bitIdx < totalBits) {
          bit = (fullStream[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1;
          bitIdx += 1;
        }
        baseModules[idx] = bit;
      }
    }
    upward = !upward;
  }

  // Evaluate all 8 mask patterns and select the minimum-penalty mask per ISO/IEC 18004
  let bestMask = 0;
  let bestPenalty = Number.POSITIVE_INFINITY;
  let bestModules = baseModules;

  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = new Uint8Array(baseModules);
    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const idx = y * size + x;
        if (!isFunction[idx] && shouldFlipMask(mask, x, y)) {
          candidate[idx] ^= 1;
        }
      }
    }
    drawFormatBits(candidate, size, mask);
    const penalty = evaluatePenalty(candidate, size);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = mask;
      bestModules = candidate;
    }
  }

  return {
    version: spec.version,
    size,
    maskPattern: bestMask,
    modules: bestModules,
  };
}

export function renderQrSvgPath(
  matrix: QrMatrix,
  options: {
    x: number;
    y: number;
    pixelSize: number;
    quietZoneModules?: number;
    darkColor?: string;
    lightColor?: string;
  },
): string {
  const quiet = options.quietZoneModules ?? 4;
  const totalModules = matrix.size + quiet * 2;
  const modulePx = options.pixelSize / totalModules;
  const darkColor = options.darkColor ?? '#1C1410';
  const lightColor = options.lightColor ?? '#FFFFFF';

  const pathParts: string[] = [];
  for (let row = 0; row < matrix.size; row += 1) {
    for (let col = 0; col < matrix.size; col += 1) {
      if (matrix.modules[row * matrix.size + col] === 1) {
        const rx = options.x + (col + quiet) * modulePx;
        const ry = options.y + (row + quiet) * modulePx;
        pathParts.push(
          `M${rx.toFixed(2)},${ry.toFixed(2)}h${modulePx.toFixed(2)}v${modulePx.toFixed(2)}h-${modulePx.toFixed(2)}z`,
        );
      }
    }
  }

  return [
    `<rect x="${options.x}" y="${options.y}" width="${options.pixelSize}" height="${options.pixelSize}" rx="12" fill="${lightColor}" />`,
    `<path d="${pathParts.join('')}" fill="${darkColor}" shape-rendering="crispEdges" />`,
  ].join('\n');
}
