import { encodeIsoQrMatrix as encodeSharedIsoQrMatrix } from '@atelier/contracts';

export interface QrMatrix {
  version: number;
  size: number;
  modules: Uint8Array;
}

/**
 * ISO/IEC 18004 QR encoder backed by `@atelier/contracts`, returning a flat
 * `Uint8Array` matrix (`0 | 1`) for crisp SVG path rendering in sharp posters/cards.
 */
export function encodeIsoQrMatrix(text: string): QrMatrix {
  const cleanText = text.trim() || 'https://tryvibe.vn';
  const shared = encodeSharedIsoQrMatrix(cleanText);
  const { version, size } = shared;
  const modules = new Uint8Array(size * size);
  for (let row = 0; row < size; row += 1) {
    const rowCells = shared.modules[row];
    for (let col = 0; col < size; col += 1) {
      modules[row * size + col] = rowCells?.[col] ? 1 : 0;
    }
  }
  return { version, size, modules };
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
