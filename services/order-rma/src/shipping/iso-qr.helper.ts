/**
 * Pure TypeScript, zero-dependency ISO/IEC 18004 QR Code Matrix Encoder (Error Correction Level M).
 *
 * Implements:
 * - Byte mode (0100) encoding supporting UTF-8 strings up to 213 bytes (Versions 1–10)
 * - Exact GF(256) (primitive polynomial 0x11D) Reed-Solomon error-correction block interleaving
 * - Official Finder, Separator, Timing, Alignment, Dark Module, BCH(15,5) Format Info &
 *   BCH(18,6) Version Info placement
 * - All 8 ISO mask patterns evaluated with standard N1–N4 penalty rules
 * - Crisp SVG vector renderer with ISO-mandated >= 4-module quiet zone
 */

export const ISO_QR_STANDARD = 'ISO_IEC_18004' as const;
export const ISO_QR_QUIET_ZONE_MODULES = 4 as const;

export interface IsoQrMatrix {
  standard: typeof ISO_QR_STANDARD;
  version: number;
  errorCorrectionLevel: 'M';
  maskPattern: number;
  size: number;
  quietZoneModules: number;
  modules: Uint8Array;
  get(row: number, col: number): boolean;
}

interface VersionSpecM {
  version: number;
  size: number;
  totalDataCodewords: number;
  ecPerBlock: number;
  blocks: ReadonlyArray<{ count: number; dataCodewords: number }>;
  alignmentCenters: readonly number[];
  remainderBits: number;
}

// ISO/IEC 18004 Table 9 (Error Correction Level M) + Annex E (Alignment Patterns)
const VERSION_SPECS_M: readonly VersionSpecM[] = [
  { version: 1, size: 21, totalDataCodewords: 16, ecPerBlock: 10, blocks: [{ count: 1, dataCodewords: 16 }], alignmentCenters: [], remainderBits: 0 },
  { version: 2, size: 25, totalDataCodewords: 28, ecPerBlock: 16, blocks: [{ count: 1, dataCodewords: 28 }], alignmentCenters: [6, 18], remainderBits: 7 },
  { version: 3, size: 29, totalDataCodewords: 44, ecPerBlock: 26, blocks: [{ count: 1, dataCodewords: 44 }], alignmentCenters: [6, 22], remainderBits: 7 },
  { version: 4, size: 33, totalDataCodewords: 64, ecPerBlock: 18, blocks: [{ count: 2, dataCodewords: 32 }], alignmentCenters: [6, 26], remainderBits: 7 },
  { version: 5, size: 37, totalDataCodewords: 86, ecPerBlock: 24, blocks: [{ count: 2, dataCodewords: 43 }], alignmentCenters: [6, 30], remainderBits: 7 },
  { version: 6, size: 41, totalDataCodewords: 108, ecPerBlock: 16, blocks: [{ count: 4, dataCodewords: 27 }], alignmentCenters: [6, 34], remainderBits: 7 },
  { version: 7, size: 45, totalDataCodewords: 124, ecPerBlock: 18, blocks: [{ count: 4, dataCodewords: 31 }], alignmentCenters: [6, 22, 38], remainderBits: 0 },
  { version: 8, size: 49, totalDataCodewords: 154, ecPerBlock: 22, blocks: [{ count: 2, dataCodewords: 38 }, { count: 2, dataCodewords: 39 }], alignmentCenters: [6, 24, 42], remainderBits: 0 },
  { version: 9, size: 53, totalDataCodewords: 182, ecPerBlock: 22, blocks: [{ count: 3, dataCodewords: 36 }, { count: 2, dataCodewords: 37 }], alignmentCenters: [6, 26, 46], remainderBits: 0 },
  { version: 10, size: 57, totalDataCodewords: 216, ecPerBlock: 26, blocks: [{ count: 4, dataCodewords: 43 }, { count: 1, dataCodewords: 44 }], alignmentCenters: [6, 28, 50], remainderBits: 0 },
];

// GF(256) lookup tables for primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11D)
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
    GF_EXP[i] = GF_EXP[i - 255]!;
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) {
    return 0;
  }
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

const rsGenCache = new Map<number, Uint8Array>();

function getRsGenerator(degree: number): Uint8Array {
  const cached = rsGenCache.get(degree);
  if (cached) {
    return cached;
  }
  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i += 1) {
    const next = new Uint8Array(poly.length + 1);
    const root = GF_EXP[i]!;
    for (let j = 0; j < poly.length; j += 1) {
      next[j] ^= poly[j]!;
      next[j + 1] ^= gfMul(poly[j]!, root);
    }
    poly = next;
  }
  rsGenCache.set(degree, poly);
  return poly;
}

function computeRsEcc(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = getRsGenerator(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i]! ^ rem[0]!;
    for (let j = 0; j < ecCount - 1; j += 1) {
      rem[j] = rem[j + 1]! ^ gfMul(gen[j + 1]!, factor);
    }
    rem[ecCount - 1] = gfMul(gen[ecCount]!, factor);
  }
  return rem;
}

function selectVersionM(byteLen: number): VersionSpecM {
  for (const spec of VERSION_SPECS_M) {
    const countBits = spec.version <= 9 ? 8 : 16;
    const totalBitsNeeded = 4 + countBits + byteLen * 8;
    if (totalBitsNeeded <= spec.totalDataCodewords * 8) {
      return spec;
    }
  }
  throw new Error(`QR payload (${byteLen} bytes) exceeds supported ISO/IEC 18004 V1-V10 Level M capacity (213 bytes).`);
}

function encodeDataCodewords(bytes: Uint8Array, spec: VersionSpecM): Uint8Array {
  const bits: number[] = [];
  const pushBits = (val: number, len: number): void => {
    for (let i = len - 1; i >= 0; i -= 1) {
      bits.push((val >> i) & 1);
    }
  };

  // Byte mode indicator = 0100
  pushBits(0b0100, 4);
  pushBits(bytes.length, spec.version <= 9 ? 8 : 16);
  for (let i = 0; i < bytes.length; i += 1) {
    pushBits(bytes[i]!, 8);
  }

  const maxBits = spec.totalDataCodewords * 8;
  // Terminator (up to 4 zero bits)
  const termLen = Math.min(4, maxBits - bits.length);
  for (let i = 0; i < termLen; i += 1) {
    bits.push(0);
  }
  // Pad to byte boundary
  while (bits.length % 8 !== 0) {
    bits.push(0);
  }

  const codewords = new Uint8Array(spec.totalDataCodewords);
  const dataByteLen = bits.length / 8;
  for (let i = 0; i < dataByteLen; i += 1) {
    let b = 0;
    for (let k = 0; k < 8; k += 1) {
      b = (b << 1) | bits[i * 8 + k]!;
    }
    codewords[i] = b;
  }

  // Alternating pad codewords 0xEC, 0x11
  let padToggle = 0;
  for (let i = dataByteLen; i < spec.totalDataCodewords; i += 1) {
    codewords[i] = padToggle === 0 ? 0xec : 0x11;
    padToggle ^= 1;
  }
  return codewords;
}

function interleaveBlocks(dataCodewords: Uint8Array, spec: VersionSpecM): Uint8Array {
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;

  for (const group of spec.blocks) {
    for (let i = 0; i < group.count; i += 1) {
      const slice = dataCodewords.subarray(offset, offset + group.dataCodewords);
      offset += group.dataCodewords;
      dataBlocks.push(slice);
      ecBlocks.push(computeRsEcc(slice, spec.ecPerBlock));
    }
  }

  const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
  const totalOut = dataCodewords.length + ecBlocks.length * spec.ecPerBlock;
  const out = new Uint8Array(totalOut);
  let idx = 0;

  for (let i = 0; i < maxDataLen; i += 1) {
    for (const block of dataBlocks) {
      if (i < block.length) {
        out[idx++] = block[i]!;
      }
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i += 1) {
    for (const ec of ecBlocks) {
      out[idx++] = ec[i]!;
    }
  }
  return out;
}

function computeFormatInfoM(maskPattern: number): number {
  // ECC Level M indicator = 00
  const data5 = (0b00 << 3) | (maskPattern & 0x7);
  let rem = data5 << 10;
  for (let i = 4; i >= 0; i -= 1) {
    if ((rem >> (i + 10)) & 1) {
      rem ^= 0x537 << i;
    }
  }
  return ((data5 << 10) | rem) ^ 0x5412;
}

function computeVersionInfo(version: number): number {
  let rem = version << 12;
  for (let i = 5; i >= 0; i -= 1) {
    if ((rem >> (i + 12)) & 1) {
      rem ^= 0x1f25 << i;
    }
  }
  return (version << 12) | rem;
}

function applyMaskPredicate(mask: number, r: number, c: number): boolean {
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
    case 7:
    default:
      return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
  }
}

function evaluatePenalty(modules: Uint8Array, size: number): number {
  let penalty = 0;

  // Rule 1: 5+ consecutive modules of same color in row or col
  for (let r = 0; r < size; r += 1) {
    let runColor = modules[r * size]!;
    let runLen = 1;
    for (let c = 1; c < size; c += 1) {
      const color = modules[r * size + c]!;
      if (color === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = color;
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c += 1) {
    let runColor = modules[c]!;
    let runLen = 1;
    for (let r = 1; r < size; r += 1) {
      const color = modules[r * size + c]!;
      if (color === runColor) {
        runLen += 1;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = color;
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 blocks of same color
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const v = modules[r * size + c]!;
      if (
        v === modules[r * size + c + 1]! &&
        v === modules[(r + 1) * size + c]! &&
        v === modules[(r + 1) * size + c + 1]!
      ) {
        penalty += 3;
      }
    }
  }

  // Rule 3: Finder-like 1:1:3:1:1 patterns (10111010000 or 00001011101)
  const checkPattern = (getVal: (idx: number) => number): void => {
    for (let i = 0; i <= size - 11; i += 1) {
      const p1 =
        getVal(i) === 1 &&
        getVal(i + 1) === 0 &&
        getVal(i + 2) === 1 &&
        getVal(i + 3) === 1 &&
        getVal(i + 4) === 1 &&
        getVal(i + 5) === 0 &&
        getVal(i + 6) === 1 &&
        getVal(i + 7) === 0 &&
        getVal(i + 8) === 0 &&
        getVal(i + 9) === 0 &&
        getVal(i + 10) === 0;
      const p2 =
        getVal(i) === 0 &&
        getVal(i + 1) === 0 &&
        getVal(i + 2) === 0 &&
        getVal(i + 3) === 0 &&
        getVal(i + 4) === 1 &&
        getVal(i + 5) === 0 &&
        getVal(i + 6) === 1 &&
        getVal(i + 7) === 1 &&
        getVal(i + 8) === 1 &&
        getVal(i + 9) === 0 &&
        getVal(i + 10) === 1;
      if (p1 || p2) {
        penalty += 40;
      }
    }
  };
  for (let r = 0; r < size; r += 1) {
    checkPattern((c) => modules[r * size + c]!);
  }
  for (let c = 0; c < size; c += 1) {
    checkPattern((r) => modules[r * size + c]!);
  }

  // Rule 4: Dark/light balance deviation from 50%
  let darkCount = 0;
  for (let i = 0; i < modules.length; i += 1) {
    darkCount += modules[i]!;
  }
  const pct = (darkCount * 100) / modules.length;
  const deviation = Math.floor(Math.abs(pct - 50) / 5);
  penalty += deviation * 10;

  return penalty;
}

function buildFunctionTemplate(spec: VersionSpecM): {
  base: Uint8Array;
  isFunction: Uint8Array;
} {
  const { size, version, alignmentCenters } = spec;
  const base = new Uint8Array(size * size);
  const isFunction = new Uint8Array(size * size);

  const setFn = (r: number, c: number, dark: boolean): void => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    base[r * size + c] = dark ? 1 : 0;
    isFunction[r * size + c] = 1;
  };

  // 1. Finder patterns (7x7) + 1-module white separators
  const drawFinder = (topR: number, leftC: number): void => {
    for (let dr = -1; dr <= 7; dr += 1) {
      for (let dc = -1; dc <= 7; dc += 1) {
        const r = topR + dr;
        const c = leftC + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const dark =
          inOuter &&
          (dr === 0 ||
            dr === 6 ||
            dc === 0 ||
            dc === 6 ||
            (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
        setFn(r, c, dark);
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // 2. Timing patterns
  for (let i = 8; i < size - 8; i += 1) {
    const dark = i % 2 === 0;
    setFn(6, i, dark);
    setFn(i, 6, dark);
  }

  // 3. Alignment patterns
  for (const cr of alignmentCenters) {
    for (const cc of alignmentCenters) {
      if (
        (cr <= 8 && cc <= 8) ||
        (cr <= 8 && cc >= size - 9) ||
        (cr >= size - 9 && cc <= 8)
      ) {
        continue;
      }
      for (let dr = -2; dr <= 2; dr += 1) {
        for (let dc = -2; dc <= 2; dc += 1) {
          const dist = Math.max(Math.abs(dr), Math.abs(dc));
          setFn(cr + dr, cc + dc, dist !== 1);
        }
      }
    }
  }

  // 4. Reserve format information areas + fixed dark module
  for (let i = 0; i <= 8; i += 1) {
    if (i !== 6) {
      isFunction[8 * size + i] = 1;
      isFunction[i * size + 8] = 1;
    }
  }
  for (let i = 0; i < 8; i += 1) {
    isFunction[8 * size + (size - 1 - i)] = 1;
  }
  for (let i = 0; i < 7; i += 1) {
    isFunction[(size - 1 - i) * size + 8] = 1;
  }
  // Fixed dark module at (4*V + 9, 8) = (size - 8, 8)
  setFn(size - 8, 8, true);

  // 5. Version info (V7+)
  if (version >= 7) {
    const verBits = computeVersionInfo(version);
    for (let i = 0; i < 18; i += 1) {
      const dark = ((verBits >> i) & 1) === 1;
      const r = Math.floor(i / 3);
      const c = size - 11 + (i % 3);
      setFn(r, c, dark);
      setFn(c, r, dark);
    }
  }

  return { base, isFunction };
}

function writeFormatInfoM(modules: Uint8Array, size: number, maskPattern: number): void {
  const fmt = computeFormatInfoM(maskPattern);
  const bit = (pos: number): number => (fmt >> pos) & 1;

  // Top-left horizontal & vertical
  const tlH = [0, 1, 2, 3, 4, 5, 7, 8];
  for (let i = 0; i < 8; i += 1) {
    modules[8 * size + tlH[i]!] = bit(14 - i);
  }
  const tlV = [7, 5, 4, 3, 2, 1, 0];
  for (let i = 0; i < 7; i += 1) {
    modules[tlV[i]! * size + 8] = bit(6 - i);
  }

  // Bottom-left vertical (bits 14..8)
  for (let i = 0; i < 7; i += 1) {
    modules[(size - 1 - i) * size + 8] = bit(14 - i);
  }
  // Top-right horizontal (bits 7..0)
  for (let i = 0; i < 8; i += 1) {
    modules[8 * size + (size - 8 + i)] = bit(7 - i);
  }
  // Fixed dark module
  modules[(size - 8) * size + 8] = 1;
}

/**
 * Generates a genuine ISO/IEC 18004 QR Code (ECC Level M) for the given UTF-8 payload.
 */
export function encodeIsoQrCode(payload: string): IsoQrMatrix {
  const cleanPayload = payload.trim().length > 0 ? payload.trim() : 'TRYVIBE-ATELIER';
  const utf8Bytes = new Uint8Array(Buffer.from(cleanPayload, 'utf8'));
  const spec = selectVersionM(utf8Bytes.length);
  const dataCodewords = encodeDataCodewords(utf8Bytes, spec);
  const interleaved = interleaveBlocks(dataCodewords, spec);

  // Convert interleaved codewords + remainder bits into bit stream
  const bitStream: number[] = [];
  for (let i = 0; i < interleaved.length; i += 1) {
    const byte = interleaved[i]!;
    for (let k = 7; k >= 0; k -= 1) {
      bitStream.push((byte >> k) & 1);
    }
  }
  for (let i = 0; i < spec.remainderBits; i += 1) {
    bitStream.push(0);
  }

  const { base, isFunction } = buildFunctionTemplate(spec);
  const { size } = spec;

  // Place data bits in ISO zigzag order
  const unmasked = new Uint8Array(base);
  let bitIdx = 0;
  let upward = true;
  for (let rightCol = size - 1; rightCol >= 1; rightCol -= 2) {
    if (rightCol === 6) {
      rightCol = 5;
    }
    for (let step = 0; step < size; step += 1) {
      const r = upward ? size - 1 - step : step;
      for (let dc = 0; dc < 2; dc += 1) {
        const c = rightCol - dc;
        if (isFunction[r * size + c] === 0) {
          unmasked[r * size + c] = bitIdx < bitStream.length ? bitStream[bitIdx++]! : 0;
        }
      }
    }
    upward = !upward;
  }

  // Evaluate all 8 ISO mask patterns and select the lowest-penalty mask
  let bestMask = 0;
  let bestPenalty = Number.POSITIVE_INFINITY;
  let bestModules = new Uint8Array(size * size);

  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = new Uint8Array(unmasked);
    for (let r = 0; r < size; r += 1) {
      for (let c = 0; c < size; c += 1) {
        if (isFunction[r * size + c] === 0 && applyMaskPredicate(mask, r, c)) {
          candidate[r * size + c] ^= 1;
        }
      }
    }
    writeFormatInfoM(candidate, size, mask);
    const penalty = evaluatePenalty(candidate, size);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = mask;
      bestModules = candidate;
    }
  }

  return {
    standard: ISO_QR_STANDARD,
    version: spec.version,
    errorCorrectionLevel: 'M',
    maskPattern: bestMask,
    size,
    quietZoneModules: ISO_QR_QUIET_ZONE_MODULES,
    modules: bestModules,
    get(row: number, col: number): boolean {
      if (row < 0 || row >= size || col < 0 || col >= size) {
        return false;
      }
      return bestModules[row * size + col] === 1;
    },
  };
}

/**
 * Renders a genuine ISO/IEC 18004 QR Code matrix as a crisp black-on-white vector SVG
 * (with >= 4-module quiet zone) suitable for both `<img src>` and thermal label printing.
 */
export function renderIsoQrSvg(
  payload: string,
  options: { cellSize?: number; label?: string; foreground?: string; background?: string } = {},
): { svg: string; matrix: IsoQrMatrix } {
  const matrix = encodeIsoQrCode(payload);
  const cellSize = Math.max(2, Math.round(options.cellSize ?? 6));
  const quiet = matrix.quietZoneModules;
  const totalPx = (matrix.size + quiet * 2) * cellSize;
  const fg = options.foreground ?? '#1C1410';
  const bg = options.background ?? '#FFFFFF';

  const commands: string[] = [];
  for (let r = 0; r < matrix.size; r += 1) {
    let c = 0;
    while (c < matrix.size) {
      if (matrix.get(r, c)) {
        const startC = c;
        while (c < matrix.size && matrix.get(r, c)) {
          c += 1;
        }
        const x = (quiet + startC) * cellSize;
        const y = (quiet + r) * cellSize;
        const w = (c - startC) * cellSize;
        commands.push(`M${x} ${y}h${w}v${cellSize}h-${w}z`);
      } else {
        c += 1;
      }
    }
  }

  const safeLabel = (options.label ?? payload).replace(/[<>&"']/g, '').slice(0, 80);
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${totalPx}" height="${totalPx}" viewBox="0 0 ${totalPx} ${totalPx}" shape-rendering="crispEdges" role="img" aria-label="ISO/IEC 18004 QR ${safeLabel}" data-qr-standard="ISO_IEC_18004" data-qr-version="${matrix.version}" data-qr-modules="${matrix.size}">`,
    `<rect width="${totalPx}" height="${totalPx}" fill="${bg}"/>`,
    `<path d="${commands.join('')}" fill="${fg}"/>`,
    `</svg>`,
  ].join('');

  return { svg, matrix };
}
