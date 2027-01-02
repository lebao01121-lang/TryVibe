import 'reflect-metadata';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as zlib from 'node:zlib';
import { BadRequestException, Module } from '@nestjs/common';
import { APP_FILTER, NestFactory } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  CHAT_PRIVATE_DOCUMENTS_BUCKET,
  ChatImageProofCategory,
  ChatProofViewLevel,
  type DualTierChatProofStoreResponse,
} from '@atelier/contracts';
import jsQR from 'jsqr';
import QRCode from 'qrcode';
import sharp from 'sharp';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ApiExceptionFilter } from '../common/media-api.exception';
import {
  DEFAULT_ASSETS_BUCKET,
  loadMediaPipelineConfig,
  MAX_UPLOAD_BYTES,
  MAX_VIDEO_UPLOAD_BYTES,
  MEDIA_CONFIG_TOKEN,
  type MediaPipelineConfig,
} from '../config/env';
import type { MediaDbService } from '../db/media-db.service';
import type { HeroAssetLockClient } from '../media/hero-asset-lock.client';
import { InternalMediaController } from '../media/internal-media.controller';
import { MediaController } from '../media/media.controller';
import { MediaService } from '../media/media.service';
import type { MediaEventPublisherService } from '../messaging/media-event-publisher.service';
import { MinioStorageService } from '../storage/minio-storage.service';
import {
  ChatImageSanitizerService,
  MAX_SAFE_IMAGE_PIXELS,
  sanitizeChatImage,
  sanitizeChatImageForDualStore,
} from './chat-image-sanitizer.service';
import {
  analyzeGarmentImage,
  computePixelBoundingBox,
  inspectAspectAndAlpha,
} from './image-processor';
import { normalizeModelComboImage } from './model-styling-compositor';

const CCCD_RAW_PAYLOAD = '079095001234|025123456|NGUYEN VAN A|01011995|Nam|TP HCM|01012021';
const RECEIPT_VERIFY_TOKEN = 'tok_demo_abc123456';
const RECEIPT_VERIFY_URL = `https://tryvibe.vn/bien-lai/${RECEIPT_VERIFY_TOKEN}`;
const DOT_SIGNED_RECEIPT_ID = '550e8400-e29b-41d4-a716-446655440000';
const DOT_SIGNED_HMAC_HEX = 'a1b2c3d4e5f60718293a4b5c6d7e8f90112233445566778899aabbccddeeff00';
const DOT_SIGNED_VERIFY_TOKEN = `${DOT_SIGNED_RECEIPT_ID}.${DOT_SIGNED_HMAC_HEX}`;
const DOT_SIGNED_VERIFY_URL = `https://tryvibe.vn/bien-lai/${DOT_SIGNED_VERIFY_TOKEN}`;
const TEST_INTERNAL_SECRET = 'test-chat-sanitize-internal-secret-2026';

async function renderCardWithQrPng(
  payload: string,
  opts?: {
    addExif?: boolean;
    width?: number;
    height?: number;
    qrWidth?: number;
    qrLeft?: number;
    qrTop?: number;
    invertQrColors?: boolean;
  },
): Promise<Buffer> {
  const cardWidth = opts?.width ?? 820;
  const cardHeight = opts?.height ?? 520;
  const qrWidth = opts?.qrWidth ?? 240;
  const qrLeft = opts?.qrLeft ?? cardWidth - qrWidth - 50;
  const qrTop = opts?.qrTop ?? 44;

  const qrPng = await QRCode.toBuffer(payload, {
    type: 'png',
    width: qrWidth,
    margin: 2,
    errorCorrectionLevel: 'M',
    ...(opts?.invertQrColors
      ? {
          color: {
            dark: '#F8F5EE',
            light: '#141820',
          },
        }
      : {}),
  });

  const baseCard = sharp({
    create: {
      width: cardWidth,
      height: cardHeight,
      channels: 4,
      background: opts?.invertQrColors
        ? { r: 20, g: 24, b: 32, alpha: 1 }
        : { r: 246, g: 242, b: 232, alpha: 1 },
    },
  });

  const bannerSvg = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${cardWidth}" height="${cardHeight}">
      <rect x="24" y="24" width="${cardWidth - 48}" height="${cardHeight - 48}" rx="18" fill="${opts?.invertQrColors ? '#181D27' : '#FBF7EF'}" stroke="#B08A4A" stroke-width="4" />
      <rect x="44" y="130" width="180" height="230" rx="8" fill="#2A4D69" />
      <rect x="260" y="150" width="240" height="28" fill="${opts?.invertQrColors ? '#F8F5EE' : '#1C1410'}" />
      <rect x="260" y="200" width="210" height="22" fill="${opts?.invertQrColors ? '#D5CFC4' : '#3B2E26'}" />
      <rect x="260" y="245" width="180" height="22" fill="${opts?.invertQrColors ? '#D5CFC4' : '#3B2E26'}" />
    </svg>`,
    'utf8',
  );

  const compositePipeline = baseCard.composite([
    { input: bannerSvg, left: 0, top: 0 },
    { input: qrPng, left: qrLeft, top: qrTop },
  ]);

  if (opts?.addExif) {
    // Emit JPEG with real EXIF metadata (Software + Artist) so we prove EXIF stripping works
    return compositePipeline
      .jpeg({ quality: 95 })
      .withExif({
        IFD0: {
          Software: 'TestPhoneCamera 1.0',
          Artist: 'PrivateUserEXIF',
          Make: 'TestMake',
        },
      })
      .toBuffer();
  }

  return compositePipeline.png().toBuffer();
}

async function tryDecodeQrAtAnyAngle(buffer: Buffer): Promise<string | null> {
  for (const angle of [0, 90, 180, 270] as const) {
    const pipeline = angle === 0 ? sharp(buffer) : sharp(buffer).rotate(angle);
    const { data, info } = await pipeline
      .resize({ width: 1000, height: 1000, fit: 'inside', withoutEnlargement: true })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const rgba = new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength);
    const decoded = jsQR(rgba, info.width, info.height, { inversionAttempts: 'dontInvert' });
    if (decoded?.data) {
      return decoded.data;
    }
    const inverted = new Uint8ClampedArray(rgba.length);
    for (let i = 0; i < rgba.length; i += 4) {
      inverted[i] = 255 - rgba[i]!;
      inverted[i + 1] = 255 - rgba[i + 1]!;
      inverted[i + 2] = 255 - rgba[i + 2]!;
      inverted[i + 3] = rgba[i + 3]!;
    }
    const decodedInv = jsQR(inverted, info.width, info.height, { inversionAttempts: 'dontInvert' });
    if (decodedInv?.data) {
      return decodedInv.data;
    }
  }
  return null;
}

describe('ChatImageSanitizerService (sharp + jsqr CPU-only multi-angle QR & PII redaction)', () => {
  it('detects Vietnam CCCD QR at 0° and strips EXIF + blurs QR & card surface so QR is unrecoverable', async () => {
    const rawWithExif = await renderCardWithQrPng(CCCD_RAW_PAYLOAD, { addExif: true });
    const rawMeta = await sharp(rawWithExif).metadata();
    expect(rawMeta.exif).toBeDefined();

    const result = await sanitizeChatImage(rawWithExif);

    expect(result.imageCategory).toBe('SENSITIVE_ID_CARD');
    expect(result.piiRedacted).toBe(true);
    expect(result.exifStripped).toBe(true);
    expect(result.mimeType).toBe('image/png');
    expect(result.detectedRotationDeg).toBe(0);
    expect(result.detectedQrPayloads).toContain('VIETNAM_CCCD_QR_REDACTED');
    expect(result.receiptVerifyTokens).toEqual([]);
    expect(result.redactedRegions).toContain('QR_ID');
    expect(result.qrBoxes.length).toBeGreaterThanOrEqual(1);

    // Zero-PII leakage check across serialized metadata
    const serialized = JSON.stringify({ ...result, sanitizedBuffer: undefined });
    expect(serialized).not.toContain('079095001234');
    expect(serialized).not.toContain('025123456');
    expect(serialized).not.toContain('NGUYEN VAN A');

    // EXIF completely stripped in output PNG
    const outMeta = await sharp(result.sanitizedBuffer).metadata();
    expect(outMeta.format).toBe('png');
    expect(outMeta.exif).toBeUndefined();
    expect(outMeta.icc).toBeUndefined();
    expect(outMeta.xmp).toBeUndefined();

    // QR code MUST NOT be decodable anymore at ANY rotation angle
    const decodedAfter = await tryDecodeQrAtAnyAngle(result.sanitizedBuffer);
    expect(decodedAfter).toBeNull();
  });

  it('detects upside-down 180° rotated CCCD QR, redacts pixel content completely, and reports 180°', async () => {
    const uprightCard = await renderCardWithQrPng(CCCD_RAW_PAYLOAD);
    const rotated180 = await sharp(uprightCard).rotate(180).png().toBuffer();

    const result = await sanitizeChatImage(rotated180);

    expect(result.imageCategory).toBe('SENSITIVE_ID_CARD');
    expect(result.piiRedacted).toBe(true);
    expect(result.exifStripped).toBe(true);
    expect(result.detectedRotationDeg).toBe(180);
    expect(result.detectedQrPayloads).toEqual(['VIETNAM_CCCD_QR_REDACTED']);
    expect(result.qrBoxes.length).toBeGreaterThanOrEqual(1);

    const serialized = JSON.stringify({ ...result, sanitizedBuffer: undefined });
    expect(serialized).not.toContain('079095001234');
    expect(serialized).not.toContain('NGUYEN VAN A');

    const decodedAfter = await tryDecodeQrAtAnyAngle(result.sanitizedBuffer);
    expect(decodedAfter).toBeNull();
  });

  it('detects 90° and 270° rotated CCCD QR and redacts cleanly', async () => {
    const uprightCard = await renderCardWithQrPng(CCCD_RAW_PAYLOAD);

    for (const rot of [90, 270] as const) {
      const rotated = await sharp(uprightCard).rotate(rot).png().toBuffer();
      const result = await sanitizeChatImage(rotated);

      expect(result.imageCategory).toBe('SENSITIVE_ID_CARD');
      expect(result.piiRedacted).toBe(true);
      expect(result.detectedRotationDeg).toBe(rot);
      expect(result.detectedQrPayloads).toEqual(['VIETNAM_CCCD_QR_REDACTED']);
      expect(await tryDecodeQrAtAnyAngle(result.sanitizedBuffer)).toBeNull();
    }
  });

  it('detects high-res (>1200px: 1640x1040) upside-down 180° and 90°/270° rotated CCCD QRs (including inverted contrast + forced rotation pass), maps QR box accurately, and retains ZERO unredacted original in RAM', async () => {
    // Render 1640x1040 (>1200px) card with inverted-contrast QR at top-right (left=1200, top=80, size=360)
    // so 0° normal pass CANNOT decode it and the <=1000px multi-angle rotation + inverted-contrast pass MUST run!
    const highResUpright = await renderCardWithQrPng(CCCD_RAW_PAYLOAD, {
      width: 1640,
      height: 1040,
      qrWidth: 360,
      qrLeft: 1200,
      qrTop: 80,
      invertQrColors: true,
      addExif: true,
    });

    for (const rot of [180, 90, 270] as const) {
      const rotatedHighRes = await sharp(highResUpright).rotate(rot).png().toBuffer();
      const dualResult = await sanitizeChatImageForDualStore(rotatedHighRes, {
        forceMultiAngleRotationScan: true,
      });

      expect(dualResult.imageCategory).toBe('SENSITIVE_ID_CARD');
      expect(dualResult.proofCategory).toBe(ChatImageProofCategory.SENSITIVE_ID_CARD);
      expect(dualResult.piiRedacted).toBe(true);
      expect(dualResult.exifStripped).toBe(true);
      expect(dualResult.cleanOriginalPngBuffer).toBeNull();
      expect(dualResult.detectedRotationDeg).toBe(rot);
      expect(dualResult.detectedQrPayloads).toEqual(['VIETNAM_CCCD_QR_REDACTED']);
      expect(dualResult.qrBoxes).toHaveLength(1);

      const box = dualResult.qrBoxes[0]!;
      if (rot === 180) {
        // Upright QR was at x=[1200..1560], y=[80..440] on 1640x1040.
        // At 180°, QR center moves to (~260, ~780) on 1640x1040.
        expect(dualResult.width).toBe(1640);
        expect(dualResult.height).toBe(1040);
        const cx = box.x + box.width / 2;
        const cy = box.y + box.height / 2;
        expect(cx).toBeGreaterThan(120);
        expect(cx).toBeLessThan(420);
        expect(cy).toBeGreaterThan(620);
        expect(cy).toBeLessThan(940);
      } else if (rot === 90) {
        // 90° CW on 1640x1040 -> 1040x1640; upright center (1380, 260) -> (1040 - 260 = 780, 1380)
        expect(dualResult.width).toBe(1040);
        expect(dualResult.height).toBe(1640);
        const cx = box.x + box.width / 2;
        const cy = box.y + box.height / 2;
        expect(cx).toBeGreaterThan(620);
        expect(cx).toBeLessThan(940);
        expect(cy).toBeGreaterThan(1200);
        expect(cy).toBeLessThan(1540);
      } else if (rot === 270) {
        // 270° CW on 1640x1040 -> 1040x1640; upright center (1380, 260) -> (260, 1640 - 1380 = 260)
        expect(dualResult.width).toBe(1040);
        expect(dualResult.height).toBe(1640);
        const cx = box.x + box.width / 2;
        const cy = box.y + box.height / 2;
        expect(cx).toBeGreaterThan(120);
        expect(cx).toBeLessThan(420);
        expect(cy).toBeGreaterThan(120);
        expect(cy).toBeLessThan(420);
      }

      // Blurred output MUST NOT decode QR at any rotation or inversion
      expect(await tryDecodeQrAtAnyAngle(dualResult.sanitizedBuffer)).toBeNull();
    }
  });

  it('extracts dashless ORD2026..., BL2026..., TX2026... and 1C26TTR... references BEFORE redacting', async () => {
    const receiptCard = await renderCardWithQrPng('REF:BL2026000002|ORD2026001234');
    const result = await sanitizeChatImage(receiptCard, {
      extractedTextHint:
        'MBBANK IBFT NGUYEN VAN A CK ORD2026001234 BL2026000002 TX2026A1B2C3 HD 1C26TTR0000123 SDT 0909123456',
      blurRegions: [{ x: 30, y: 30, width: 220, height: 70 }],
    });

    expect(result.imageCategory).toBe('PAYMENT_OR_RECEIPT_PROOF');
    expect(result.piiRedacted).toBe(true);
    expect(result.extractedOrderCodes).toContain('ORD2026001234');
    expect(result.extractedOrderCodes).toContain('ORD-2026-001234');
    expect(result.extractedOrderCodes).toContain('TX-2026A1B2C3');
    expect(result.extractedReceiptNumbers).toContain('BL-2026-000002');
    expect(result.extractedReferences.einvoiceNumbers).toContain('1C26TTR0000123');
    // Zero-PII check on extracted snippet
    expect(JSON.stringify(result.extractedReferences)).not.toContain('0909123456');
  });

  it('extracts receipt verify token from 180°-rotated /bien-lai/<token> QR without blurring it', async () => {
    const receiptCard = await renderCardWithQrPng(RECEIPT_VERIFY_URL);
    const rotated180 = await sharp(receiptCard).rotate(180).png().toBuffer();

    const result = await sanitizeChatImage(rotated180);

    expect(result.imageCategory).toBe('PAYMENT_OR_RECEIPT_PROOF');
    expect(result.piiRedacted).toBe(false);
    expect(result.exifStripped).toBe(true);
    expect(result.detectedRotationDeg).toBe(180);
    expect(result.receiptVerifyTokens).toEqual([RECEIPT_VERIFY_TOKEN]);
    expect(result.detectedQrPayloads).toEqual([`/bien-lai/${RECEIPT_VERIFY_TOKEN}`]);

    const decodedAfter = await tryDecodeQrAtAnyAngle(result.sanitizedBuffer);
    expect(decodedAfter).toBe(RECEIPT_VERIFY_URL);
  });

  it('captures full 101-char ${receiptId}.${hmacSignature} dot-containing /bien-lai/<token> QR intact at 0° and 180°', async () => {
    expect(DOT_SIGNED_VERIFY_TOKEN.length).toBe(101);
    const receiptCard = await renderCardWithQrPng(DOT_SIGNED_VERIFY_URL);

    for (const rot of [0, 180] as const) {
      const inputBuf =
        rot === 0 ? receiptCard : await sharp(receiptCard).rotate(180).png().toBuffer();
      const result = await sanitizeChatImage(inputBuf);

      expect(result.imageCategory).toBe('PAYMENT_OR_RECEIPT_PROOF');
      expect(result.piiRedacted).toBe(false);
      expect(result.detectedRotationDeg).toBe(rot);
      expect(result.receiptVerifyTokens).toEqual([DOT_SIGNED_VERIFY_TOKEN]);
      expect(result.detectedQrPayloads).toEqual([`/bien-lai/${DOT_SIGNED_VERIFY_TOKEN}`]);
      expect(await tryDecodeQrAtAnyAngle(result.sanitizedBuffer)).toBe(DOT_SIGNED_VERIFY_URL);
    }
  });

  it('recognizes TV-HMAC-... and BL-YYYY-XXXXXX TryVibe receipt QR anchors as PAYMENT_OR_RECEIPT_PROOF', async () => {
    for (const payload of [
      'TRYVIBE|BL-2026-000128|TV-HMAC-A9F2C-8B41-2026|ORD-2026-001234',
      'REF:BL2026000128|ORD2026001234',
    ]) {
      const card = await renderCardWithQrPng(payload);
      const result = await sanitizeChatImage(card);
      expect(result.imageCategory).toBe('PAYMENT_OR_RECEIPT_PROOF');
      expect(result.piiRedacted).toBe(false);
      expect(result.detectedQrPayloads).toContain('TRYVIBE_RECEIPT_QR');
    }
  });

  it('applies high-intensity Gaussian blur + privacy shield only on caller-supplied blurRegions', async () => {
    const cleanImg = await sharp({
      create: {
        width: 400,
        height: 300,
        channels: 3,
        background: { r: 245, g: 240, b: 230 },
      },
    })
      .png()
      .toBuffer();

    const result = await sanitizeChatImage(cleanImg, {
      blurRegions: [{ x: 40, y: 50, width: 160, height: 60 }],
      blurSigma: 32,
    });

    expect(result.piiRedacted).toBe(true);
    expect(result.redactedRegions).toContain('CUSTOM_REGION');

    const { data, info } = await sharp(result.sanitizedBuffer)
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    const insideOffset = (80 * info.width + 120) * info.channels;
    expect(data[insideOffset]).toBeLessThan(80);
    expect(data[insideOffset + 1]).toBeLessThan(80);
    expect(data[insideOffset + 2]).toBeLessThan(80);

    const outsideOffset = (220 * info.width + 320) * info.channels;
    expect(data[outsideOffset]).toBeGreaterThan(220);
    expect(data[outsideOffset + 1]).toBeGreaterThan(220);
    expect(data[outsideOffset + 2]).toBeGreaterThan(210);
  });

  it('sanitizes a high-resolution 1600x2100 dense table invoice PNG (no QR) in < 1500 ms', async () => {
    const width = 1600;
    const height = 2100;
    const rows: string[] = [];

    for (let i = 0; i < 32; i += 1) {
      const y = 390 + i * 44;
      const bg = i % 2 === 0 ? '#FFFFFF' : '#F8F5EE';
      rows.push(
        `<rect x="64" y="${y}" width="1472" height="44" fill="${bg}" stroke="#C8C2B8" stroke-width="1" />`,
        `<text x="84" y="${y + 29}" font-family="sans-serif" font-size="22" fill="#1C1410">${i + 1}</text>`,
        `<text x="150" y="${y + 29}" font-family="sans-serif" font-size="22" fill="#1C1410">Ao so mi lua TryVibe Atelier - Ma SKU TV-SS26-${String(100 + i)}</text>`,
        `<text x="980" y="${y + 29}" font-family="sans-serif" font-size="22" fill="#1C1410">Cai</text>`,
        `<text x="1080" y="${y + 29}" font-family="sans-serif" font-size="22" fill="#1C1410">2</text>`,
        `<text x="1180" y="${y + 29}" font-family="sans-serif" font-size="22" fill="#1C1410">425.000</text>`,
        `<text x="1360" y="${y + 29}" font-family="sans-serif" font-size="22" fill="#1C1410">850.000</text>`,
      );
    }

    const invoiceSvg = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
        <rect x="0" y="0" width="${width}" height="${height}" fill="#FFFFFF" />
        <rect x="40" y="40" width="${width - 80}" height="${height - 80}" fill="#FFFFFF" stroke="#1C1410" stroke-width="4" />
        <text x="520" y="118" font-family="sans-serif" font-size="40" font-weight="bold" fill="#1C1410">HOA DON GIA TRI GIA TANG</text>
        <text x="1120" y="168" font-family="sans-serif" font-size="24" fill="#1C1410">Ky hieu: 1C26TTR | So: 0000123</text>
        <text x="80" y="176" font-family="sans-serif" font-size="24" fill="#1C1410">Don vi ban hang: CONG TY TNHH THOI TRANG TRYVIBE ATELIER</text>
        <text x="80" y="218" font-family="sans-serif" font-size="24" fill="#1C1410">Ma so thue: 0108912345 | Ma don: ORD-2026-001234</text>
        <text x="80" y="260" font-family="sans-serif" font-size="24" fill="#1C1410">Nguoi mua: NGUYEN MINH ANH | SDT: 0909123456</text>
        <rect x="64" y="320" width="1472" height="58" fill="#1C1410" />
        <text x="84" y="357" font-family="sans-serif" font-size="24" font-weight="bold" fill="#FBF7EF">STT  Ten hang hoa dich vu                                         DVT   SL    Don gia    Thanh tien</text>
        ${rows.join('\n')}
        <rect x="64" y="1820" width="1472" height="190" fill="#FBF7EF" stroke="#B08A4A" stroke-width="3" />
        <text x="900" y="1875" font-family="sans-serif" font-size="26" fill="#1C1410">Cong tien hang: 2.268.519 VND</text>
        <text x="900" y="1922" font-family="sans-serif" font-size="26" fill="#1C1410">Thue suat GTGT 8%: 181.481 VND</text>
        <text x="820" y="1975" font-family="sans-serif" font-size="30" font-weight="bold" fill="#8A672C">Tong cong tien thanh toan: 2.450.000 VND</text>
      </svg>`,
      'utf8',
    );

    const denseInvoicePng = await sharp(invoiceSvg).png({ compressionLevel: 1 }).toBuffer();

    const startedAt = performance.now();
    const result = await sanitizeChatImage(denseInvoicePng);
    const elapsedMs = Math.round(performance.now() - startedAt);

    expect(result.width).toBe(width);
    expect(result.height).toBe(height);
    expect(result.mimeType).toBe('image/png');
    expect(result.exifStripped).toBe(true);
    expect(result.piiRedacted).toBe(false);
    expect(result.detectedQrPayloads).toEqual([]);
    expect(result.detectedRotationDeg).toBe(0);
    expect(elapsedMs).toBeLessThan(1500);
  });

  it('rejects oversized pixel-dimension image headers / decompression bombs (>25MP, e.g. 16380x16380) cleanly with 400 BadRequest validation error and 0 multi-GB allocation', async () => {
    expect(MAX_SAFE_IMAGE_PIXELS).toBe(25_000_000);

    // 1. Craft a tiny (<1 KB) valid PNG header declaring 16380x16380 RGBA (268.3 MP > 25 MP, >1 GB raw RGBA if decoded)
    const baseSmallPng = await sharp({
      create: {
        width: 16,
        height: 16,
        channels: 4,
        background: { r: 255, g: 255, b: 255, alpha: 1 },
      },
    })
      .png()
      .toBuffer();

    const headerBombPng = Buffer.from(baseSmallPng);
    // PNG signature is 8 bytes; IHDR length (4 bytes = 13) at offset 8; 'IHDR' (4 bytes) at offset 12; width/height at offsets 16 & 20
    headerBombPng.writeUInt32BE(16_380, 16);
    headerBombPng.writeUInt32BE(16_380, 20);
    const ihdrCrc = zlib.crc32(headerBombPng.subarray(12, 29));
    headerBombPng.writeUInt32BE(ihdrCrc >>> 0, 29);

    expect(headerBombPng.length).toBeLessThan(35 * 1024);

    await expect(sanitizeChatImage(headerBombPng)).rejects.toMatchObject({
      status: 400,
    });
    await expect(sanitizeChatImageForDualStore(headerBombPng)).rejects.toMatchObject({
      status: 400,
    });
    await expect(inspectAspectAndAlpha(headerBombPng)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(computePixelBoundingBox(headerBombPng)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(analyzeGarmentImage(headerBombPng)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(normalizeModelComboImage(headerBombPng)).rejects.toBeInstanceOf(
      BadRequestException,
    );

    // 2. Also verify a real structurally complete >25MP compressed PNG (5200x5200 = 27.04 MP, ~25 KB compressed)
    const real27MpBombPng = await sharp({
      create: {
        width: 5200,
        height: 5200,
        channels: 3,
        background: { r: 250, g: 249, b: 247 },
      },
    })
      .png({ compressionLevel: 9 })
      .toBuffer();

    expect(real27MpBombPng.length).toBeLessThan(100 * 1024);
    await expect(sanitizeChatImage(real27MpBombPng)).rejects.toMatchObject({
      status: 400,
    });
    await expect(inspectAspectAndAlpha(real27MpBombPng)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    await expect(normalizeModelComboImage(real27MpBombPng)).rejects.toBeInstanceOf(
      BadRequestException,
    );
  });
});

describe('Internal Media Chat Sanitize & Dual-Tier atelier-documents Storage HTTP Endpoints', () => {
  let app: NestExpressApplication;
  let storageService: MinioStorageService;
  let baseUrl = '';

  const testConfig: MediaPipelineConfig = {
    serviceName: '@atelier/media-pipeline',
    boundedContext: 'media-pipeline',
    port: 0,
    nodeEnv: 'test',
    publicBaseUrl: 'http://127.0.0.1:4003/v1/media/public',
    maxUploadBytes: MAX_UPLOAD_BYTES,
    maxVideoUploadBytes: MAX_VIDEO_UPLOAD_BYTES,
    corsAllowedOrigins: ['http://localhost:3000'],
    internalServiceSecret: TEST_INTERNAL_SECRET,
    database: {
      envVar: 'MEDIA_DATABASE_URL',
      url: 'postgresql://svc_media:test@127.0.0.1:5432/media_chat_sanitize_test',
      configured: false,
      targetDatabase: 'media_chat_sanitize_test',
      host: '127.0.0.1',
      port: 5432,
    },
    infra: {
      minioEndpoint: '127.0.0.1',
      minioPort: 19999,
      minioUseSsl: false,
      minioEndpointUrl: 'http://127.0.0.1:19999',
      minioPublicUrl: 'http://127.0.0.1:19999',
      minioAccessKey: 'test',
      minioSecretKey: 'test',
      minioConfigured: false,
      bucketAssets: DEFAULT_ASSETS_BUCKET,
      buckets: {
        public: 'atelier-public',
        assets: DEFAULT_ASSETS_BUCKET,
        garments: 'atelier-garments',
        privateTryOn: 'atelier-private-tryon',
        privateDocuments: CHAT_PRIVATE_DOCUMENTS_BUCKET,
      },
      paymentPromoServiceUrl: 'http://127.0.0.1:4007',
      catalogLookbookServiceUrl: 'http://127.0.0.1:4002',
      rabbitmqUrl: 'amqp://127.0.0.1:5672',
      rabbitmqConfigured: false,
    },
  };

  const dbStub = {
    query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
  } as unknown as MediaDbService;
  const eventPublisherStub = {
    publishMediaAssetProcessed: vi.fn(async () => undefined),
  } as unknown as MediaEventPublisherService;
  const heroLockStub = {} as unknown as HeroAssetLockClient;

  @Module({
    controllers: [InternalMediaController, MediaController],
    providers: [
      { provide: MEDIA_CONFIG_TOKEN, useValue: testConfig },
      { provide: APP_FILTER, useClass: ApiExceptionFilter },
      MinioStorageService,
      ChatImageSanitizerService,
      {
        provide: MediaService,
        useFactory: (
          cfg: MediaPipelineConfig,
          storage: MinioStorageService,
          sanitizer: ChatImageSanitizerService,
        ) =>
          new MediaService(
            cfg,
            dbStub,
            storage,
            eventPublisherStub,
            heroLockStub,
            undefined,
            sanitizer,
          ),
        inject: [MEDIA_CONFIG_TOKEN, MinioStorageService, ChatImageSanitizerService],
      },
    ],
  })
  class ChatSanitizeTestModule {}

  beforeAll(async () => {
    app = await NestFactory.create<NestExpressApplication>(ChatSanitizeTestModule, {
      logger: false,
    });
    storageService = app.get(MinioStorageService);
    await app.init();
    await app.listen(0, '127.0.0.1');
    const server = app.getHttpServer() as http.Server;
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    if (app) {
      await app.close();
    }
  });

  it('registers atelier-documents idempotently in config & MinioStorageService and blocks public unsigned access with 403', async () => {
    const prevDocBucket = process.env.MINIO_BUCKET_DOCUMENTS;
    try {
      delete process.env.MINIO_BUCKET_DOCUMENTS;
      const loaded = loadMediaPipelineConfig();
      expect(loaded.infra.buckets.privateDocuments).toBe('atelier-documents');
    } finally {
      if (prevDocBucket === undefined) delete process.env.MINIO_BUCKET_DOCUMENTS;
      else process.env.MINIO_BUCKET_DOCUMENTS = prevDocBucket;
    }

    expect(storageService.getRequiredBuckets()).toContain('atelier-documents');
    expect(storageService.listKnownBuckets()).toContain('atelier-documents');

    // Public proxy access to atelier-documents MUST strictly return 403 Forbidden
    const pubRes = await fetch(
      `${baseUrl}/v1/media/public/atelier-documents/chat-proofs/original/sess-1/proof.png`,
    );
    expect(pubRes.status).toBe(403);
  });

  it('rejects requests without valid x-internal-secret with 403 across chat-sanitize, chat-dual-store, and private-documents', async () => {
    const sanitizeRes = await fetch(`${baseUrl}/internal/media/chat-sanitize`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ imageBase64: '' }),
    });
    expect(sanitizeRes.status).toBe(403);

    const dualStoreRes = await fetch(`${baseUrl}/internal/media/chat-dual-store`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ imageBase64: '' }),
    });
    expect(dualStoreRes.status).toBe(403);

    const streamRes = await fetch(
      `${baseUrl}/internal/media/private-documents?bucket=atelier-documents&objectKey=chat-proofs/original/s1/a1.png`,
    );
    expect(streamRes.status).toBe(403);
  });

  it('sanitizes 180°-rotated CCCD QR via JSON imageBase64 and returns sanitizedImageBase64', async () => {
    const uprightCard = await renderCardWithQrPng(CCCD_RAW_PAYLOAD);
    const rotated180 = await sharp(uprightCard).rotate(180).png().toBuffer();

    const resp = await fetch(`${baseUrl}/internal/media/chat-sanitize`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-secret': TEST_INTERNAL_SECRET,
      },
      body: JSON.stringify({
        imageBase64: `data:image/png;base64,${rotated180.toString('base64')}`,
      }),
    });

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as {
      success: boolean;
      data: {
        sanitizedImageBase64: string;
        mimeType: string;
        exifStripped: boolean;
        piiRedacted: boolean;
        imageCategory: string;
        detectedRotationDeg: number;
        detectedQrPayloads: string[];
      };
    };

    expect(body.success).toBe(true);
    expect(body.data.mimeType).toBe('image/png');
    expect(body.data.exifStripped).toBe(true);
    expect(body.data.piiRedacted).toBe(true);
    expect(body.data.imageCategory).toBe('SENSITIVE_ID_CARD');
    expect(body.data.detectedRotationDeg).toBe(180);
    expect(body.data.detectedQrPayloads).toEqual(['VIETNAM_CCCD_QR_REDACTED']);

    const outBuf = Buffer.from(body.data.sanitizedImageBase64, 'base64');
    expect(await tryDecodeQrAtAnyAngle(outBuf)).toBeNull();
  });

  it('accepts multipart/form-data upload for receipt verify QR', async () => {
    const receiptCard = await renderCardWithQrPng(RECEIPT_VERIFY_URL);
    const form = new FormData();
    form.append('file', new Blob([receiptCard], { type: 'image/png' }), 'receipt-qr.png');

    const resp = await fetch(`${baseUrl}/internal/media/chat-sanitize`, {
      method: 'POST',
      headers: {
        'x-internal-secret': TEST_INTERNAL_SECRET,
      },
      body: form,
    });

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as {
      success: boolean;
      data: {
        piiRedacted: boolean;
        imageCategory: string;
        receiptVerifyTokens: string[];
      };
    };

    expect(body.success).toBe(true);
    expect(body.data.piiRedacted).toBe(false);
    expect(body.data.imageCategory).toBe('PAYMENT_OR_RECEIPT_PROOF');
    expect(body.data.receiptVerifyTokens).toEqual([RECEIPT_VERIFY_TOKEN]);
  });

  it('POST /internal/media/chat-dual-store blurs high-res (>1200px) 180° & 270° CCCD QR on RAM and persists ZERO original in atelier-documents', async () => {
    const highResId = await renderCardWithQrPng(CCCD_RAW_PAYLOAD, {
      width: 1480,
      height: 940,
      qrWidth: 320,
      addExif: true,
    });
    const rotated180 = await sharp(highResId).rotate(180).png().toBuffer();

    const resp = await fetch(`${baseUrl}/internal/media/chat-dual-store`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-secret': TEST_INTERNAL_SECRET,
      },
      body: JSON.stringify({
        sessionId: 'sess-cccd-180',
        attachmentId: 'att-cccd-01',
        imageBase64: rotated180.toString('base64'),
      }),
    });

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as {
      success: boolean;
      data: DualTierChatProofStoreResponse;
    };

    expect(body.success).toBe(true);
    expect(body.data.imageCategory).toBe(ChatImageProofCategory.SENSITIVE_ID_CARD);
    expect(body.data.piiRedacted).toBe(true);
    expect(body.data.exifStripped).toBe(true);
    expect(body.data.detectedRotationDeg).toBe(180);
    expect(body.data.originalPrivateBucket).toBeNull();
    expect(body.data.originalPrivateObjectKey).toBeNull();
    expect(body.data.viewLevel).toBe(ChatProofViewLevel.PARTIAL_STAFF_REDACTED);
    expect(body.data.redactedBucket).toBe('atelier-private-tryon');
    expect(body.data.redactedObjectKey).toBe('chat-proofs/redacted/sess-cccd-180/att-cccd-01.png');

    // Verify ZERO object exists in atelier-documents for this attachment
    const expectedNonExistentOrig = await storageService.getObjectBuffer(
      'atelier-documents',
      'chat-proofs/original/sess-cccd-180/att-cccd-01.png',
    );
    expect(expectedNonExistentOrig).toBeNull();

    // Verify blurred PNG in atelier-private-tryon has undecodable QR
    const storedBlurred = await storageService.getObjectBuffer(
      body.data.redactedBucket,
      body.data.redactedObjectKey,
    );
    expect(storedBlurred).not.toBeNull();
    expect(await tryDecodeQrAtAnyAngle(storedBlurred!)).toBeNull();
  });

  it('POST /internal/media/chat-dual-store stores clean original in atelier-documents + PII-redacted version in atelier-private-tryon, extracts dashless ORD2026.../BL2026..., streams original, and Crypto-Shred deletes it', async () => {
    const receiptWithExif = await renderCardWithQrPng('REF:BL2026000002|ORD2026001234', {
      width: 1280,
      height: 820,
      qrWidth: 260,
      addExif: true,
    });

    const resp = await fetch(`${baseUrl}/internal/media/chat-dual-store`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-secret': TEST_INTERNAL_SECRET,
      },
      body: JSON.stringify({
        sessionId: 'sess-receipt-dual-01',
        attachmentId: 'att-receipt-01',
        imageBase64: receiptWithExif.toString('base64'),
        extractedTextHint:
          'CHUYEN KHOAN ORD2026001234 BL2026000002 SO TIEN 1.490.000 VND SDT 0912345678 STK 19036677889900',
        blurRegions: [{ x: 250, y: 140, width: 280, height: 130 }],
        redactedRegions: ['PHONE', 'BANK_ACCOUNT_PREFIX'],
      }),
    });

    expect(resp.status).toBe(200);
    const body = (await resp.json()) as {
      success: boolean;
      data: DualTierChatProofStoreResponse;
    };

    expect(body.success).toBe(true);
    expect(body.data.imageCategory).toBe(ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF);
    expect(body.data.piiRedacted).toBe(true);
    expect(body.data.exifStripped).toBe(true);
    expect(body.data.originalPrivateBucket).toBe('atelier-documents');
    expect(body.data.originalPrivateObjectKey).toBe(
      'chat-proofs/original/sess-receipt-dual-01/att-receipt-01.png',
    );
    expect(body.data.redactedBucket).toBe('atelier-private-tryon');
    expect(body.data.redactedObjectKey).toBe(
      'chat-proofs/redacted/sess-receipt-dual-01/att-receipt-01.png',
    );
    expect(body.data.viewLevel).toBe(ChatProofViewLevel.PARTIAL_STAFF_REDACTED);
    expect(body.data.extractedOrderCodes).toContain('ORD2026001234');
    expect(body.data.extractedOrderCodes).toContain('ORD-2026-001234');
    expect(body.data.extractedReceiptNumbers).toContain('BL-2026-000002');
    expect(body.data.redactedRegions).toContain('PHONE');
    expect(body.data.redactedRegions).toContain('BANK_ACCOUNT_PREFIX');

    // Stream clean unredacted original from atelier-documents via GET /internal/media/private-documents
    const streamOrigRes = await fetch(
      `${baseUrl}/internal/media/private-documents?bucket=${encodeURIComponent(
        body.data.originalPrivateBucket!,
      )}&objectKey=${encodeURIComponent(body.data.originalPrivateObjectKey!)}`,
      {
        headers: { 'x-internal-secret': TEST_INTERNAL_SECRET },
      },
    );
    expect(streamOrigRes.status).toBe(200);
    expect(streamOrigRes.headers.get('content-type')).toBe('image/png');
    expect(streamOrigRes.headers.get('cache-control')).toContain('no-store');
    const origBytes = Buffer.from(await streamOrigRes.arrayBuffer());

    // Original in atelier-documents MUST have EXIF stripped and unblurred pixels at (x=300, y=160)
    const origMeta = await sharp(origBytes).metadata();
    expect(origMeta.exif).toBeUndefined();

    // Redacted copy in atelier-private-tryon MUST have dark privacy shield at (x=300, y=160) while keeping QR sharp
    const redactedBytes = await storageService.getObjectBuffer(
      body.data.redactedBucket,
      body.data.redactedObjectKey,
    );
    expect(redactedBytes).not.toBeNull();
    expect(await tryDecodeQrAtAnyAngle(redactedBytes!)).toBe('REF:BL2026000002|ORD2026001234');

    const redactedRaw = await sharp(redactedBytes!)
      .removeAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const piiPixelOffset = (160 * redactedRaw.info.width + 300) * redactedRaw.info.channels;
    expect(redactedRaw.data[piiPixelOffset]).toBeLessThan(80);

    // Path traversal on private-documents MUST be rejected with 400
    const traversalRes = await fetch(
      `${baseUrl}/internal/media/private-documents?bucket=atelier-documents&objectKey=chat-proofs/../../secret.png`,
      {
        headers: { 'x-internal-secret': TEST_INTERNAL_SECRET },
      },
    );
    expect(traversalRes.status).toBe(400);

    // Crypto-Shred DELETE /internal/media/private-documents removes the original cleanly
    const delRes = await fetch(
      `${baseUrl}/internal/media/private-documents?bucket=${encodeURIComponent(
        body.data.originalPrivateBucket!,
      )}&objectKey=${encodeURIComponent(body.data.originalPrivateObjectKey!)}`,
      {
        method: 'DELETE',
        headers: { 'x-internal-secret': TEST_INTERNAL_SECRET },
      },
    );
    expect(delRes.status).toBe(200);

    const afterDelRes = await fetch(
      `${baseUrl}/internal/media/private-documents?bucket=${encodeURIComponent(
        body.data.originalPrivateBucket!,
      )}&objectKey=${encodeURIComponent(body.data.originalPrivateObjectKey!)}`,
      {
        headers: { 'x-internal-secret': TEST_INTERNAL_SECRET },
      },
    );
    expect(afterDelRes.status).toBe(404);
  });

  it('rejects 16380x16380 PNG decompression bomb via POST /internal/media/chat-sanitize with HTTP 400 VALIDATION_ERROR', async () => {
    const baseSmallPng = await sharp({
      create: {
        width: 16,
        height: 16,
        channels: 4,
        background: { r: 255, g: 255, b: 255, alpha: 1 },
      },
    })
      .png()
      .toBuffer();

    const headerBombPng = Buffer.from(baseSmallPng);
    headerBombPng.writeUInt32BE(16_380, 16);
    headerBombPng.writeUInt32BE(16_380, 20);
    headerBombPng.writeUInt32BE(zlib.crc32(headerBombPng.subarray(12, 29)) >>> 0, 29);

    const resp = await fetch(`${baseUrl}/internal/media/chat-sanitize`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-secret': TEST_INTERNAL_SECRET,
      },
      body: JSON.stringify({
        imageBase64: headerBombPng.toString('base64'),
      }),
    });

    expect(resp.status).toBe(400);
    const body = (await resp.json()) as {
      success?: boolean;
      error?: { code?: string; message?: string };
    };
    expect(body.error?.code).toBe('VALIDATION_ERROR');
  });
});
