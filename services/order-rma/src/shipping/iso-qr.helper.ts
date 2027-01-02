import { encodeIsoQrMatrix } from '@atelier/contracts';

export const ISO_QR_STANDARD = 'ISO_IEC_18004' as const;
export const ISO_QR_QUIET_ZONE_MODULES = 4 as const;

export interface IsoQrMatrix {
  standard: typeof ISO_QR_STANDARD;
  version: number;
  errorCorrectionLevel: 'L';
  size: number;
  quietZoneModules: number;
  modules: Uint8Array;
  get(row: number, col: number): boolean;
}

/** Generates a genuine ISO/IEC 18004 QR Code matrix via shared `@atelier/contracts` encoder. */
export function encodeIsoQrCode(payload: string): IsoQrMatrix {
  const cleanPayload = payload.trim().length > 0 ? payload.trim() : 'TRYVIBE-ATELIER';
  const { version, size, modules: grid } = encodeIsoQrMatrix(cleanPayload);
  const flat = new Uint8Array(size * size);
  for (let r = 0; r < size; r += 1) {
    const row = grid[r]!;
    for (let c = 0; c < size; c += 1) {
      flat[r * size + c] = row[c] ? 1 : 0;
    }
  }
  return {
    standard: ISO_QR_STANDARD,
    version,
    errorCorrectionLevel: 'L',
    size,
    quietZoneModules: ISO_QR_QUIET_ZONE_MODULES,
    modules: flat,
    get(row: number, col: number): boolean {
      if (row < 0 || row >= size || col < 0 || col >= size) return false;
      return flat[row * size + col] === 1;
    },
  };
}

/** Renders a genuine ISO/IEC 18004 QR matrix as a crisp vector SVG with >= 4-module quiet zone. */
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
        while (c < matrix.size && matrix.get(r, c)) c += 1;
        const x = (quiet + startC) * cellSize;
        const y = (quiet + r) * cellSize;
        commands.push(`M${x} ${y}h${(c - startC) * cellSize}v${cellSize}h-${(c - startC) * cellSize}z`);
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
