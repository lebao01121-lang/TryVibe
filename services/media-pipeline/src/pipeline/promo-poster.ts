import sharp from 'sharp';
import { escapeXml } from '@atelier/contracts';
import {
  assertSafeImagePixelDimensions,
  detectMagicBytes,
  MAX_SAFE_IMAGE_PIXELS,
} from './image-processor';
import { encodeIsoQrMatrix, renderQrSvgPath } from './qr-encoder';

export interface PromoPosterRenderInput {
  productName: string;
  imageUrl?: string | null;
  productImageBuffer?: Buffer | null;
  originalPriceVnd: number;
  salePriceVnd: number;
  campaignTitle: string;
  badgeText: string;
  targetUrl: string;
  voucherCode?: string | null;
}

export interface PromoPosterRenderResult {
  buffer: Buffer;
  width: number;
  height: number;
  mimeType: 'image/png';
  sizeBytes: number;
  qrVersion: number;
  qrMatrixSize: number;
}

const POSTER_WIDTH = 1080;
const POSTER_HEIGHT = 1350;

function formatVnd(amount: number): string {
  const safe = Math.max(0, Math.round(amount));
  return `${safe.toString().replace(/\B(?=(\d{3})+(?!\d))/g, '.')}₫`;
}

function wrapText(text: string, maxCharsPerLine: number, maxLines: number): string[] {
  const words = text.trim().replace(/\s+/g, ' ').split(' ');
  const lines: string[] = [];
  let current = '';

  for (const word of words) {
    if (!word) continue;
    if (current.length === 0) {
      current = word;
    } else if (current.length + 1 + word.length <= maxCharsPerLine) {
      current += ` ${word}`;
    } else {
      lines.push(current);
      current = word;
      if (lines.length === maxLines - 1) {
        break;
      }
    }
  }
  if (current && lines.length < maxLines) {
    lines.push(current);
  }
  if (lines.length === 0) {
    return ['TryVibe Fashion Store'];
  }
  const lastIdx = lines.length - 1;
  if (lines[lastIdx].length > maxCharsPerLine) {
    lines[lastIdx] = `${lines[lastIdx].slice(0, Math.max(1, maxCharsPerLine - 1))}…`;
  }
  return lines;
}

function buildFallbackProductTileSvg(width: number, height: number, title: string): Buffer {
  const safeTitle = escapeXml(title.slice(0, 36));
  const svg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
      <defs>
        <linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#F5EDE0" />
          <stop offset="100%" stop-color="#E7D8C0" />
        </linearGradient>
      </defs>
      <rect width="${width}" height="${height}" fill="url(#bg)" />
      <rect x="24" y="24" width="${width - 48}" height="${height - 48}" fill="none" stroke="#B08A4A" stroke-width="2" stroke-opacity="0.55" />
      <text x="${width / 2}" y="${height / 2 - 20}" text-anchor="middle" font-family="Georgia, 'Times New Roman', serif" font-size="64" letter-spacing="10" fill="#1C1410">TRYVIBE</text>
      <text x="${width / 2}" y="${height / 2 + 28}" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="22" letter-spacing="4" fill="#8A672C">ATELIER EDITION</text>
      <text x="${width / 2}" y="${height / 2 + 78}" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="20" fill="#5A4636">${safeTitle}</text>
    </svg>
  `;
  return Buffer.from(svg, 'utf8');
}

/**
 * Renders a crisp 1080x1350 luxury TryVibe promotional poster with:
 * - Espresso & antique brass double border frame
 * - Campaign header + promotional badge pill
 * - Framed product image
 * - Product name, strikethrough original price, prominent sale price, optional voucher box
 * - Genuine ISO/IEC 18004 scannable QR code pointing directly to `targetUrl`
 */
export async function renderPromoPosterPng(
  input: PromoPosterRenderInput,
): Promise<PromoPosterRenderResult> {
  const originalPrice = Math.max(0, Math.round(input.originalPriceVnd));
  const salePrice = Math.max(0, Math.round(input.salePriceVnd));
  const hasDiscount = originalPrice > salePrice && salePrice > 0;
  const discountPct = hasDiscount
    ? Math.max(1, Math.min(99, Math.round(((originalPrice - salePrice) / originalPrice) * 100)))
    : 0;

  const productFrameX = 96;
  const productFrameY = 205;
  const productFrameW = 888;
  const productFrameH = 680;

  // Prepare product image layer (strict Magic Bytes + pixel limit guard to prevent SVG/librsvg & OOM DoS)
  let productLayerBuffer: Buffer;
  if (input.productImageBuffer && input.productImageBuffer.length > 0) {
    const magic = detectMagicBytes(input.productImageBuffer);
    if (magic.valid && magic.kind === 'image') {
      try {
        const meta = await sharp(input.productImageBuffer, {
          limitInputPixels: MAX_SAFE_IMAGE_PIXELS,
        }).metadata();
        assertSafeImagePixelDimensions(meta.width, meta.height);
        productLayerBuffer = await sharp(input.productImageBuffer, {
          limitInputPixels: MAX_SAFE_IMAGE_PIXELS,
        })
          .resize(productFrameW, productFrameH, {
            fit: 'cover',
            position: 'centre',
          })
          .png()
          .toBuffer();
      } catch {
        productLayerBuffer = await sharp(
          buildFallbackProductTileSvg(productFrameW, productFrameH, input.productName),
        )
          .png()
          .toBuffer();
      }
    } else {
      productLayerBuffer = await sharp(
        buildFallbackProductTileSvg(productFrameW, productFrameH, input.productName),
      )
        .png()
        .toBuffer();
    }
  } else {
    productLayerBuffer = await sharp(
      buildFallbackProductTileSvg(productFrameW, productFrameH, input.productName),
    )
      .png()
      .toBuffer();
  }

  // Generate ISO/IEC 18004 QR code
  const qrMatrix = encodeIsoQrMatrix(input.targetUrl);
  const qrSizePx = 224;
  const qrX = POSTER_WIDTH - 96 - qrSizePx - 14;
  const qrY = 934;
  const qrSvg = renderQrSvgPath(qrMatrix, {
    x: qrX,
    y: qrY,
    pixelSize: qrSizePx,
    quietZoneModules: 4,
    darkColor: '#1C1410',
    lightColor: '#FFFFFF',
  });

  const campaignTitleSafe = escapeXml(input.campaignTitle.trim().toUpperCase().slice(0, 48));
  const badgeSafe = escapeXml(
    (input.badgeText.trim() || (discountPct > 0 ? `ƯU ĐÃI -${discountPct}%` : 'LIMITED EDITION'))
      .toUpperCase()
      .slice(0, 26),
  );
  const nameLines = wrapText(input.productName, 26, 2);
  const nameSvg = nameLines
    .map(
      (line, idx) =>
        `<text x="96" y="${966 + idx * 44}" font-family="Georgia, 'Times New Roman', serif" font-size="36" font-weight="700" fill="#1C1410">${escapeXml(line)}</text>`,
    )
    .join('\n');

  const salePriceText = formatVnd(salePrice > 0 ? salePrice : originalPrice);
  const origPriceText = formatVnd(originalPrice);
  const voucherClean = input.voucherCode?.trim().toUpperCase().slice(0, 28) || '';

  const priceBlockY = nameLines.length > 1 ? 1080 : 1052;
  const origPriceSvg = hasDiscount
    ? `
      <text x="96" y="${priceBlockY}" font-family="Arial, Helvetica, sans-serif" font-size="28" fill="#7A6A5B" text-decoration="line-through">${escapeXml(origPriceText)}</text>
      <rect x="${96 + origPriceText.length * 16 + 18}" y="${priceBlockY - 26}" width="86" height="34" rx="17" fill="#8E2B2B" />
      <text x="${96 + origPriceText.length * 16 + 61}" y="${priceBlockY - 3}" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="20" font-weight="700" fill="#FBF7EF">-${discountPct}%</text>
    `
    : '';

  const salePriceY = hasDiscount ? priceBlockY + 58 : priceBlockY + 26;

  const voucherSvg = voucherClean
    ? `
      <g>
        <rect x="96" y="${salePriceY + 28}" width="540" height="58" rx="10" fill="#1C1410" />
        <rect x="100" y="${salePriceY + 32}" width="532" height="50" rx="8" fill="none" stroke="#B08A4A" stroke-width="1.5" stroke-dasharray="6 4" />
        <text x="122" y="${salePriceY + 64}" font-family="Arial, Helvetica, sans-serif" font-size="20" letter-spacing="2" fill="#E6CFA3">MÃ ƯU ĐÃI:</text>
        <text x="272" y="${salePriceY + 65}" font-family="'Courier New', monospace" font-size="26" font-weight="700" letter-spacing="3" fill="#FBF7EF">${escapeXml(voucherClean)}</text>
      </g>
    `
    : `
      <text x="96" y="${salePriceY + 54}" font-family="Arial, Helvetica, sans-serif" font-size="20" letter-spacing="2" fill="#8A672C">TRYVIBE FASHION STORE · SẴN KHO XS–XL · THỬ ĐỒ AI</text>
    `;

  const overlaySvg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="${POSTER_WIDTH}" height="${POSTER_HEIGHT}" viewBox="0 0 ${POSTER_WIDTH} ${POSTER_HEIGHT}">
      <!-- Outer luxury dark border -->
      <rect x="0" y="0" width="${POSTER_WIDTH}" height="${POSTER_HEIGHT}" fill="#1C1410" />
      <!-- Inner warm ivory Atelier canvas -->
      <rect x="28" y="28" width="${POSTER_WIDTH - 56}" height="${POSTER_HEIGHT - 56}" rx="12" fill="#FBF7EF" />
      <!-- Double antique brass accent frame -->
      <rect x="44" y="44" width="${POSTER_WIDTH - 88}" height="${POSTER_HEIGHT - 88}" rx="8" fill="none" stroke="#B08A4A" stroke-width="2.5" />
      <rect x="52" y="52" width="${POSTER_WIDTH - 104}" height="${POSTER_HEIGHT - 104}" rx="6" fill="none" stroke="#B08A4A" stroke-width="1" stroke-opacity="0.55" />

      <!-- Brand & Campaign Header -->
      <text x="96" y="106" font-family="Georgia, 'Times New Roman', serif" font-size="22" letter-spacing="6" fill="#8A672C">TRYVIBE FASHION STORE · HÀ NỘI</text>
      <text x="96" y="158" font-family="Georgia, 'Times New Roman', serif" font-size="38" font-weight="700" letter-spacing="1.5" fill="#1C1410">${campaignTitleSafe}</text>
      <line x1="96" y1="180" x2="${POSTER_WIDTH - 96}" y2="180" stroke="#D8C49E" stroke-width="1.5" />

      <!-- Badge Pill top-right -->
      <rect x="${POSTER_WIDTH - 96 - 270}" y="78" width="270" height="46" rx="23" fill="#1C1410" />
      <rect x="${POSTER_WIDTH - 96 - 266}" y="82" width="262" height="38" rx="19" fill="none" stroke="#B08A4A" stroke-width="1.5" />
      <text x="${POSTER_WIDTH - 96 - 135}" y="108" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="18" font-weight="700" letter-spacing="2" fill="#F3DFB6">${badgeSafe}</text>

      <!-- Product showcase frame border (image composited underneath/on top cleanly) -->
      <rect x="${productFrameX - 4}" y="${productFrameY - 4}" width="${productFrameW + 8}" height="${productFrameH + 8}" fill="#1C1410" fill-opacity="0.06" stroke="#B08A4A" stroke-width="2" />

      <!-- Bottom editorial info panel -->
      ${nameSvg}
      ${origPriceSvg}
      <text x="96" y="${salePriceY}" font-family="Arial, Helvetica, sans-serif" font-size="54" font-weight="800" fill="#8A672C">${escapeXml(salePriceText)}</text>
      ${voucherSvg}

      <!-- QR Code Luxury Frame -->
      <rect x="${qrX - 12}" y="${qrY - 12}" width="${qrSizePx + 24}" height="${qrSizePx + 66}" rx="16" fill="#1C1410" />
      <rect x="${qrX - 8}" y="${qrY - 8}" width="${qrSizePx + 16}" height="${qrSizePx + 58}" rx="13" fill="none" stroke="#B08A4A" stroke-width="1.5" />
      ${qrSvg}
      <text x="${qrX + qrSizePx / 2}" y="${qrY + qrSizePx + 32}" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="16" font-weight="700" letter-spacing="2" fill="#F3DFB6">QUÉT MÃ MUA NGAY</text>

      <!-- Footer -->
      <line x1="96" y1="1256" x2="${POSTER_WIDTH - 96}" y2="1256" stroke="#D8C49E" stroke-width="1" />
      <text x="${POSTER_WIDTH / 2}" y="1286" text-anchor="middle" font-family="Arial, Helvetica, sans-serif" font-size="17" letter-spacing="2.5" fill="#6B5847">TRYVIBE FASHION STORE · LUXURY READY-TO-WEAR</text>
    </svg>
  `;

  // Render background + overlay, then composite product image inside the exact showcase window,
  // and place a crisp thin brass border stroke over the image edge.
  const innerBorderSvg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="${productFrameW}" height="${productFrameH}" viewBox="0 0 ${productFrameW} ${productFrameH}">
      <rect x="1" y="1" width="${productFrameW - 2}" height="${productFrameH - 2}" fill="none" stroke="#B08A4A" stroke-width="2" />
    </svg>
  `;

  const composed = await sharp(Buffer.from(overlaySvg, 'utf8'))
    .composite([
      {
        input: productLayerBuffer,
        left: productFrameX,
        top: productFrameY,
      },
      {
        input: Buffer.from(innerBorderSvg, 'utf8'),
        left: productFrameX,
        top: productFrameY,
      },
    ])
    .png({ compressionLevel: 7 })
    .toBuffer({ resolveWithObject: true });

  return {
    buffer: composed.data,
    width: composed.info.width,
    height: composed.info.height,
    mimeType: 'image/png',
    sizeBytes: composed.data.length,
    qrVersion: qrMatrix.version,
    qrMatrixSize: qrMatrix.size,
  };
}
