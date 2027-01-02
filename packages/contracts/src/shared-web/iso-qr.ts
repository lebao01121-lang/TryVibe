// Pure TypeScript ISO/IEC 18004 QR Code Matrix Encoder (Versions 1..12, ECC-L).
// Zero external dependencies; deterministic vector matrix output for receipts & dossiers.

export interface IsoQrMatrix {
  version: number;
  size: number;
  modules: boolean[][];
}

interface QrVersionSpec {
  version: number;
  totalDataCodewords: number;
  ecCodewordsPerBlock: number;
  group1Blocks: number;
  group1DataCodewords: number;
  group2Blocks: number;
  group2DataCodewords: number;
  alignmentCoords: readonly number[];
}

const QR_VERSION_SPECS_L: readonly QrVersionSpec[] = [
  { version: 1, totalDataCodewords: 19, ecCodewordsPerBlock: 7, group1Blocks: 1, group1DataCodewords: 19, group2Blocks: 0, group2DataCodewords: 0, alignmentCoords: [] },
  { version: 2, totalDataCodewords: 34, ecCodewordsPerBlock: 10, group1Blocks: 1, group1DataCodewords: 34, group2Blocks: 0, group2DataCodewords: 0, alignmentCoords: [6, 18] },
  { version: 3, totalDataCodewords: 55, ecCodewordsPerBlock: 15, group1Blocks: 1, group1DataCodewords: 55, group2Blocks: 0, group2DataCodewords: 0, alignmentCoords: [6, 22] },
  { version: 4, totalDataCodewords: 80, ecCodewordsPerBlock: 20, group1Blocks: 1, group1DataCodewords: 80, group2Blocks: 0, group2DataCodewords: 0, alignmentCoords: [6, 26] },
  { version: 5, totalDataCodewords: 108, ecCodewordsPerBlock: 26, group1Blocks: 1, group1DataCodewords: 108, group2Blocks: 0, group2DataCodewords: 0, alignmentCoords: [6, 30] },
  { version: 6, totalDataCodewords: 136, ecCodewordsPerBlock: 18, group1Blocks: 2, group1DataCodewords: 68, group2Blocks: 0, group2DataCodewords: 0, alignmentCoords: [6, 34] },
  { version: 7, totalDataCodewords: 156, ecCodewordsPerBlock: 20, group1Blocks: 2, group1DataCodewords: 78, group2Blocks: 0, group2DataCodewords: 0, alignmentCoords: [6, 22, 38] },
  { version: 8, totalDataCodewords: 194, ecCodewordsPerBlock: 24, group1Blocks: 2, group1DataCodewords: 97, group2Blocks: 0, group2DataCodewords: 0, alignmentCoords: [6, 24, 42] },
  { version: 9, totalDataCodewords: 232, ecCodewordsPerBlock: 30, group1Blocks: 2, group1DataCodewords: 116, group2Blocks: 0, group2DataCodewords: 0, alignmentCoords: [6, 26, 46] },
  { version: 10, totalDataCodewords: 274, ecCodewordsPerBlock: 18, group1Blocks: 2, group1DataCodewords: 68, group2Blocks: 2, group2DataCodewords: 69, alignmentCoords: [6, 28, 50] },
  { version: 11, totalDataCodewords: 324, ecCodewordsPerBlock: 20, group1Blocks: 4, group1DataCodewords: 81, group2Blocks: 0, group2DataCodewords: 0, alignmentCoords: [6, 30, 54] },
  { version: 12, totalDataCodewords: 370, ecCodewordsPerBlock: 24, group1Blocks: 2, group1DataCodewords: 92, group2Blocks: 2, group2DataCodewords: 93, alignmentCoords: [6, 32, 58] },
];

const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i += 1) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i += 1) {
    GF_EXP[i] = GF_EXP[i - 255] ?? 0;
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[(GF_LOG[a] ?? 0) + (GF_LOG[b] ?? 0)] ?? 0;
}

function buildRsGeneratorPoly(degree: number): Uint8Array {
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const factor = new Uint8Array([1, GF_EXP[i] ?? 1]);
    const next = new Uint8Array(poly.length + 1);
    for (let j = 0; j < poly.length; j += 1) {
      for (let k = 0; k < factor.length; k += 1) {
        next[j + k] = (next[j + k] ?? 0) ^ gfMul(poly[j] ?? 0, factor[k] ?? 0);
      }
    }
    poly = next;
  }
  return poly;
}

function computeRsRemainder(data: Uint8Array, degree: number): Uint8Array {
  const gen = buildRsGeneratorPoly(degree);
  const result = new Uint8Array(degree);
  for (let i = 0; i < data.length; i += 1) {
    const factor = (data[i] ?? 0) ^ (result[0] ?? 0);
    result.copyWithin(0, 1);
    result[degree - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < degree; j += 1) {
        result[j] = (result[j] ?? 0) ^ gfMul(gen[j + 1] ?? 0, factor);
      }
    }
  }
  return result;
}

function computeFormatBitsEccL(mask: number): number {
  // ECC Level L = 01
  const data = (0b01 << 3) | (mask & 0b111);
  let rem = data;
  for (let i = 0; i < 10; i += 1) {
    rem = (rem << 1) ^ (((rem >> 9) & 1) * 0x537);
  }
  return ((data << 10) | (rem & 0x3ff)) ^ 0x5412;
}

function computeVersionBits(version: number): number {
  let rem = version;
  for (let i = 0; i < 12; i += 1) {
    rem = (rem << 1) ^ (((rem >> 11) & 1) * 0x1f25);
  }
  return (version << 12) | (rem & 0xfff);
}

function scoreQrMaskPenalty(modules: boolean[][]): number {
  const size = modules.length;
  let penalty = 0;

  for (let r = 0; r < size; r += 1) {
    let runColor = modules[r]?.[0] ?? false;
    let runLen = 1;
    for (let c = 1; c < size; c += 1) {
      const cur = modules[r]?.[c] ?? false;
      if (cur === runColor) {
        runLen += 1;
        if (runLen === 5) penalty += 3;
        else if (runLen > 5) penalty += 1;
      } else {
        runColor = cur;
        runLen = 1;
      }
    }
  }
  for (let c = 0; c < size; c += 1) {
    let runColor = modules[0]?.[c] ?? false;
    let runLen = 1;
    for (let r = 1; r < size; r += 1) {
      const cur = modules[r]?.[c] ?? false;
      if (cur === runColor) {
        runLen += 1;
        if (runLen === 5) penalty += 3;
        else if (runLen > 5) penalty += 1;
      } else {
        runColor = cur;
        runLen = 1;
      }
    }
  }
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const m = modules[r]?.[c] ?? false;
      if (
        m === (modules[r]?.[c + 1] ?? false) &&
        m === (modules[r + 1]?.[c] ?? false) &&
        m === (modules[r + 1]?.[c + 1] ?? false)
      ) {
        penalty += 3;
      }
    }
  }
  return penalty;
}

function maskCondition(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0:
      return (r + c) % 2 === 0;
    case 1:
      return r % 2 === 0;
    case 2:
      return c % 3 === 0;
    case 3:
      return (r + c) % 3 === 0;
    case 4:
      return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5:
      return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6:
      return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    default:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

export function encodeIsoQrMatrix(rawText: string): IsoQrMatrix {
  const safeText = (rawText || 'https://www.tryvibefashion.vn').trim();
  const payloadBytes = new TextEncoder().encode(safeText);

  let chosen: QrVersionSpec | null = null;
  for (const spec of QR_VERSION_SPECS_L) {
    const countBits = spec.version >= 10 ? 16 : 8;
    const maxBytes = Math.floor((spec.totalDataCodewords * 8 - 4 - countBits) / 8);
    if (payloadBytes.length <= maxBytes) {
      chosen = spec;
      break;
    }
  }
  const activeSpec = chosen ?? QR_VERSION_SPECS_L[QR_VERSION_SPECS_L.length - 1]!;
  const countBits = activeSpec.version >= 10 ? 16 : 8;
  const maxBytes = Math.floor(
    (activeSpec.totalDataCodewords * 8 - 4 - countBits) / 8,
  );
  const bytes =
    payloadBytes.length <= maxBytes
      ? payloadBytes
      : payloadBytes.slice(0, maxBytes);

  // Pack Byte-mode bit stream: mode=0100, charCount, data bytes, terminator, pad 0xEC/0x11
  const bitCapacity = activeSpec.totalDataCodewords * 8;
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i -= 1) bits.push((val >>> i) & 1);
  };
  pushBits(0b0100, 4);
  pushBits(bytes.length, countBits);
  for (const b of bytes) pushBits(b, 8);
  pushBits(0, Math.min(4, bitCapacity - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);

  const dataCodewords = new Uint8Array(activeSpec.totalDataCodewords);
  for (let i = 0; i < bits.length / 8; i += 1) {
    let byteVal = 0;
    for (let b = 0; b < 8; b += 1) {
      byteVal = (byteVal << 1) | (bits[i * 8 + b] ?? 0);
    }
    dataCodewords[i] = byteVal;
  }
  const padBytes = [0xec, 0x11];
  for (
    let i = bits.length / 8, p = 0;
    i < activeSpec.totalDataCodewords;
    i += 1, p += 1
  ) {
    dataCodewords[i] = padBytes[p % 2]!;
  }

  // Split into RS blocks & interleave
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;
  for (let i = 0; i < activeSpec.group1Blocks; i += 1) {
    const block = dataCodewords.slice(
      offset,
      offset + activeSpec.group1DataCodewords,
    );
    offset += activeSpec.group1DataCodewords;
    dataBlocks.push(block);
    ecBlocks.push(computeRsRemainder(block, activeSpec.ecCodewordsPerBlock));
  }
  for (let i = 0; i < activeSpec.group2Blocks; i += 1) {
    const block = dataCodewords.slice(
      offset,
      offset + activeSpec.group2DataCodewords,
    );
    offset += activeSpec.group2DataCodewords;
    dataBlocks.push(block);
    ecBlocks.push(computeRsRemainder(block, activeSpec.ecCodewordsPerBlock));
  }

  const finalCodewords: number[] = [];
  const maxDataLen = Math.max(
    activeSpec.group1DataCodewords,
    activeSpec.group2DataCodewords,
  );
  for (let i = 0; i < maxDataLen; i += 1) {
    for (const blk of dataBlocks) if (i < blk.length) finalCodewords.push(blk[i]!);
  }
  for (let i = 0; i < activeSpec.ecCodewordsPerBlock; i += 1) {
    for (const blk of ecBlocks) if (i < blk.length) finalCodewords.push(blk[i]!);
  }

  const size = 17 + 4 * activeSpec.version;
  const baseModules: boolean[][] = Array.from({ length: size }, () =>
    Array.from({ length: size }, () => false),
  );
  const isFunction: boolean[][] = Array.from({ length: size }, () =>
    Array.from({ length: size }, () => false),
  );

  const setFunctionModule = (r: number, c: number, dark: boolean) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    baseModules[r]![c] = dark;
    isFunction[r]![c] = true;
  };

  // Finder patterns + 1-module white separators
  const drawFinder = (topR: number, leftC: number) => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const rr = topR + dr;
        const cc = leftC + dc;
        if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const inCenter = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFunctionModule(rr, cc, inOuter && (onBorder || inCenter));
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    if (!isFunction[6]![i]) setFunctionModule(6, i, i % 2 === 0);
    if (!isFunction[i]![6]) setFunctionModule(i, 6, i % 2 === 0);
  }

  // Alignment patterns
  const coords = activeSpec.alignmentCoords;
  for (let i = 0; i < coords.length; i += 1) {
    for (let j = 0; j < coords.length; j += 1) {
      if (
        (i === 0 && j === 0) ||
        (i === 0 && j === coords.length - 1) ||
        (i === coords.length - 1 && j === 0)
      ) {
        continue;
      }
      const cr = coords[i]!;
      const cc = coords[j]!;
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const dark =
            Math.max(Math.abs(dr), Math.abs(dc)) === 2 || (dr === 0 && dc === 0);
          setFunctionModule(cr + dr, cc + dc, dark);
        }
      }
    }
  }

  // Reserve format info modules & dark module
  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      if (!isFunction[8]![i]) setFunctionModule(8, i, false);
      if (!isFunction[i]![8]) setFunctionModule(i, 8, false);
    }
  }
  for (let i = 0; i < 8; i += 1) {
    if (!isFunction[8]![size - 1 - i]) setFunctionModule(8, size - 1 - i, false);
  }
  for (let i = 0; i < 7; i += 1) {
    if (!isFunction[size - 1 - i]![8]) setFunctionModule(size - 1 - i, 8, false);
  }
  setFunctionModule(size - 8, 8, true);

  // Version info (Versions >= 7)
  if (activeSpec.version >= 7) {
    const vBits = computeVersionBits(activeSpec.version);
    for (let i = 0; i < 18; i += 1) {
      const bit = ((vBits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunctionModule(b, a, bit);
      setFunctionModule(a, b, bit);
    }
  }

  // Place data bits in upward/downward 2-column zigzag
  let bitIdx = 0;
  const totalBits = finalCodewords.length * 8;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert += 1) {
      const r = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j += 1) {
        const c = right - j;
        if (!isFunction[r]![c]) {
          let dark = false;
          if (bitIdx < totalBits) {
            const cw = finalCodewords[bitIdx >>> 3] ?? 0;
            dark = ((cw >>> (7 - (bitIdx & 7))) & 1) === 1;
            bitIdx += 1;
          }
          baseModules[r]![c] = dark;
        }
      }
    }
    upward = !upward;
  }

  const writeFormatInfo = (grid: boolean[][], mask: number) => {
    const fBits = computeFormatBitsEccL(mask);
    for (let i = 0; i <= 5; i += 1) grid[i]![8] = ((fBits >>> i) & 1) === 1;
    grid[7]![8] = ((fBits >>> 6) & 1) === 1;
    grid[8]![8] = ((fBits >>> 7) & 1) === 1;
    grid[8]![7] = ((fBits >>> 8) & 1) === 1;
    for (let i = 9; i < 15; i += 1) grid[8]![14 - i] = ((fBits >>> i) & 1) === 1;
    for (let i = 0; i < 8; i += 1) {
      grid[8]![size - 1 - i] = ((fBits >>> i) & 1) === 1;
    }
    for (let i = 8; i < 15; i += 1) {
      grid[size - 15 + i]![8] = ((fBits >>> i) & 1) === 1;
    }
    grid[size - 8]![8] = true;
  };

  let bestGrid = baseModules;
  let bestPenalty = Number.POSITIVE_INFINITY;
  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = baseModules.map((row, r) =>
      row.map((cell, c) =>
        isFunction[r]![c] ? cell : maskCondition(mask, r, c) ? !cell : cell,
      ),
    );
    writeFormatInfo(candidate, mask);
    const penalty = scoreQrMaskPenalty(candidate);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestGrid = candidate;
    }
  }

  return {
    version: activeSpec.version,
    size,
    modules: bestGrid,
  };
}
