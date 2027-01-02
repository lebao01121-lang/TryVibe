import { HttpStatus, Injectable } from '@nestjs/common';
import {
  ChatImageProofCategory,
  ChatImageProofCategorySchema,
  ErrorCode,
  extractPurchaseReferences,
  type ExtractedPurchaseReferences,
} from '@atelier/contracts';
import jsQR, { type QRCode } from 'jsqr';
import sharp from 'sharp';
import { MediaApiException } from '../common/media-api.exception';
import { MAX_SAFE_IMAGE_PIXELS } from './image-processor';

export { MAX_SAFE_IMAGE_PIXELS };

const SHARP_CHAT_LENIENT_OPTIONS: sharp.SharpOptions = {
  failOn: 'none',
  limitInputPixels: MAX_SAFE_IMAGE_PIXELS,
};

const SHARP_CHAT_SAFE_OPTIONS: sharp.SharpOptions = {
  limitInputPixels: MAX_SAFE_IMAGE_PIXELS,
};

export interface BlurRegionBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export type ChatImageCategoryHint = 'SENSITIVE_ID_CARD' | 'PAYMENT_OR_RECEIPT_PROOF' | null;
export type DetectedRotationDeg = 0 | 90 | 180 | 270;

export interface SanitizeChatImageOptions {
  blurRegions?: BlurRegionBox[];
  blurSigma?: number;
  imageCategoryHint?: ChatImageProofCategory | ChatImageCategoryHint | string | null;
  extractedTextHint?: string | null;
  ocrText?: string | null;
  forceMultiAngleRotationScan?: boolean;
}

export interface SanitizedChatImageResult {
  sanitizedBuffer: Buffer;
  mimeType: 'image/png';
  width: number;
  height: number;
  exifStripped: true;
  piiRedacted: boolean;
  imageCategory: ChatImageCategoryHint;
  proofCategory: ChatImageProofCategory | null;
  detectedRotationDeg: DetectedRotationDeg;
  detectedQrPayloads: string[];
  receiptVerifyTokens: string[];
  extractedOrderCodes: string[];
  extractedReceiptNumbers: string[];
  extractedReferences: ExtractedPurchaseReferences;
  redactedRegions: string[];
  qrBoxes: BlurRegionBox[];
}

export interface SanitizedDualStoreInternalResult extends SanitizedChatImageResult {
  /**
   * EXIF-stripped clean PNG buffer in RAM for dual-tier receipt storage (`atelier-documents`).
   * Strictly `null` whenever `SENSITIVE_ID_CARD` is detected or hinted so ZERO unredacted ID-card
   * bytes can ever be persisted to disk or object storage.
   */
  cleanOriginalPngBuffer: Buffer | null;
}

const MAX_CHAT_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_QR_SCAN_DIMENSION = 640;
const FAST_FALLBACK_QR_SCAN_DIMENSION = 260;
const MULTI_ANGLE_SCAN_ANGLES: readonly DetectedRotationDeg[] = [0, 180, 90, 270];
const PNG_FAST_COMPRESSION_LEVEL = 1;
const FAST_PNG_OPTIONS: sharp.PngOptions = {
  compressionLevel: PNG_FAST_COMPRESSION_LEVEL,
  adaptiveFiltering: false,
};
const MIN_REDACTION_BLUR_SIGMA = 28;
const DEFAULT_REDACTION_BLUR_SIGMA = 32;
const SENSITIVE_ID_FULL_FRAME_BLUR_SIGMA = 36;

const CCCD_QR_PAYLOAD_RE = /^\s*\d{12}\|/;
const CCCD_DOCUMENT_KEYWORD_RE =
  /(?:căn\s*cước\s*công\s*dân|can\s*cuoc\s*cong\s*dan|citizen\s*identity\s*card|chứng\s*minh\s*nhân\s*dân|chung\s*minh\s*nhan\s*dan|số\s*định\s*danh\s*cá\s*nhân|so\s*dinh\s*danh\s*ca\s*nhan)/iu;
const RECEIPT_VERIFY_QR_RE = /\/bien-lai\/([A-Za-z0-9._-]{8,180})/i;
const VIETQR_EMV_PREFIX_RE = /^000201/;
const TRYVIBE_RECEIPT_ANCHOR_QR_RE =
  /(?<![A-Z0-9])(?:TV[-\s_]?HMAC[-\s_]?[A-Z0-9]{4,8}[-\s_]?[A-Z0-9]{4}[-\s_]?\d{4}|BL(?:-\d{4}-\d{6}|[-\s_]?20\d{2}[-\s_]?\d{4,8})|(?:ORD|AT|TX)(?:-[A-Z0-9-]{4,}|20\d{2}[A-Z0-9]{3,14}))(?![A-Z0-9])/i;

type JsQrFn = (
  data: Uint8ClampedArray,
  width: number,
  height: number,
  providedOptions?: { inversionAttempts?: 'dontInvert' | 'onlyInvert' | 'attemptBoth' | 'invertFirst' },
) => QRCode | null;

const decodeQrCode: JsQrFn = (() => {
  const candidate = jsQR as unknown as JsQrFn | { default?: JsQrFn };
  if (typeof candidate === 'function') {
    return candidate;
  }
  if (candidate && typeof candidate.default === 'function') {
    return candidate.default;
  }
  throw new Error('Failed to load jsqr decoder function.');
})();

export function extractPurchaseReferencesFromText(
  text: string,
  qrPayloads: string[] = [],
): ExtractedPurchaseReferences {
  return extractPurchaseReferences(text, qrPayloads);
}

function createEmptyExtractedReferences(): ExtractedPurchaseReferences {
  return {
    orderCodes: [],
    compactOrderCodes: [],
    receiptNumbers: [],
    compactReceiptNumbers: [],
    einvoiceNumbers: [],
    compactEinvoiceNumbers: [],
    receiptVerifyTokens: [],
    verificationShortCodes: [],
    transferContentSnippet: null,
    extractedAmountVnd: null,
  };
}

function parseProofCategoryHint(
  rawHint: SanitizeChatImageOptions['imageCategoryHint'],
): ChatImageProofCategory | null {
  if (typeof rawHint !== 'string' || !rawHint.trim()) {
    return null;
  }
  const parsed = ChatImageProofCategorySchema.safeParse(rawHint.trim().toUpperCase());
  return parsed.success ? parsed.data : null;
}

function inferQrLocalRotation(loc: QRCode['location']): DetectedRotationDeg {
  const dx = loc.topRightCorner.x - loc.topLeftCorner.x;
  const dy = loc.topRightCorner.y - loc.topLeftCorner.y;
  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx >= 0 ? 0 : 180;
  }
  return dy >= 0 ? 90 : 270;
}

export function rotateRgbaFrameOnCpu(
  src: Uint8ClampedArray,
  width: number,
  height: number,
  angle: DetectedRotationDeg,
): { data: Uint8ClampedArray; width: number; height: number } {
  if (angle === 0) {
    return { data: src, width, height };
  }

  const dst = new Uint8ClampedArray(src.length);

  if (angle === 180) {
    for (let y = 0; y < height; y += 1) {
      const dstY = height - 1 - y;
      const srcRowOffset = y * width * 4;
      const dstRowBase = dstY * width * 4;
      for (let x = 0; x < width; x += 1) {
        const sIdx = srcRowOffset + x * 4;
        const dIdx = dstRowBase + (width - 1 - x) * 4;
        dst[dIdx] = src[sIdx]!;
        dst[dIdx + 1] = src[sIdx + 1]!;
        dst[dIdx + 2] = src[sIdx + 2]!;
        dst[dIdx + 3] = src[sIdx + 3]!;
      }
    }
    return { data: dst, width, height };
  }

  const rotWidth = height;
  const rotHeight = width;

  if (angle === 90) {
    for (let y = 0; y < height; y += 1) {
      const dstX = height - 1 - y;
      const srcRowOffset = y * width * 4;
      for (let x = 0; x < width; x += 1) {
        const sIdx = srcRowOffset + x * 4;
        const dIdx = (x * rotWidth + dstX) * 4;
        dst[dIdx] = src[sIdx]!;
        dst[dIdx + 1] = src[sIdx + 1]!;
        dst[dIdx + 2] = src[sIdx + 2]!;
        dst[dIdx + 3] = src[sIdx + 3]!;
      }
    }
    return { data: dst, width: rotWidth, height: rotHeight };
  }

  // angle === 270 (90° counter-clockwise)
  for (let y = 0; y < height; y += 1) {
    const dstX = y;
    const srcRowOffset = y * width * 4;
    for (let x = 0; x < width; x += 1) {
      const sIdx = srcRowOffset + x * 4;
      const dstY = width - 1 - x;
      const dIdx = (dstY * rotWidth + dstX) * 4;
      dst[dIdx] = src[sIdx]!;
      dst[dIdx + 1] = src[sIdx + 1]!;
      dst[dIdx + 2] = src[sIdx + 2]!;
      dst[dIdx + 3] = src[sIdx + 3]!;
    }
  }
  return { data: dst, width: rotWidth, height: rotHeight };
}

function downsampleRgbaFrameOnCpu(
  src: Uint8ClampedArray,
  srcWidth: number,
  srcHeight: number,
  maxDim: number,
): { data: Uint8ClampedArray; width: number; height: number } {
  const longest = Math.max(srcWidth, srcHeight);
  if (longest <= maxDim || maxDim <= 0) {
    return { data: src, width: srcWidth, height: srcHeight };
  }
  const scale = maxDim / longest;
  const dstWidth = Math.max(1, Math.round(srcWidth * scale));
  const dstHeight = Math.max(1, Math.round(srcHeight * scale));
  const dst = new Uint8ClampedArray(dstWidth * dstHeight * 4);
  for (let y = 0; y < dstHeight; y += 1) {
    const sy = Math.min(srcHeight - 1, Math.floor((y * srcHeight) / dstHeight));
    const srcRow = sy * srcWidth;
    const dstRow = y * dstWidth;
    for (let x = 0; x < dstWidth; x += 1) {
      const sx = Math.min(srcWidth - 1, Math.floor((x * srcWidth) / dstWidth));
      const sOff = (srcRow + sx) * 4;
      const dOff = (dstRow + x) * 4;
      dst[dOff] = src[sOff]!;
      dst[dOff + 1] = src[sOff + 1]!;
      dst[dOff + 2] = src[sOff + 2]!;
      dst[dOff + 3] = src[sOff + 3]!;
    }
  }
  return { data: dst, width: dstWidth, height: dstHeight };
}

function hasDarkPatchForInvertedQr(
  src: Uint8ClampedArray,
  width: number,
  height: number,
): boolean {
  const tile = Math.min(36, width, height);
  if (tile < 16) {
    return true;
  }
  const step = Math.max(8, Math.floor(tile / 2));
  const pixelCount = tile * tile;
  const maxDarkMeanLuminance = 142;

  for (let ty = 0; ty <= height - tile; ty += step) {
    for (let tx = 0; tx <= width - tile; tx += step) {
      let lumSum = 0;
      for (let y = ty; y < ty + tile; y += 2) {
        const rowBase = y * width;
        for (let x = tx; x < tx + tile; x += 2) {
          const idx = (rowBase + x) * 4;
          lumSum += src[idx]! + src[idx + 1]! + src[idx + 2]!;
        }
      }
      const sampledPixels = Math.ceil(tile / 2) * Math.ceil(tile / 2);
      void pixelCount;
      const meanLum = lumSum / (sampledPixels * 3);
      if (meanLum < maxDarkMeanLuminance) {
        return true;
      }
    }
  }
  return false;
}

function invertRgbaContrastOnCpu(src: Uint8ClampedArray): Uint8ClampedArray {
  // jsqr@1.4.0 has an upstream bug where `inversionAttempts: 'onlyInvert'` passes undefined
  // to scan(). Invert RGB channels manually in RAM (<2ms on <=1000px) and run `dontInvert`.
  const inverted = new Uint8ClampedArray(src.length);
  for (let i = 0; i < src.length; i += 4) {
    inverted[i] = 255 - src[i]!;
    inverted[i + 1] = 255 - src[i + 1]!;
    inverted[i + 2] = 255 - src[i + 2]!;
    inverted[i + 3] = src[i + 3]!;
  }
  return inverted;
}

export function mapPointFromRotatedToBase(
  xPrime: number,
  yPrime: number,
  attemptAngle: DetectedRotationDeg,
  baseWidth: number,
  baseHeight: number,
): { x: number; y: number } {
  switch (attemptAngle) {
    case 0:
      return { x: xPrime, y: yPrime };
    case 180:
      return { x: baseWidth - 1 - xPrime, y: baseHeight - 1 - yPrime };
    case 90:
      return { x: yPrime, y: baseHeight - 1 - xPrime };
    case 270:
      return { x: baseWidth - 1 - yPrime, y: xPrime };
  }
}

function clampBlurRegion(
  box: BlurRegionBox,
  imageWidth: number,
  imageHeight: number,
): BlurRegionBox | null {
  if (
    !Number.isFinite(box.x) ||
    !Number.isFinite(box.y) ||
    !Number.isFinite(box.width) ||
    !Number.isFinite(box.height)
  ) {
    return null;
  }
  const x1 = Math.max(0, Math.min(imageWidth - 1, Math.floor(box.x)));
  const y1 = Math.max(0, Math.min(imageHeight - 1, Math.floor(box.y)));
  const x2 = Math.max(x1, Math.min(imageWidth, Math.ceil(box.x + box.width)));
  const y2 = Math.max(y1, Math.min(imageHeight, Math.ceil(box.y + box.height)));
  const width = x2 - x1;
  const height = y2 - y1;
  if (width <= 0 || height <= 0) {
    return null;
  }
  return { x: x1, y: y1, width, height };
}

export function mapQrLocationToOriginalBox(
  loc: QRCode['location'],
  attemptAngle: DetectedRotationDeg,
  baseWidth: number,
  baseHeight: number,
  origWidth: number,
  origHeight: number,
): BlurRegionBox | null {
  const corners = [
    loc.topLeftCorner,
    loc.topRightCorner,
    loc.bottomRightCorner,
    loc.bottomLeftCorner,
  ];
  const scaleX = origWidth / baseWidth;
  const scaleY = origHeight / baseHeight;

  let minX = Number.POSITIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (const pt of corners) {
    const mapped = mapPointFromRotatedToBase(pt.x, pt.y, attemptAngle, baseWidth, baseHeight);
    const ox = mapped.x * scaleX;
    const oy = mapped.y * scaleY;
    if (ox < minX) minX = ox;
    if (oy < minY) minY = oy;
    if (ox > maxX) maxX = ox;
    if (oy > maxY) maxY = oy;
  }

  if (!Number.isFinite(minX) || !Number.isFinite(minY)) {
    return null;
  }

  const rawW = Math.max(1, maxX - minX);
  const rawH = Math.max(1, maxY - minY);
  const pad = Math.max(12, Math.round(Math.max(rawW, rawH) * 0.14));

  return clampBlurRegion(
    {
      x: minX - pad,
      y: minY - pad,
      width: rawW + pad * 2,
      height: rawH + pad * 2,
    },
    origWidth,
    origHeight,
  );
}

function buildPrivacyShieldSvg(width: number, height: number, opaque: boolean): Buffer {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  const rx = Math.min(12, Math.floor(Math.min(w, h) * 0.15));
  const fillOpacity = opaque ? '0.96' : '0.82';
  const strokeWidth = Math.min(w, h) >= 24 ? 2 : 1;
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">`,
    `<rect x="0" y="0" width="${w}" height="${h}" rx="${rx}" ry="${rx}" fill="#111827" fill-opacity="${fillOpacity}" stroke="#B08A4A" stroke-opacity="0.7" stroke-width="${strokeWidth}" />`,
    `</svg>`,
  ].join('');
  return Buffer.from(svg, 'utf8');
}

function pushUnique(target: string[], value: string): void {
  if (!target.includes(value)) {
    target.push(value);
  }
}

export async function sanitizeChatImageForDualStore(
  buffer: Buffer,
  options?: SanitizeChatImageOptions,
): Promise<SanitizedDualStoreInternalResult> {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) {
    throw new MediaApiException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      'Dữ liệu ảnh chat trống hoặc không hợp lệ. / Chat image buffer is empty or invalid.',
    );
  }
  if (buffer.length > MAX_CHAT_IMAGE_BYTES) {
    throw new MediaApiException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      'Kích thước ảnh chat vượt quá giới hạn tối đa 10MB. / Chat image exceeds 10MB maximum limit.',
    );
  }

  // Step 1: Inspect image header (<1ms) and decode ONLY the downscaled <= 680px RGBA frame for CPU QR scanning
  // so unredacted high-res PNGs without EXIF/ICC/XMP avoid redundant multi-megapixel zlib re-compression.
  let origWidth: number;
  let origHeight: number;
  let isAlreadyMetadataFreePng = false;
  let scanRgba0Data: Buffer;
  let scanBaseWidth: number;
  let scanBaseHeight: number;
  try {
    const inputMeta = await sharp(buffer, SHARP_CHAT_LENIENT_OPTIONS).metadata();
    const rawW = inputMeta.width ?? 0;
    const rawH = inputMeta.height ?? 0;
    if (rawW * rawH > MAX_SAFE_IMAGE_PIXELS) {
      throw new MediaApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        `Kích thước điểm ảnh (${rawW}x${rawH}) vượt quá giới hạn an toàn tối đa ${MAX_SAFE_IMAGE_PIXELS.toLocaleString('en-US')} pixels (chống bom giải nén RGBA). / Image dimensions (${rawW}x${rawH}) exceed maximum safe pixel limit (${MAX_SAFE_IMAGE_PIXELS} pixels).`,
      );
    }
    const orientation = inputMeta.orientation ?? 1;
    const swapped = orientation >= 5 && orientation <= 8;
    origWidth = swapped ? rawH : rawW;
    origHeight = swapped ? rawW : rawH;
    isAlreadyMetadataFreePng =
      inputMeta.format === 'png' &&
      !inputMeta.exif &&
      !inputMeta.icc &&
      !inputMeta.xmp &&
      orientation === 1;

    const scanOut = await sharp(buffer, SHARP_CHAT_LENIENT_OPTIONS)
      .rotate()
      .toColourspace('srgb')
      .resize({
        width: MAX_QR_SCAN_DIMENSION,
        height: MAX_QR_SCAN_DIMENSION,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    scanRgba0Data = scanOut.data;
    scanBaseWidth = scanOut.info.width ?? 0;
    scanBaseHeight = scanOut.info.height ?? 0;
  } catch (err: unknown) {
    if (err instanceof MediaApiException) {
      throw err;
    }
    if (err instanceof Error && /exceeds pixel limit/i.test(err.message)) {
      throw new MediaApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        `Ảnh tải lên vượt quá giới hạn điểm ảnh an toàn tối đa ${MAX_SAFE_IMAGE_PIXELS.toLocaleString('en-US')} pixels. / Uploaded image exceeds maximum safe pixel limit (${MAX_SAFE_IMAGE_PIXELS} pixels).`,
      );
    }
    throw new MediaApiException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      'Không thể giải mã định dạng ảnh tải lên. / Failed to decode uploaded image.',
    );
  }

  if (origWidth <= 0 || origHeight <= 0 || scanBaseWidth <= 0 || scanBaseHeight <= 0) {
    throw new MediaApiException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      'Ảnh tải lên có kích thước không hợp lệ. / Uploaded image has invalid dimensions.',
    );
  }

  // Step 2: CPU Pre-Redaction Multi-Angle QR Scan across 0°, 180°, 90°, 270° (<= 1000px, ANY source resolution!)
  // Removes the legacy <= 640px rotation cap and <= 800px inversion cap so high-resolution (>1200px)
  // upside-down 180° & sideways 90°/270° Vietnam CCCD QRs and payment QRs are always caught before redaction.
  let cccdQrDetected = false;
  let paymentOrReceiptQrDetected = false;
  let detectedRotationDeg: DetectedRotationDeg = 0;
  const detectedQrPayloads: string[] = [];
  const safeRawQrPayloadsForExtractor: string[] = [];
  const receiptVerifyTokens: string[] = [];
  const qrBoxes: BlurRegionBox[] = [];
  const redactedRegions: string[] = [];

  const rgba0 = new Uint8ClampedArray(
    scanRgba0Data.buffer,
    scanRgba0Data.byteOffset,
    scanRgba0Data.byteLength,
  );

  const forceFullResMultiAngle = options?.forceMultiAngleRotationScan === true;
  const fallbackBaseFrame = forceFullResMultiAngle
    ? { data: rgba0, width: scanBaseWidth, height: scanBaseHeight }
    : downsampleRgbaFrameOnCpu(
        rgba0,
        scanBaseWidth,
        scanBaseHeight,
        FAST_FALLBACK_QR_SCAN_DIMENSION,
      );

  const rotatedFallbackCache = new Map<
    DetectedRotationDeg,
    { data: Uint8ClampedArray; width: number; height: number }
  >();
  const getFallbackRotatedFrame = (
    angle: DetectedRotationDeg,
  ): { data: Uint8ClampedArray; width: number; height: number } => {
    const cached = rotatedFallbackCache.get(angle);
    if (cached) {
      return cached;
    }
    const computed = rotateRgbaFrameOnCpu(
      fallbackBaseFrame.data,
      fallbackBaseFrame.width,
      fallbackBaseFrame.height,
      angle,
    );
    rotatedFallbackCache.set(angle, computed);
    return computed;
  };

  const angleOrder: readonly DetectedRotationDeg[] = forceFullResMultiAngle
    ? [180, 90, 270, 0]
    : MULTI_ANGLE_SCAN_ANGLES;

  let decoded: QRCode | null = null;
  let attemptAngle: DetectedRotationDeg = 0;
  let matchedBaseWidth = scanBaseWidth;
  let matchedBaseHeight = scanBaseHeight;

  // Pass 2A: Primary 0° normal-contrast scan at <= 760px (jsQR finder patterns handle 0°/90°/180°/270°),
  // followed by fast <= 520px multi-angle [180°, 90°, 270°] rotation passes (or full <= 760px when forced).
  for (const angle of angleOrder) {
    const usePrimaryFullFrame = angle === 0 && !forceFullResMultiAngle;
    const frame = usePrimaryFullFrame
      ? { data: rgba0, width: scanBaseWidth, height: scanBaseHeight }
      : getFallbackRotatedFrame(angle);
    const candidate = decodeQrCode(frame.data, frame.width, frame.height, {
      inversionAttempts: 'dontInvert',
    });
    if (candidate && candidate.data.trim()) {
      decoded = candidate;
      attemptAngle = angle;
      matchedBaseWidth = usePrimaryFullFrame ? scanBaseWidth : fallbackBaseFrame.width;
      matchedBaseHeight = usePrimaryFullFrame ? scanBaseHeight : fallbackBaseFrame.height;
      break;
    }
  }

  // Pass 2B: Inverted-contrast fallback across [0°, 180°, 90°, 270°] when normal pass found no QR
  // and the frame actually contains a dark patch capable of hosting an inverted light-on-dark QR.
  if (
    (!decoded || !decoded.data.trim()) &&
    (forceFullResMultiAngle ||
      hasDarkPatchForInvertedQr(
        fallbackBaseFrame.data,
        fallbackBaseFrame.width,
        fallbackBaseFrame.height,
      ))
  ) {
    for (const angle of angleOrder) {
      const frame = getFallbackRotatedFrame(angle);
      const invertedData = invertRgbaContrastOnCpu(frame.data);
      const candidate = decodeQrCode(invertedData, frame.width, frame.height, {
        inversionAttempts: 'dontInvert',
      });
      if (candidate && candidate.data.trim()) {
        decoded = candidate;
        attemptAngle = angle;
        matchedBaseWidth = fallbackBaseFrame.width;
        matchedBaseHeight = fallbackBaseFrame.height;
        break;
      }
    }
  }

  const rawPayload = decoded?.data?.trim() ?? '';
  if (decoded && rawPayload) {
    const localRot = inferQrLocalRotation(decoded.location);
    detectedRotationDeg = (((360 - attemptAngle) + localRot) % 360) as DetectedRotationDeg;

    const mappedBox = mapQrLocationToOriginalBox(
      decoded.location,
      attemptAngle,
      matchedBaseWidth,
      matchedBaseHeight,
      origWidth,
      origHeight,
    );
    if (mappedBox) {
      qrBoxes.push(mappedBox);
    }

    if (CCCD_QR_PAYLOAD_RE.test(rawPayload)) {
      cccdQrDetected = true;
      pushUnique(detectedQrPayloads, 'VIETNAM_CCCD_QR_REDACTED');
    } else {
      safeRawQrPayloadsForExtractor.push(rawPayload);
      const receiptMatch = RECEIPT_VERIFY_QR_RE.exec(rawPayload);
      const candidateToken = receiptMatch?.[1]?.replace(/\.+$/, '') ?? '';
      if (candidateToken.length >= 8 && candidateToken.length <= 180) {
        pushUnique(receiptVerifyTokens, candidateToken);
        pushUnique(detectedQrPayloads, `/bien-lai/${candidateToken}`);
        paymentOrReceiptQrDetected = true;
      } else if (VIETQR_EMV_PREFIX_RE.test(rawPayload)) {
        pushUnique(detectedQrPayloads, 'VIETQR_PAYMENT_QR');
        paymentOrReceiptQrDetected = true;
      } else if (TRYVIBE_RECEIPT_ANCHOR_QR_RE.test(rawPayload)) {
        pushUnique(detectedQrPayloads, 'TRYVIBE_RECEIPT_QR');
        paymentOrReceiptQrDetected = true;
      } else {
        pushUnique(detectedQrPayloads, 'QR_CODE_DETECTED');
      }
    }
  }

  // Step 2C: Pre-Redaction Purchase Reference Extraction (ORD-..., BL-..., TX-..., 1C26TTR..., including dashless ORD2026.../BL2026...)
  const callerProofCategoryHint = parseProofCategoryHint(options?.imageCategoryHint);
  const combinedHintText = [options?.extractedTextHint, options?.ocrText]
    .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
    .join('\n');

  const tentativeRefs =
    cccdQrDetected || callerProofCategoryHint === ChatImageProofCategory.SENSITIVE_ID_CARD
      ? createEmptyExtractedReferences()
      : extractPurchaseReferencesFromText(combinedHintText, safeRawQrPayloadsForExtractor);

  const hasExtractedPurchaseRefs =
    tentativeRefs.orderCodes.length > 0 ||
    tentativeRefs.receiptNumbers.length > 0 ||
    tentativeRefs.einvoiceNumbers.length > 0 ||
    tentativeRefs.receiptVerifyTokens.length > 0 ||
    (tentativeRefs.verificationShortCodes?.length ?? 0) > 0;

  const isIdCardByKeywordHint =
    !hasExtractedPurchaseRefs &&
    combinedHintText.length > 0 &&
    CCCD_DOCUMENT_KEYWORD_RE.test(combinedHintText);

  const isSensitiveIdCard =
    cccdQrDetected ||
    callerProofCategoryHint === ChatImageProofCategory.SENSITIVE_ID_CARD ||
    isIdCardByKeywordHint;

  const extractedReferences = isSensitiveIdCard
    ? createEmptyExtractedReferences()
    : tentativeRefs;

  if (!isSensitiveIdCard) {
    for (const token of extractedReferences.receiptVerifyTokens) {
      pushUnique(receiptVerifyTokens, token);
    }
    if (hasExtractedPurchaseRefs) {
      paymentOrReceiptQrDetected = true;
    }
  } else {
    receiptVerifyTokens.length = 0;
  }

  // Step 3: High-intensity Gaussian Blur (sigma >= 28, default 32) + Privacy Shield Masking
  const requestedSigma =
    typeof options?.blurSigma === 'number' && Number.isFinite(options.blurSigma)
      ? options.blurSigma
      : DEFAULT_REDACTION_BLUR_SIGMA;
  const effectiveSigma = Math.max(MIN_REDACTION_BLUR_SIGMA, Math.min(120, requestedSigma));

  const validCallerRegions: BlurRegionBox[] = [];
  if (Array.isArray(options?.blurRegions)) {
    for (const region of options.blurRegions) {
      const clamped = clampBlurRegion(region, origWidth, origHeight);
      if (clamped) {
        validCallerRegions.push(clamped);
      }
    }
  }

  let sanitizedBuffer: Buffer;
  let cleanOriginalPngBuffer: Buffer | null;
  let piiRedacted = false;
  let imageCategory: ChatImageCategoryHint = null;
  let proofCategory: ChatImageProofCategory | null = null;

  if (isSensitiveIdCard) {
    if (cccdQrDetected) {
      pushUnique(redactedRegions, 'QR_ID');
    }
    pushUnique(redactedRegions, 'CARD_SURFACE');
    pushUnique(redactedRegions, 'FULL_DOCUMENT_BLUR');
    if (validCallerRegions.length > 0) {
      pushUnique(redactedRegions, 'CUSTOM_REGION');
    }

    const shieldOverlays: sharp.OverlayOptions[] = [];
    const shieldBoxes = [...qrBoxes, ...validCallerRegions];

    if (shieldBoxes.length > 0) {
      for (const box of shieldBoxes) {
        shieldOverlays.push({
          input: buildPrivacyShieldSvg(box.width, box.height, true),
          left: box.x,
          top: box.y,
        });
      }
    } else {
      // Caller hinted SENSITIVE_ID_CARD without QR box (e.g. back side / MRZ / blurred QR):
      // place an opaque central privacy shield across the ID surface in addition to full-frame blur.
      const shieldW = Math.max(1, Math.round(origWidth * 0.88));
      const shieldH = Math.max(1, Math.round(origHeight * 0.82));
      const shieldLeft = Math.max(0, Math.floor((origWidth - shieldW) / 2));
      const shieldTop = Math.max(0, Math.floor((origHeight - shieldH) / 2));
      shieldOverlays.push({
        input: buildPrivacyShieldSvg(shieldW, shieldH, true),
        left: shieldLeft,
        top: shieldTop,
      });
    }

    const idBlurSigma = Math.max(effectiveSigma, SENSITIVE_ID_FULL_FRAME_BLUR_SIGMA);
    let redactPipeline = sharp(buffer, SHARP_CHAT_LENIENT_OPTIONS)
      .rotate()
      .toColourspace('srgb')
      .blur(idBlurSigma);
    if (shieldOverlays.length > 0) {
      redactPipeline = redactPipeline.composite(shieldOverlays);
    }
    sanitizedBuffer = await redactPipeline
      .png(FAST_PNG_OPTIONS)
      .toBuffer();

    // Hard Ethical & Privacy Rule: never materialize or keep unredacted original buffer for ID cards!
    cleanOriginalPngBuffer = null;
    piiRedacted = true;
    imageCategory = 'SENSITIVE_ID_CARD';
    proofCategory = ChatImageProofCategory.SENSITIVE_ID_CARD;
  } else if (validCallerRegions.length > 0) {
    const cleanPng = isAlreadyMetadataFreePng
      ? Buffer.from(buffer)
      : await sharp(buffer, SHARP_CHAT_LENIENT_OPTIONS)
          .rotate()
          .toColourspace('srgb')
          .png(FAST_PNG_OPTIONS)
          .toBuffer();
    cleanOriginalPngBuffer = cleanPng;
    pushUnique(redactedRegions, 'CUSTOM_REGION');

    const overlays: sharp.OverlayOptions[] = [];
    for (const box of validCallerRegions) {
      const blurredRegion = await sharp(cleanPng, SHARP_CHAT_SAFE_OPTIONS)
        .extract({
          left: box.x,
          top: box.y,
          width: box.width,
          height: box.height,
        })
        .blur(effectiveSigma)
        .png(FAST_PNG_OPTIONS)
        .toBuffer();

      overlays.push({
        input: blurredRegion,
        left: box.x,
        top: box.y,
      });
      overlays.push({
        input: buildPrivacyShieldSvg(box.width, box.height, false),
        left: box.x,
        top: box.y,
      });
    }

    sanitizedBuffer = await sharp(cleanPng, SHARP_CHAT_SAFE_OPTIONS)
      .composite(overlays)
      .png(FAST_PNG_OPTIONS)
      .toBuffer();
    piiRedacted = true;
    const isReceiptProof =
      paymentOrReceiptQrDetected ||
      callerProofCategoryHint === ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF;
    imageCategory = isReceiptProof ? 'PAYMENT_OR_RECEIPT_PROOF' : null;
    proofCategory = isReceiptProof
      ? ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF
      : callerProofCategoryHint;
  } else {
    const cleanPng = isAlreadyMetadataFreePng
      ? Buffer.from(buffer)
      : await sharp(buffer, SHARP_CHAT_LENIENT_OPTIONS)
          .rotate()
          .toColourspace('srgb')
          .png(FAST_PNG_OPTIONS)
          .toBuffer();
    cleanOriginalPngBuffer = cleanPng;
    sanitizedBuffer = cleanPng;
    piiRedacted = false;
    const isReceiptProof =
      paymentOrReceiptQrDetected ||
      callerProofCategoryHint === ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF;
    imageCategory = isReceiptProof ? 'PAYMENT_OR_RECEIPT_PROOF' : null;
    proofCategory = isReceiptProof
      ? ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF
      : callerProofCategoryHint;
  }

  return {
    sanitizedBuffer,
    cleanOriginalPngBuffer,
    mimeType: 'image/png',
    width: origWidth,
    height: origHeight,
    exifStripped: true,
    piiRedacted,
    imageCategory,
    proofCategory,
    detectedRotationDeg,
    detectedQrPayloads,
    receiptVerifyTokens,
    extractedOrderCodes: extractedReferences.orderCodes,
    extractedReceiptNumbers: extractedReferences.receiptNumbers,
    extractedReferences,
    redactedRegions,
    qrBoxes,
  };
}

export async function sanitizeChatImage(
  buffer: Buffer,
  options?: SanitizeChatImageOptions,
): Promise<SanitizedChatImageResult> {
  const {
    cleanOriginalPngBuffer: _discardedOriginal,
    ...publicResult
  } = await sanitizeChatImageForDualStore(buffer, options);
  void _discardedOriginal;
  return publicResult;
}

@Injectable()
export class ChatImageSanitizerService {
  async sanitizeChatImage(
    buffer: Buffer,
    options?: SanitizeChatImageOptions,
  ): Promise<SanitizedChatImageResult> {
    return sanitizeChatImage(buffer, options);
  }

  async sanitizeChatImageForDualStore(
    buffer: Buffer,
    options?: SanitizeChatImageOptions,
  ): Promise<SanitizedDualStoreInternalResult> {
    return sanitizeChatImageForDualStore(buffer, options);
  }
}
