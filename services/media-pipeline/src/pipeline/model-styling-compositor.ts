import sharp from 'sharp';
import type { AccessoryOverlayLayerDto } from '@atelier/contracts';
import {
  assertSafeImagePixelDimensions,
  detectMagicBytes,
  MAX_SAFE_IMAGE_PIXELS,
  rethrowAsBadRequestIfPixelLimitError,
} from './image-processor';

export { MAX_SAFE_IMAGE_PIXELS };

const SHARP_SAFE_INPUT_OPTIONS: sharp.SharpOptions = {
  limitInputPixels: MAX_SAFE_IMAGE_PIXELS,
};

export type ModelComboOutputFormat = 'webp' | 'png';

export const MODEL_COMBO_MAX_WIDTH = 1280;
export const STUDIO_ALPHA_MAX_WIDTH = 1280;
export const STUDIO_UPLOAD_MAX_WIDTH = 1600;

const TRANSPARENT_RGBA = { r: 0, g: 0, b: 0, alpha: 0 } as const;
const SHADOW_COLOR_RGB = { r: 28, g: 20, b: 16 } as const;
const SHADOW_ALPHA_SCALE = 0.34;
const SHADOW_BLUR_SIGMA = 6;
const SHADOW_PAD_PX = 18;
const SHADOW_OFFSET_X = 4;
const SHADOW_OFFSET_Y = 8;

export interface NormalizedModelComboImage {
  buffer: Buffer;
  width: number;
  height: number;
  byteSize: number;
  contentType: 'image/webp' | 'image/png';
  ext: ModelComboOutputFormat;
}

export interface NormalizedStudioAlphaImage {
  buffer: Buffer;
  width: number;
  height: number;
  byteSize: number;
  hasAlpha: true;
  contentType: 'image/png';
}

export interface NormalizedStudioUploadImage {
  buffer: Buffer;
  width: number;
  height: number;
  byteSize: number;
  hasAlpha: boolean;
  contentType: 'image/webp' | 'image/png';
  ext: 'webp' | 'png';
}

export interface CompositeModelAccessoryInput {
  baseImageBuffer: Buffer;
  accessoryCutoutBuffer: Buffer;
  foregroundHandMaskBuffer?: Buffer | null;
  overlay: AccessoryOverlayLayerDto;
  format?: ModelComboOutputFormat;
}

export interface CompositeModelAccessoryOutput {
  buffer: Buffer;
  width: number;
  height: number;
  byteSize: number;
  contentType: 'image/webp' | 'image/png';
  ext: ModelComboOutputFormat;
  handOcclusionApplied: boolean;
  placement: {
    left: number;
    top: number;
    width: number;
    height: number;
  };
}

export class ModelStylingImageError extends Error {
  constructor(
    public readonly reason:
      | 'INVALID_MAGIC_BYTES'
      | 'DECODE_ERROR'
      | 'MISSING_ALPHA_CHANNEL',
    message: string,
  ) {
    super(message);
    this.name = 'ModelStylingImageError';
  }
}

function assertValidImageMagicBytes(buffer: Buffer, label: string): void {
  const magic = detectMagicBytes(buffer);
  if (!magic.valid || magic.kind !== 'image') {
    throw new ModelStylingImageError(
      'INVALID_MAGIC_BYTES',
      `${label} không đúng định dạng ảnh nhị phân hợp lệ (yêu cầu Magic Bytes PNG, JPEG hoặc WebP). / ${label} failed binary image Magic Bytes validation.`,
    );
  }
}

/**
 * Normalizes a rendered model combo image for Tier 1/2 storage in `atelier-assets`.
 * - Enforces real binary Magic Bytes (PNG/JPEG/WebP)
 * - Caps width at 1280px without enlarging smaller images
 * - Encodes WebP quality 90 (crisp fabric texture) or lossless PNG
 */
export async function normalizeModelComboImage(
  rawBuffer: Buffer,
  format: ModelComboOutputFormat = 'webp',
): Promise<NormalizedModelComboImage> {
  assertValidImageMagicBytes(rawBuffer, 'Ảnh phối đồ người mẫu (model combo)');

  let meta: sharp.Metadata;
  try {
    meta = await sharp(rawBuffer, SHARP_SAFE_INPUT_OPTIONS).metadata();
  } catch (err: unknown) {
    rethrowAsBadRequestIfPixelLimitError(err);
    throw new ModelStylingImageError(
      'DECODE_ERROR',
      `Không thể giải mã ảnh phối đồ người mẫu: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!meta.width || !meta.height || meta.width <= 0 || meta.height <= 0) {
    throw new ModelStylingImageError(
      'DECODE_ERROR',
      'Ảnh phối đồ người mẫu không có kích thước pixel hợp lệ.',
    );
  }
  assertSafeImagePixelDimensions(meta.width, meta.height);

  try {
    const pipeline = sharp(rawBuffer, SHARP_SAFE_INPUT_OPTIONS).resize({
      width: MODEL_COMBO_MAX_WIDTH,
      withoutEnlargement: true,
    });

    if (format === 'png') {
      const { data, info } = await pipeline
        .png({ compressionLevel: 6, adaptiveFiltering: true })
        .toBuffer({ resolveWithObject: true });

      return {
        buffer: data,
        width: info.width,
        height: info.height,
        byteSize: data.length,
        contentType: 'image/png',
        ext: 'png',
      };
    }

    const { data, info } = await pipeline
      .webp({ quality: 90, alphaQuality: 100, smartSubsample: false, effort: 4 })
      .toBuffer({ resolveWithObject: true });

    return {
      buffer: data,
      width: info.width,
      height: info.height,
      byteSize: data.length,
      contentType: 'image/webp',
      ext: 'webp',
    };
  } catch (err: unknown) {
    rethrowAsBadRequestIfPixelLimitError(err);
    throw new ModelStylingImageError(
      'DECODE_ERROR',
      `Không thể chuẩn hóa ảnh phối đồ người mẫu: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Validates and normalizes transparent studio alpha assets (`accessory_cutout` & `foreground_hand_mask`).
 * - Strictly validates Magic Bytes
 * - Strictly requires `metadata.hasAlpha === true` (rejects opaque JPEGs / RGB-only images)
 * - Outputs lossless RGBA PNG preserving transparency
 */
export async function normalizeStudioAlphaAsset(
  rawBuffer: Buffer,
): Promise<NormalizedStudioAlphaImage> {
  assertValidImageMagicBytes(rawBuffer, 'Ảnh tách nền studio alpha');

  let meta: sharp.Metadata;
  try {
    meta = await sharp(rawBuffer, SHARP_SAFE_INPUT_OPTIONS).metadata();
  } catch (err: unknown) {
    rethrowAsBadRequestIfPixelLimitError(err);
    throw new ModelStylingImageError(
      'DECODE_ERROR',
      `Không thể giải mã ảnh studio alpha: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!meta.width || !meta.height || meta.width <= 0 || meta.height <= 0) {
    throw new ModelStylingImageError(
      'DECODE_ERROR',
      'Ảnh studio alpha không có kích thước pixel hợp lệ.',
    );
  }
  assertSafeImagePixelDimensions(meta.width, meta.height);

  if (meta.hasAlpha !== true) {
    throw new ModelStylingImageError(
      'MISSING_ALPHA_CHANNEL',
      'Tài nguyên studio alpha bắt buộc phải là ảnh tách nền PNG/WebP có kênh trong suốt (hasAlpha === true). Ảnh đục không có kênh alpha không được chấp nhận.',
    );
  }

  try {
    const { data, info } = await sharp(rawBuffer, SHARP_SAFE_INPUT_OPTIONS)
      .ensureAlpha()
      .resize({
        width: STUDIO_ALPHA_MAX_WIDTH,
        withoutEnlargement: true,
      })
      .png({ compressionLevel: 6, adaptiveFiltering: true })
      .toBuffer({ resolveWithObject: true });

    return {
      buffer: data,
      width: info.width,
      height: info.height,
      byteSize: data.length,
      hasAlpha: true,
      contentType: 'image/png',
    };
  } catch (err: unknown) {
    rethrowAsBadRequestIfPixelLimitError(err);
    throw new ModelStylingImageError(
      'DECODE_ERROR',
      `Không thể chuẩn hóa ảnh studio alpha: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Chặng 3.4a — Normalizes drag-and-drop Studio assets uploaded to `atelier-assets`:
 * - Strictly validates real binary Magic Bytes (PNG/JPEG/WebP).
 * - For alpha-required purposes (`accessory_cutout`, `foreground_hand_mask`):
 *   strictly checks `sharp(buf).metadata().hasAlpha === true` and encodes RGBA PNG.
 * - For all other studio purposes (`studio_model_*`, `lookbook_preset_*`, `fabric_closeup`):
 *   resizes max width 1600px (without enlargement) and encodes crisp WebP quality 92 preserving fabric grain.
 */
export async function normalizeStudioUploadImage(
  rawBuffer: Buffer,
  requiresAlpha: boolean,
): Promise<NormalizedStudioUploadImage> {
  assertValidImageMagicBytes(rawBuffer, 'Ảnh tải lên Studio (studio-upload)');

  let meta: sharp.Metadata;
  try {
    meta = await sharp(rawBuffer, SHARP_SAFE_INPUT_OPTIONS).metadata();
  } catch (err: unknown) {
    rethrowAsBadRequestIfPixelLimitError(err);
    throw new ModelStylingImageError(
      'DECODE_ERROR',
      `Không thể giải mã ảnh tải lên Studio: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!meta.width || !meta.height || meta.width <= 0 || meta.height <= 0) {
    throw new ModelStylingImageError(
      'DECODE_ERROR',
      'Ảnh tải lên Studio không có kích thước pixel hợp lệ.',
    );
  }
  assertSafeImagePixelDimensions(meta.width, meta.height);

  if (requiresAlpha && meta.hasAlpha !== true) {
    throw new ModelStylingImageError(
      'MISSING_ALPHA_CHANNEL',
      'Ảnh phụ kiện tách nền (accessory_cutout) và mặt nạ bàn tay (foreground_hand_mask) bắt buộc phải có kênh trong suốt (hasAlpha === true). Ảnh đục không có kênh alpha bị từ chối.',
    );
  }

  try {
    if (requiresAlpha) {
      const { data, info } = await sharp(rawBuffer, SHARP_SAFE_INPUT_OPTIONS)
        .rotate()
        .ensureAlpha()
        .resize({
          width: STUDIO_UPLOAD_MAX_WIDTH,
          withoutEnlargement: true,
        })
        .png({ compressionLevel: 6, adaptiveFiltering: true })
        .toBuffer({ resolveWithObject: true });

      return {
        buffer: data,
        width: info.width,
        height: info.height,
        byteSize: data.length,
        hasAlpha: true,
        contentType: 'image/png',
        ext: 'png',
      };
    }

    const { data, info } = await sharp(rawBuffer, SHARP_SAFE_INPUT_OPTIONS)
      .rotate()
      .resize({
        width: STUDIO_UPLOAD_MAX_WIDTH,
        withoutEnlargement: true,
      })
      .webp({ quality: 92, alphaQuality: 100, smartSubsample: false, effort: 4 })
      .toBuffer({ resolveWithObject: true });

    return {
      buffer: data,
      width: info.width,
      height: info.height,
      byteSize: data.length,
      hasAlpha: info.channels === 4 || meta.hasAlpha === true,
      contentType: 'image/webp',
      ext: 'webp',
    };
  } catch (err: unknown) {
    rethrowAsBadRequestIfPixelLimitError(err);
    throw new ModelStylingImageError(
      'DECODE_ERROR',
      `Không thể chuẩn hóa ảnh tải lên Studio: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Builds a soft drop-shadow PNG derived strictly from the accessory's alpha channel,
 * padded prior to Gaussian blur (`blur(6)`) so shadows fade smoothly without clipping.
 */
async function buildSoftShadowBuffer(
  accessoryRgba: Buffer,
  accW: number,
  accH: number,
): Promise<{ buffer: Buffer; width: number; height: number; pad: number }> {
  const shadowRaw = Buffer.alloc(accW * accH * 4);
  for (let i = 0; i < accW * accH; i += 1) {
    const offset = i * 4;
    const srcAlpha = accessoryRgba[offset + 3] ?? 0;
    if (srcAlpha > 0) {
      shadowRaw[offset] = SHADOW_COLOR_RGB.r;
      shadowRaw[offset + 1] = SHADOW_COLOR_RGB.g;
      shadowRaw[offset + 2] = SHADOW_COLOR_RGB.b;
      shadowRaw[offset + 3] = Math.min(255, Math.round(srcAlpha * SHADOW_ALPHA_SCALE));
    }
  }

  const { data, info } = await sharp(shadowRaw, {
    limitInputPixels: MAX_SAFE_IMAGE_PIXELS,
    raw: {
      width: accW,
      height: accH,
      channels: 4,
    },
  })
    .extend({
      top: SHADOW_PAD_PX,
      bottom: SHADOW_PAD_PX,
      left: SHADOW_PAD_PX,
      right: SHADOW_PAD_PX,
      background: TRANSPARENT_RGBA,
    })
    .blur(SHADOW_BLUR_SIGMA)
    .png({ compressionLevel: 4 })
    .toBuffer({ resolveWithObject: true });

  return {
    buffer: data,
    width: info.width,
    height: info.height,
    pad: SHADOW_PAD_PX,
  };
}

/**
 * Tier 3 100% CPU `sharp` Accessory + Hand-Occlusion Compositor (0 GPU VRAM).
 * Layer order:
 *   0. Base model combo image (baseWidth x baseHeight)
 *   1. Soft drop shadow derived from accessory alpha + blur(6), shifted (+4px, +8px)
 *   2. Resized & rotated accessory alpha cutout centered at (anchorXPct%, anchorYPct%)
 *   3. Optional foreground hand occlusion mask resized to (baseWidth, baseHeight) with blend: 'over'
 */
export async function compositeModelAccessoryOnCpu(
  input: CompositeModelAccessoryInput,
): Promise<CompositeModelAccessoryOutput> {
  assertValidImageMagicBytes(input.baseImageBuffer, 'Ảnh nền người mẫu (baseComboImage)');
  assertValidImageMagicBytes(input.accessoryCutoutBuffer, 'Ảnh phụ kiện tách nền (accessoryCutout)');
  if (input.foregroundHandMaskBuffer) {
    assertValidImageMagicBytes(
      input.foregroundHandMaskBuffer,
      'Mặt nạ bàn tay tiền cảnh (foregroundHandMask)',
    );
  }

  const format: ModelComboOutputFormat = input.format ?? 'webp';

  let baseMeta: sharp.Metadata;
  try {
    baseMeta = await sharp(input.baseImageBuffer, SHARP_SAFE_INPUT_OPTIONS).metadata();
  } catch (err: unknown) {
    rethrowAsBadRequestIfPixelLimitError(err);
    throw new ModelStylingImageError(
      'DECODE_ERROR',
      `Không thể giải mã ảnh nền người mẫu: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const baseWidth = baseMeta.width ?? 0;
  const baseHeight = baseMeta.height ?? 0;
  if (baseWidth <= 0 || baseHeight <= 0) {
    throw new ModelStylingImageError(
      'DECODE_ERROR',
      'Ảnh nền người mẫu không có kích thước pixel hợp lệ.',
    );
  }
  assertSafeImagePixelDimensions(baseWidth, baseHeight);

  const { overlay } = input;
  const targetWidth = Math.max(
    1,
    Math.min(baseWidth, Math.round((overlay.renderedWidthPct / 100) * baseWidth)),
  );
  const targetHeight = Math.max(
    1,
    Math.min(baseHeight, Math.round((overlay.renderedHeightPct / 100) * baseHeight)),
  );

  try {
    const accessoryMeta = await sharp(
      input.accessoryCutoutBuffer,
      SHARP_SAFE_INPUT_OPTIONS,
    ).metadata();
    assertSafeImagePixelDimensions(accessoryMeta.width, accessoryMeta.height);

    // 1. Resize accessory cutout (fit: 'inside') and rotate with fully transparent background
    const resizedAccessoryPng = await sharp(input.accessoryCutoutBuffer, SHARP_SAFE_INPUT_OPTIONS)
      .ensureAlpha()
      .resize(targetWidth, targetHeight, {
        fit: 'inside',
        background: TRANSPARENT_RGBA,
      })
      .png()
      .toBuffer();

    let rotatedPipeline = sharp(resizedAccessoryPng, SHARP_SAFE_INPUT_OPTIONS).ensureAlpha();
    if (Math.abs(overlay.rotationDeg) > 0.001) {
      rotatedPipeline = rotatedPipeline.rotate(overlay.rotationDeg, {
        background: TRANSPARENT_RGBA,
      });
    }

    let rotatedResult = await rotatedPipeline.png().toBuffer({ resolveWithObject: true });

    // Safety clamp: ensure rotated bounding box never exceeds base canvas dimensions
    if (rotatedResult.info.width > baseWidth || rotatedResult.info.height > baseHeight) {
      rotatedResult = await sharp(rotatedResult.data, SHARP_SAFE_INPUT_OPTIONS)
        .ensureAlpha()
        .resize(baseWidth, baseHeight, {
          fit: 'inside',
          background: TRANSPARENT_RGBA,
        })
        .png()
        .toBuffer({ resolveWithObject: true });
    }

    const accW = rotatedResult.info.width;
    const accH = rotatedResult.info.height;
    assertSafeImagePixelDimensions(accW, accH);
    const accessoryPng = rotatedResult.data;

    // Extract raw RGBA pixels of the final transformed accessory to synthesize the drop shadow
    const accRaw = await sharp(accessoryPng, SHARP_SAFE_INPUT_OPTIONS)
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });

    const shadow = await buildSoftShadowBuffer(accRaw.data, accRaw.info.width, accRaw.info.height);

    // 2. Compute anchor center and safely clamp top-left within base frame
    const anchorCenterX = (overlay.anchorXPct / 100) * baseWidth;
    const anchorCenterY = (overlay.anchorYPct / 100) * baseHeight;
    const accLeft = Math.max(
      0,
      Math.min(Math.max(0, baseWidth - accW), Math.round(anchorCenterX - accW / 2)),
    );
    const accTop = Math.max(
      0,
      Math.min(Math.max(0, baseHeight - accH), Math.round(anchorCenterY - accH / 2)),
    );

    const compositeLayers: sharp.OverlayOptions[] = [];

    // Layer 1: Soft drop shadow (+4px, +8px), cleanly cropped to visible base canvas bounds
    const rawShadowLeft = accLeft + SHADOW_OFFSET_X - shadow.pad;
    const rawShadowTop = accTop + SHADOW_OFFSET_Y - shadow.pad;
    const visLeft = Math.max(0, rawShadowLeft);
    const visTop = Math.max(0, rawShadowTop);
    const visRight = Math.min(baseWidth, rawShadowLeft + shadow.width);
    const visBottom = Math.min(baseHeight, rawShadowTop + shadow.height);

    if (visRight > visLeft && visBottom > visTop) {
      const extractLeft = visLeft - rawShadowLeft;
      const extractTop = visTop - rawShadowTop;
      const extractWidth = visRight - visLeft;
      const extractHeight = visBottom - visTop;

      const clippedShadowBuffer =
        extractLeft === 0 &&
        extractTop === 0 &&
        extractWidth === shadow.width &&
        extractHeight === shadow.height
          ? shadow.buffer
          : await sharp(shadow.buffer, SHARP_SAFE_INPUT_OPTIONS)
              .extract({
                left: extractLeft,
                top: extractTop,
                width: extractWidth,
                height: extractHeight,
              })
              .png()
              .toBuffer();

      compositeLayers.push({
        input: clippedShadowBuffer,
        left: visLeft,
        top: visTop,
        blend: 'over',
      });
    }

    // Layer 2: Accessory alpha cutout
    compositeLayers.push({
      input: accessoryPng,
      left: accLeft,
      top: accTop,
      blend: 'over',
    });

    // Layer 3: Foreground hand occlusion mask (strictly on top when handOcclusionEnabled === true)
    let handOcclusionApplied = false;
    if (overlay.handOcclusionEnabled && input.foregroundHandMaskBuffer) {
      const handMaskMeta = await sharp(
        input.foregroundHandMaskBuffer,
        SHARP_SAFE_INPUT_OPTIONS,
      ).metadata();
      assertSafeImagePixelDimensions(handMaskMeta.width, handMaskMeta.height);

      const handMaskResized = await sharp(input.foregroundHandMaskBuffer, SHARP_SAFE_INPUT_OPTIONS)
        .ensureAlpha()
        .resize(baseWidth, baseHeight, {
          fit: 'fill',
          background: TRANSPARENT_RGBA,
        })
        .png()
        .toBuffer();

      compositeLayers.push({
        input: handMaskResized,
        left: 0,
        top: 0,
        blend: 'over',
      });
      handOcclusionApplied = true;
    }

    const composedPipeline = sharp(input.baseImageBuffer, SHARP_SAFE_INPUT_OPTIONS).composite(
      compositeLayers,
    );
    const encoded =
      format === 'png'
        ? await composedPipeline
            .png({ compressionLevel: 6, adaptiveFiltering: true })
            .toBuffer({ resolveWithObject: true })
        : await composedPipeline
            .webp({ quality: 90, alphaQuality: 100, smartSubsample: false, effort: 4 })
            .toBuffer({ resolveWithObject: true });

    return {
      buffer: encoded.data,
      width: encoded.info.width,
      height: encoded.info.height,
      byteSize: encoded.data.length,
      contentType: format === 'png' ? 'image/png' : 'image/webp',
      ext: format,
      handOcclusionApplied,
      placement: {
        left: accLeft,
        top: accTop,
        width: accW,
        height: accH,
      },
    };
  } catch (err: unknown) {
    rethrowAsBadRequestIfPixelLimitError(err);
    if (err instanceof ModelStylingImageError) {
      throw err;
    }
    throw new ModelStylingImageError(
      'DECODE_ERROR',
      `Lỗi ghép ảnh phụ kiện bằng sharp CPU: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
