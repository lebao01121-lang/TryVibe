import { randomUUID } from 'node:crypto';
import * as path from 'node:path';
import { BadRequestException, HttpStatus } from '@nestjs/common';
import sharp from 'sharp';
import { z } from 'zod';
import {
  ChatImageProofCategory,
  ChatProofViewLevel,
  DualTierChatProofStoreResponseSchema,
  ErrorCode,
  GARMENT_MODEL_3D_MAX_SIZE_BYTES,
  inspectGlbBinaryHeaderAndJson,
  MediaAssetStatus,
  MediaAssetType,
  type DualTierChatProofStoreResponse,
  type MediaAssetDto,
  type MediaAssetProcessedPayload,
  type MediaVariantEntry,
} from '@atelier/contracts';
import type { createLogger } from '@atelier/observability';
import { MediaApiException } from '../common/media-api.exception';
import type { MediaPipelineConfig } from '../config/env';
import type { MediaDbService } from '../db/media-db.service';
import type { MediaEventPublisherService } from '../messaging/media-event-publisher.service';
import {
  type BlurRegionBox,
  type ChatImageSanitizerService,
} from '../pipeline/chat-image-sanitizer.service';
import {
  analyzeGarmentImage,
  assertSafeImagePixelDimensions,
  computeDominantHex,
  computePixelBoundingBox,
  detectMagicBytes,
  generateLookbookVariants,
  generateRackCutoutVariants,
  generateTryOnFlatLayVariants,
  inspectAspectAndAlpha,
  MAX_SAFE_IMAGE_PIXELS,
  type GarmentValidationResult,
} from '../pipeline/image-processor';
import type {
  MinioStorageService,
  StoredObjectResult,
} from '../storage/minio-storage.service';

export interface StoreDualTierChatProofInput {
  imageBuffer: Buffer;
  redactedImageBuffer?: Buffer | null;
  fileName?: string | null;
  mimeType?: string | null;
  sessionId?: string | null;
  attachmentId?: string | null;
  messageId?: string | null;
  orderCode?: string | null;
  extractedTextHint?: string | null;
  ocrText?: string | null;
  imageCategoryHint?: string | null;
  blurRegions?: BlurRegionBox[];
  blurSigma?: number;
  redactedRegionsHint?: string[];
  storeDualOriginal?: boolean;
  customRedactedObjectKey?: string | null;
  customOriginalObjectKey?: string | null;
}

export interface DeletePrivateChatDocumentResult {
  deleted: true;
  bucket: string;
  objectKey: string;
}

export interface ValidateGarmentInput {
  buffer?: Buffer;
  filename?: string;
  mimeType?: string;
  assetId?: string;
  bucket?: string;
  objectKey?: string;
}

export interface ValidateGarmentServiceResult extends GarmentValidationResult {
  resolvedAssetId?: string | null;
  source: 'buffer' | 'asset' | 'storage';
}

export interface MediaAssetJoinedRow {
  id: string;
  asset_type: MediaAssetType;
  bucket_name: string;
  original_key: string;
  variants_jsonb: Record<string, MediaVariantEntry> | string | null;
  mime_type: string;
  size_bytes: string | number | bigint;
  width: number | null;
  height: number | null;
  has_alpha: boolean;
  dominant_hex: string | null;
  uploaded_by: string | null;
  supplier_id: string | null;
  status: MediaAssetStatus;
  rejection_reason: string | null;
  created_at: Date | string;
  sm_asset_id: string | null;
  hanger_anchor_x: number | null;
  hanger_anchor_y: number | null;
  bounding_box_jsonb: Record<string, unknown> | string | null;
  layer_z_hint: number | null;
  sm_updated_at: Date | string | null;
}

export const DEFAULT_BOUNDING_BOX: Record<string, unknown> = {
  shoulderY: 0.14,
  waistY: 0.44,
  hipY: 0.6,
  hemY: 0.9,
};

export const DEFAULT_HANGER_ANCHOR_X = 0.5;
export const DEFAULT_HANGER_ANCHOR_Y = 0.14;
export const DEFAULT_LAYER_Z_HINT = 10;

export const FinalizeOptionsSchema = z.object({
  hangerAnchorX: z.number().min(0).max(1).optional(),
  hangerAnchorY: z.number().min(0).max(1).optional(),
  boundingBoxJsonb: z.record(z.unknown()).nullable().optional(),
  layerZHint: z.number().int().optional(),
  productId: z.string().min(1).optional(),
  variantId: z.string().min(1).optional(),
});

export function isPdfMagicBytes(buffer: Buffer): boolean {
  return (
    Buffer.isBuffer(buffer) &&
    buffer.length >= 5 &&
    buffer[0] === 0x25 && // %
    buffer[1] === 0x50 && // P
    buffer[2] === 0x44 && // D
    buffer[3] === 0x46 && // F
    buffer[4] === 0x2d // -
  );
}

const SAFE_CHAT_SEGMENT_RE = /[^A-Za-z0-9._-]+/g;
const SAFE_CHAT_PRIVATE_KEY_RE =
  /^(?:chat-proofs|chat-receipts|chat-originals|chat-redacted|payment-advice)\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+$/;

export function sanitizeChatPathSegment(
  raw: string | null | undefined,
  fallback: string,
): string {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(SAFE_CHAT_SEGMENT_RE, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 96);
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return fallback;
  }
  return cleaned;
}

/** Empty, `..` traversal or NUL-byte object keys are never served. */
export function isUnsafeObjectKey(key: string): boolean {
  return !key || key.includes('..') || key.includes('\0');
}

export function validateSafePrivateChatObjectKey(
  rawKey: string | null | undefined,
): string {
  const cleanKey = String(rawKey ?? '')
    .trim()
    .replace(/^\/+/, '');
  if (
    isUnsafeObjectKey(cleanKey) ||
    cleanKey.includes('\\') ||
    !SAFE_CHAT_PRIVATE_KEY_RE.test(cleanKey)
  ) {
    throw new MediaApiException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      'Đường dẫn objectKey của chứng từ chat riêng tư không hợp lệ (chống path traversal). / Invalid private chat document objectKey.',
    );
  }
  return cleanKey;
}

export function sanitizeFileName(rawName: string): string {
  const base = path.basename(rawName || 'upload.bin').trim();
  const cleaned = base
    .replace(/[^a-zA-Z0-9._-]+/g, '_')
    .replace(/^_+/, '')
    .replace(/_+$/, '')
    .slice(0, 120);
  return cleaned || 'upload.bin';
}

export function mapAssetTypeToEventType(
  assetType: MediaAssetType,
): MediaAssetProcessedPayload['assetType'] {
  switch (assetType) {
    case MediaAssetType.RACK_CUTOUT_2_3:
      return 'RACK_FRONT';
    case MediaAssetType.STUDIO_LAYER_2_3:
    case MediaAssetType.PACKAGING_LAYER:
      return 'STUDIO_LAYER';
    case MediaAssetType.TRYON_FLAT_3_4:
      return 'GARMENT_FLAT_TRYON';
    case MediaAssetType.LOOKBOOK_PHOTO:
    case MediaAssetType.HERO_VIDEO:
    default:
      return 'LOOKBOOK';
  }
}

export async function executeFinalizeAssetPipeline(params: {
  assetId: string;
  rawBody: unknown;
  actor: { correlationId: string; supplierId: string | null };
  config: MediaPipelineConfig;
  db: MediaDbService;
  storage: MinioStorageService;
  eventPublisher: MediaEventPublisherService;
  getPrivateDocumentsBucket: () => string;
  maxBytesForAssetType: (assetType: MediaAssetType) => number;
  buildPublicObjectUrl: (bucket: string, key: string) => string;
  buildInternalMinioUrl: (bucket: string, key: string) => string;
  fetchJoinedAssetRow: (assetId: string) => Promise<MediaAssetJoinedRow | null>;
  mapRowToDto: (row: MediaAssetJoinedRow) => MediaAssetDto;
  purgeRawAndReject: (
    assetId: string,
    bucketName: string,
    objectKey: string,
    rejectionReason: string,
    extra?: {
      sizeBytes?: number;
      width?: number | null;
      height?: number | null;
      hasAlpha?: boolean;
    },
  ) => Promise<void>;
}): Promise<MediaAssetDto> {
  const {
    assetId,
    rawBody,
    actor,
    config,
    db,
    storage,
    eventPublisher,
    getPrivateDocumentsBucket,
    maxBytesForAssetType,
    buildPublicObjectUrl,
    buildInternalMinioUrl,
    fetchJoinedAssetRow,
    mapRowToDto,
    purgeRawAndReject,
  } = params;

  const row = await fetchJoinedAssetRow(assetId);
  if (!row) {
    throw new MediaApiException(
      HttpStatus.NOT_FOUND,
      ErrorCode.NOT_FOUND,
      `Không tìm thấy tài nguyên media "${assetId}". / Media asset not found.`,
    );
  }

  if (actor.supplierId && row.supplier_id !== actor.supplierId) {
    throw new MediaApiException(
      HttpStatus.FORBIDDEN,
      ErrorCode.FORBIDDEN,
      'Bạn không có quyền thao tác tài nguyên media của nhà cung cấp khác. / Cross-tenant media access denied.',
    );
  }

  const bodyObj = rawBody && typeof rawBody === 'object' ? rawBody : {};
  const optionsParsed = FinalizeOptionsSchema.safeParse(bodyObj);
  if (!optionsParsed.success) {
    throw new MediaApiException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      'Tham số finalize không hợp lệ. / Invalid finalize parameters.',
      { issues: optionsParsed.error.issues },
    );
  }
  const opts = optionsParsed.data;

  const buffer = await storage.getObjectBuffer(row.bucket_name, row.original_key, {
    allowUnencryptedStaging: true,
  });
  if (!buffer) {
    throw new MediaApiException(
      HttpStatus.NOT_FOUND,
      ErrorCode.NOT_FOUND,
      'Không tìm thấy tệp gốc trên MinIO để hoàn tất xử lý. / Raw uploaded object not found in MinIO.',
      { assetId, bucketName: row.bucket_name, objectKey: row.original_key },
    );
  }

  const maxBytes = maxBytesForAssetType(row.asset_type);
  if (buffer.length === 0 || buffer.length > maxBytes) {
    const limitMb = Math.round(maxBytes / (1024 * 1024));
    const reason = buffer.length === 0 ? 'EMPTY_FILE' : 'FILE_SIZE_EXCEEDED';
    await purgeRawAndReject(assetId, row.bucket_name, row.original_key, reason, {
      sizeBytes: buffer.length,
    });
    throw new MediaApiException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.VALIDATION_ERROR,
      buffer.length === 0
        ? 'Tệp tải lên rỗng và đã bị xóa khỏi lưu trữ. / Uploaded file is empty.'
        : `Kích thước tệp vượt quá giới hạn ${limitMb}MB và đã bị xóa khỏi lưu trữ. / File size exceeds ${limitMb}MB limit.`,
      {
        assetId,
        bucketName: row.bucket_name,
        objectKey: row.original_key,
        sizeBytes: buffer.length,
        maxUploadBytes: maxBytes,
      },
    );
  }

  if (row.asset_type === MediaAssetType.GARMENT_MODEL_3D_GLB) {
    const glbCheck = inspectGlbBinaryHeaderAndJson(buffer, GARMENT_MODEL_3D_MAX_SIZE_BYTES);
    if (!glbCheck.valid) {
      const reason = glbCheck.reason ?? 'INVALID_MAGIC_BYTES';
      await purgeRawAndReject(assetId, row.bucket_name, row.original_key, reason, {
        sizeBytes: buffer.length,
      });
      const isForbiddenUri = reason === 'EXTERNAL_GLB_URI_FORBIDDEN';
      throw new MediaApiException(
        HttpStatus.BAD_REQUEST,
        isForbiddenUri ? ErrorCode.VALIDATION_ERROR : ErrorCode.INVALID_MAGIC_BYTES,
        isForbiddenUri
          ? 'Mô hình 3D .glb chứa đường dẫn URI ngoài (SSRF/external URI) bị nghiêm cấm — chỉ cho phép buffer nội tuyến hoặc data: URI. Tệp đã bị xóa khỏi MinIO. / External URI inside GLB JSON chunk is forbidden.'
          : `Tệp mô hình 3D .glb không hợp lệ hoặc giả mạo (${reason}). Tệp đã bị xóa khỏi MinIO. / Invalid or spoofed Binary glTF 2.0 (.glb) payload.`,
        {
          assetId,
          bucketName: row.bucket_name,
          objectKey: row.original_key,
          reason,
          purgedFromStorage: true,
        },
      );
    }

    const baseSafeName = sanitizeFileName(path.basename(row.original_key));
    const safeFileName = baseSafeName.toLowerCase().endsWith('.glb')
      ? baseSafeName
      : `${baseSafeName.replace(/\.[^.]+$/, '') || 'model'}.glb`;
    const publicBucket = config.infra.buckets.public;
    const finalGlbKey =
      row.original_key.toLowerCase().startsWith('models3d/') && safeFileName === baseSafeName
        ? row.original_key
        : `models3d/${assetId}/${safeFileName}`;
    if (row.bucket_name !== publicBucket || finalGlbKey !== row.original_key) {
      await storage.putObject(publicBucket, finalGlbKey, buffer, 'model/gltf-binary');
      await storage.deleteObject(row.bucket_name, row.original_key).catch(() => undefined);
    }
    const publicPreviewUrl = buildPublicObjectUrl(publicBucket, finalGlbKey);
    const variants: Record<string, MediaVariantEntry> = {
      model3d: {
        key: finalGlbKey,
        url: publicPreviewUrl,
        mimeType: 'model/gltf-binary',
        sizeBytes: buffer.length,
      },
      preview_url: publicPreviewUrl,
    };
    await db.query(
      `
      UPDATE media_assets
      SET
        bucket_name = $2,
        original_key = $3,
        mime_type = 'model/gltf-binary',
        size_bytes = $4,
        variants_jsonb = $5::jsonb,
        status = 'READY',
        rejection_reason = NULL
      WHERE id = $1
      `,
      [assetId, publicBucket, finalGlbKey, buffer.length, JSON.stringify(variants)],
    );

    const readyRow = await fetchJoinedAssetRow(assetId);
    if (!readyRow) {
      throw new MediaApiException(
        HttpStatus.INTERNAL_SERVER_ERROR,
        ErrorCode.INTERNAL_ERROR,
        'Failed to reload finalized 3D GLB asset.',
      );
    }
    return mapRowToDto(readyRow);
  }

  const magic = detectMagicBytes(buffer);
  const isVideoAsset = row.asset_type === MediaAssetType.HERO_VIDEO;
  const isPaymentAdviceAsset = row.asset_type === MediaAssetType.PAYMENT_ADVICE;
  const isPaymentAdvicePdf = isPaymentAdviceAsset && isPdfMagicBytes(buffer);
  const magicValid = isVideoAsset
    ? magic.valid && magic.kind === 'video'
    : isPaymentAdvicePdf || (magic.valid && magic.kind === 'image');
  const verifiedMimeType = isPaymentAdvicePdf ? 'application/pdf' : magic.mimeType;

  if (!magicValid || !verifiedMimeType) {
    await purgeRawAndReject(
      assetId,
      row.bucket_name,
      row.original_key,
      'INVALID_MAGIC_BYTES',
      { sizeBytes: buffer.length },
    );
    throw new MediaApiException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.INVALID_MAGIC_BYTES,
      isVideoAsset
        ? 'Tệp video giả mạo hoặc không đúng chữ ký nhị phân (Magic Bytes MP4/WebM). Tệp đã bị xóa khỏi MinIO. / Invalid video Magic Bytes.'
        : 'Tệp giả mạo định dạng: chữ ký nhị phân (Magic Bytes) không khớp JPEG, PNG hoặc WebP. Tệp đã bị xóa khỏi MinIO. / Spoofed file rejected: Magic Bytes do not match JPEG, PNG, or WebP.',
      {
        assetId,
        bucketName: row.bucket_name,
        objectKey: row.original_key,
        declaredMimeType: row.mime_type,
        purgedFromStorage: true,
      },
    );
  }

  if (isVideoAsset) {
    const safeFileName = sanitizeFileName(path.basename(row.original_key));
    const finalVideoKey = row.original_key.toLowerCase().startsWith('raw/')
      ? `videos/${assetId}/${safeFileName}`
      : row.original_key;
    if (finalVideoKey !== row.original_key) {
      await storage.putObject(row.bucket_name, finalVideoKey, buffer, verifiedMimeType);
      await storage.deleteObject(row.bucket_name, row.original_key).catch(() => undefined);
    }
    const publicPreviewUrl = buildPublicObjectUrl(row.bucket_name, finalVideoKey);
    const variants: Record<string, MediaVariantEntry> = {
      video: {
        key: finalVideoKey,
        url: publicPreviewUrl,
        mimeType: verifiedMimeType,
        sizeBytes: buffer.length,
      },
      preview_url: publicPreviewUrl,
    };
    await db.query(
      `
      UPDATE media_assets
      SET
        original_key = $2,
        mime_type = $3,
        size_bytes = $4,
        variants_jsonb = $5::jsonb,
        status = 'READY',
        rejection_reason = NULL
      WHERE id = $1
      `,
      [assetId, finalVideoKey, verifiedMimeType, buffer.length, JSON.stringify(variants)],
    );

    const readyRow = await fetchJoinedAssetRow(assetId);
    if (!readyRow) {
      throw new MediaApiException(
        HttpStatus.INTERNAL_SERVER_ERROR,
        ErrorCode.INTERNAL_ERROR,
        'Failed to reload finalized video asset.',
      );
    }
    return mapRowToDto(readyRow);
  }

  // SEC-COM-09: PAYMENT_ADVICE strictly stays inside private atelier-documents bucket
  if (isPaymentAdviceAsset) {
    const privateDocsBucket = getPrivateDocumentsBucket();
    const safeFileName = sanitizeFileName(path.basename(row.original_key));
    const targetPrivateKey = row.original_key.startsWith('payment-advice/')
      ? row.original_key
      : `payment-advice/${assetId}/${safeFileName}`;

    let finalWidth: number | null = null;
    let finalHeight: number | null = null;
    let finalHasAlpha = false;
    let dominantHex: string | null = null;

    if (!isPaymentAdvicePdf) {
      let inspection: Awaited<ReturnType<typeof inspectAspectAndAlpha>>;
      try {
        inspection = await inspectAspectAndAlpha(buffer);
      } catch (decodeErr: unknown) {
        await purgeRawAndReject(
          assetId,
          row.bucket_name,
          row.original_key,
          'INVALID_MAGIC_BYTES',
          { sizeBytes: buffer.length },
        );
        throw new MediaApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.INVALID_MAGIC_BYTES,
          'Tệp ảnh chứng từ bị hỏng hoặc không thể giải mã hợp lệ. / Corrupted payment advice image payload.',
          {
            assetId,
            bucketName: row.bucket_name,
            objectKey: row.original_key,
            reason: decodeErr instanceof Error ? decodeErr.message : String(decodeErr),
            purgedFromStorage: true,
          },
        );
      }
      finalWidth = inspection.width;
      finalHeight = inspection.height;
      finalHasAlpha = inspection.hasRealAlpha;
      dominantHex = await computeDominantHex(buffer);
    }

    // Always re-write via putObject so payment-advice bytes are sealed with AES-256-GCM at rest
    await storage.putObject(privateDocsBucket, targetPrivateKey, buffer, verifiedMimeType);
    if (row.bucket_name !== privateDocsBucket || targetPrivateKey !== row.original_key) {
      await storage.deleteObject(row.bucket_name, row.original_key).catch(() => undefined);
    }

    const privateInternalRef = `/internal/media/private-documents?bucket=${encodeURIComponent(privateDocsBucket)}&objectKey=${encodeURIComponent(targetPrivateKey)}`;
    const variants: Record<string, MediaVariantEntry> = {
      private_document: {
        key: targetPrivateKey,
        url: privateInternalRef,
        ...(finalWidth ? { width: finalWidth } : {}),
        ...(finalHeight ? { height: finalHeight } : {}),
        mimeType: verifiedMimeType,
        sizeBytes: buffer.length,
      },
    };

    await db.query(
      `
      UPDATE media_assets
      SET
        bucket_name = $2,
        original_key = $3,
        mime_type = $4,
        size_bytes = $5,
        width = $6,
        height = $7,
        has_alpha = $8,
        dominant_hex = $9,
        variants_jsonb = $10::jsonb,
        status = 'READY',
        rejection_reason = NULL
      WHERE id = $1
      `,
      [
        assetId,
        privateDocsBucket,
        targetPrivateKey,
        verifiedMimeType,
        buffer.length,
        finalWidth,
        finalHeight,
        finalHasAlpha,
        dominantHex,
        JSON.stringify(variants),
      ],
    );

    const readyRow = await fetchJoinedAssetRow(assetId);
    if (!readyRow) {
      throw new MediaApiException(
        HttpStatus.INTERNAL_SERVER_ERROR,
        ErrorCode.INTERNAL_ERROR,
        'Failed to reload finalized private payment advice asset.',
      );
    }
    return mapRowToDto(readyRow);
  }

  let inspection: Awaited<ReturnType<typeof inspectAspectAndAlpha>>;
  try {
    inspection = await inspectAspectAndAlpha(buffer);
  } catch (decodeErr: unknown) {
    await purgeRawAndReject(
      assetId,
      row.bucket_name,
      row.original_key,
      'INVALID_MAGIC_BYTES',
      { sizeBytes: buffer.length },
    );
    throw new MediaApiException(
      HttpStatus.BAD_REQUEST,
      ErrorCode.INVALID_MAGIC_BYTES,
      'Tệp ảnh bị hỏng hoặc không thể giải mã hợp lệ. Tệp đã bị xóa khỏi MinIO. / Corrupted or unreadable image payload.',
      {
        assetId,
        bucketName: row.bucket_name,
        objectKey: row.original_key,
        reason: decodeErr instanceof Error ? decodeErr.message : String(decodeErr),
        purgedFromStorage: true,
      },
    );
  }

  const [dominantHex, computedBoundingBox] = await Promise.all([
    computeDominantHex(buffer),
    computePixelBoundingBox(buffer),
  ]);
  const publicBucket = config.infra.buckets.public;
  const garmentsBucket = config.infra.buckets.garments;

  let variants: Record<string, MediaVariantEntry> = {};
  let finalWidth = inspection.width;
  let finalHeight = inspection.height;
  let finalHasAlpha = inspection.hasRealAlpha;
  let publishedBucket: 'atelier-public' | 'atelier-garments' = 'atelier-public';
  let publishedKey = row.original_key;

  if (
    row.asset_type === MediaAssetType.RACK_CUTOUT_2_3 ||
    row.asset_type === MediaAssetType.STUDIO_LAYER_2_3 ||
    row.asset_type === MediaAssetType.PACKAGING_LAYER
  ) {
    const requiresStrictCutout =
      row.asset_type === MediaAssetType.RACK_CUTOUT_2_3 ||
      row.asset_type === MediaAssetType.STUDIO_LAYER_2_3;

    if (requiresStrictCutout && (!inspection.aspectValid || !inspection.hasRealAlpha)) {
      const reasonsVi: string[] = [];
      const reasonsEn: string[] = [];

      if (!inspection.aspectValid) {
        const pct = (inspection.aspectDeviationPct * 100).toFixed(2);
        reasonsVi.push(
          `Tỷ lệ khung hình ${inspection.width}x${inspection.height} (${inspection.aspectRatio.toFixed(4)}) lệch ${pct}% so với chuẩn 2:3 (cho phép tối đa 2%, phạm vi [0.6533, 0.6800])`,
        );
        reasonsEn.push(
          `Aspect ratio ${inspection.width}x${inspection.height} (${inspection.aspectRatio.toFixed(4)}) deviates ${pct}% from required 2:3 (max 2% tolerance)`,
        );
      }

      if (!inspection.hasRealAlpha) {
        reasonsVi.push(
          `Ảnh thiếu kênh trong suốt nền thật (hasAlpha=${String(inspection.hasAlphaMetadata)}, số góc trong suốt=${inspection.transparentCorners}/4, yêu cầu tối thiểu 3/4 góc có alpha < 10)`,
        );
        reasonsEn.push(
          `Image lacks genuine alpha transparency (hasAlpha=${String(inspection.hasAlphaMetadata)}, transparentCorners=${inspection.transparentCorners}/4, requires >= 3/4 corners with alpha < 10)`,
        );
      }

      const combinedReason = `${reasonsVi.join('; ')}. / ${reasonsEn.join('; ')}.`;
      await purgeRawAndReject(assetId, row.bucket_name, row.original_key, combinedReason, {
        sizeBytes: buffer.length,
        width: inspection.width,
        height: inspection.height,
        hasAlpha: inspection.hasRealAlpha,
      });

      throw new MediaApiException(
        HttpStatus.UNPROCESSABLE_ENTITY,
        ErrorCode.INVALID_ASPECT_OR_ALPHA,
        combinedReason,
        {
          assetId,
          assetType: row.asset_type,
          bucketName: row.bucket_name,
          objectKey: row.original_key,
          width: inspection.width,
          height: inspection.height,
          aspectRatio: Number(inspection.aspectRatio.toFixed(4)),
          expectedAspectRatio: '2:3 (0.6667 ± 2%)',
          hasAlphaMetadata: inspection.hasAlphaMetadata,
          transparentCorners: inspection.transparentCorners,
          cornerAlphas: inspection.cornerAlphas,
          purgedFromStorage: true,
        },
      );
    }

    const generated = await generateRackCutoutVariants(buffer);
    const key480 = `variants/${assetId}/480w.webp`;
    const key720 = `variants/${assetId}/720w.webp`;

    await Promise.all([
      storage.putObject(publicBucket, key480, generated.w480.buffer, generated.w480.mimeType),
      storage.putObject(publicBucket, key720, generated.w720.buffer, generated.w720.mimeType),
    ]);

    const url480 = buildPublicObjectUrl(publicBucket, key480);
    const url720 = buildPublicObjectUrl(publicBucket, key720);

    variants = {
      '480w': {
        key: key480,
        url: url480,
        width: generated.w480.width,
        height: generated.w480.height,
        mimeType: generated.w480.mimeType,
        sizeBytes: generated.w480.sizeBytes,
      },
      '720w': {
        key: key720,
        url: url720,
        width: generated.w720.width,
        height: generated.w720.height,
        mimeType: generated.w720.mimeType,
        sizeBytes: generated.w720.sizeBytes,
      },
      preview_url: url720,
    };

    finalHasAlpha = inspection.hasAlphaMetadata;
    publishedBucket = 'atelier-public';
    publishedKey = key720;

    const anchorX = opts.hangerAnchorX ?? DEFAULT_HANGER_ANCHOR_X;
    const anchorY = opts.hangerAnchorY ?? DEFAULT_HANGER_ANCHOR_Y;
    const boundingBox =
      opts.boundingBoxJsonb !== undefined ? opts.boundingBoxJsonb : computedBoundingBox;
    const layerZHint = opts.layerZHint ?? DEFAULT_LAYER_Z_HINT;

    await db.query(
      `
      INSERT INTO asset_spatial_metadata (
        asset_id, hanger_anchor_x, hanger_anchor_y, bounding_box_jsonb, layer_z_hint, updated_at
      )
      VALUES ($1, $2, $3, $4::jsonb, $5, NOW())
      ON CONFLICT (asset_id) DO UPDATE SET
        hanger_anchor_x = EXCLUDED.hanger_anchor_x,
        hanger_anchor_y = EXCLUDED.hanger_anchor_y,
        bounding_box_jsonb = EXCLUDED.bounding_box_jsonb,
        layer_z_hint = EXCLUDED.layer_z_hint,
        updated_at = NOW()
      `,
      [assetId, anchorX, anchorY, boundingBox ? JSON.stringify(boundingBox) : null, layerZHint],
    );
  } else if (row.asset_type === MediaAssetType.TRYON_FLAT_3_4) {
    const generated = await generateTryOnFlatLayVariants(buffer);
    const flatKey = `garments/${assetId}/flat_768x1024.webp`;
    const previewKey = `variants/${assetId}/flat_preview_768x1024.webp`;
    const key720 = `variants/${assetId}/720w.webp`;

    await Promise.all([
      storage.putObject(
        garmentsBucket,
        flatKey,
        generated.flat768x1024.buffer,
        generated.flat768x1024.mimeType,
      ),
      storage.putObject(
        publicBucket,
        previewKey,
        generated.preview768x1024.buffer,
        generated.preview768x1024.mimeType,
      ),
      storage.putObject(
        publicBucket,
        key720,
        generated.w720.buffer,
        generated.w720.mimeType,
      ),
    ]);

    const flatUrl = buildInternalMinioUrl(garmentsBucket, flatKey);
    const previewUrl = buildPublicObjectUrl(publicBucket, previewKey);
    const url720 = buildPublicObjectUrl(publicBucket, key720);

    variants = {
      flat_768x1024: {
        key: flatKey,
        url: flatUrl,
        width: generated.flat768x1024.width,
        height: generated.flat768x1024.height,
        mimeType: generated.flat768x1024.mimeType,
        sizeBytes: generated.flat768x1024.sizeBytes,
      },
      '720w': {
        key: key720,
        url: url720,
        width: generated.w720.width,
        height: generated.w720.height,
        mimeType: generated.w720.mimeType,
        sizeBytes: generated.w720.sizeBytes,
      },
      preview_url: previewUrl,
    };

    finalWidth = generated.flat768x1024.width;
    finalHeight = generated.flat768x1024.height;
    finalHasAlpha = false;
    publishedBucket = 'atelier-garments';
    publishedKey = flatKey;
  } else {
    const generated = await generateLookbookVariants(buffer);
    const key960 = `variants/${assetId}/960w.webp`;
    const key1600 = `variants/${assetId}/1600w.webp`;

    await Promise.all([
      storage.putObject(publicBucket, key960, generated.w960.buffer, generated.w960.mimeType),
      storage.putObject(
        publicBucket,
        key1600,
        generated.w1600.buffer,
        generated.w1600.mimeType,
      ),
    ]);

    const url960 = buildPublicObjectUrl(publicBucket, key960);
    const url1600 = buildPublicObjectUrl(publicBucket, key1600);

    variants = {
      '960w': {
        key: key960,
        url: url960,
        width: generated.w960.width,
        height: generated.w960.height,
        mimeType: generated.w960.mimeType,
        sizeBytes: generated.w960.sizeBytes,
      },
      '1600w': {
        key: key1600,
        url: url1600,
        width: generated.w1600.width,
        height: generated.w1600.height,
        mimeType: generated.w1600.mimeType,
        sizeBytes: generated.w1600.sizeBytes,
      },
      preview_url: url960,
    };

    publishedBucket = 'atelier-public';
    publishedKey = key1600;
  }

  await db.transaction(async (tx) => {
    if (
      row.asset_type === MediaAssetType.TRYON_FLAT_3_4 ||
      row.asset_type === MediaAssetType.LOOKBOOK_PHOTO
    ) {
      const anchorX = opts.hangerAnchorX ?? DEFAULT_HANGER_ANCHOR_X;
      const anchorY = opts.hangerAnchorY ?? DEFAULT_HANGER_ANCHOR_Y;
      const boundingBox =
        opts.boundingBoxJsonb !== undefined ? opts.boundingBoxJsonb : computedBoundingBox;
      const layerZHint = opts.layerZHint ?? DEFAULT_LAYER_Z_HINT;

      await tx.query(
        `
        INSERT INTO asset_spatial_metadata (
          asset_id, hanger_anchor_x, hanger_anchor_y, bounding_box_jsonb, layer_z_hint, updated_at
        )
        VALUES ($1, $2, $3, $4::jsonb, $5, NOW())
        ON CONFLICT (asset_id) DO UPDATE SET
          hanger_anchor_x = EXCLUDED.hanger_anchor_x,
          hanger_anchor_y = EXCLUDED.hanger_anchor_y,
          bounding_box_jsonb = EXCLUDED.bounding_box_jsonb,
          layer_z_hint = EXCLUDED.layer_z_hint,
          updated_at = NOW()
        `,
        [assetId, anchorX, anchorY, boundingBox ? JSON.stringify(boundingBox) : null, layerZHint],
      );
    }

    await tx.query(
      `
      UPDATE media_assets
      SET
        mime_type = $2,
        size_bytes = $3,
        width = $4,
        height = $5,
        has_alpha = $6,
        dominant_hex = $7,
        variants_jsonb = $8::jsonb,
        status = 'READY',
        rejection_reason = NULL
      WHERE id = $1
      `,
      [
        assetId,
        magic.mimeType,
        buffer.length,
        finalWidth,
        finalHeight,
        finalHasAlpha,
        dominantHex,
        JSON.stringify(variants),
      ],
    );
  });

  // V-22: Purge staging raw/ upload (contains unstripped EXIF/GPS) non-fatally once clean variants are finalized
  if (
    row.original_key.toLowerCase().startsWith('raw/') &&
    (row.bucket_name !== publishedBucket || row.original_key !== publishedKey)
  ) {
    await storage.deleteObject(row.bucket_name, row.original_key).catch(() => undefined);
  }

  const eventPayload: MediaAssetProcessedPayload = {
    assetId,
    productId: opts.productId ?? 'unassigned',
    ...(opts.variantId ? { variantId: opts.variantId } : {}),
    bucket: publishedBucket,
    objectKey: publishedKey,
    assetType: mapAssetTypeToEventType(row.asset_type),
    widthPx: finalWidth,
    heightPx: finalHeight,
    hasAlphaChannel: finalHasAlpha,
    autoAttachAsTryOnGarment: false,
    requiresHumanApproval: true,
  };
  await eventPublisher.publishMediaAssetProcessed(eventPayload, actor.correlationId);

  const updatedRow = await fetchJoinedAssetRow(assetId);
  if (!updatedRow) {
    throw new MediaApiException(
      HttpStatus.INTERNAL_SERVER_ERROR,
      ErrorCode.INTERNAL_ERROR,
      'Failed to reload finalized media asset.',
    );
  }

  return mapRowToDto(updatedRow);
}

export async function executeValidateGarmentPipeline(params: {
  input: ValidateGarmentInput;
  actor: { supplierId: string | null };
  config: MediaPipelineConfig;
  storage: MinioStorageService;
  isPrivateProtectedBucket: (bucket: string) => boolean;
  fetchJoinedAssetRow: (assetId: string) => Promise<MediaAssetJoinedRow | null>;
}): Promise<ValidateGarmentServiceResult> {
  const {
    input,
    actor,
    config,
    storage,
    isPrivateProtectedBucket,
    fetchJoinedAssetRow,
  } = params;

  if (Buffer.isBuffer(input.buffer)) {
    if (input.buffer.length === 0) {
      return {
        isValid: false,
        qualityScore: 0,
        detectedAspectRatio: 'unknown',
        width: 0,
        height: 0,
        aspectRatio: 0,
        hasAlpha: false,
        cornerTransparencyRatio: 0,
        sharpnessScore: 0,
        contrastScore: 0,
        edgeClipped: false,
        warnings: ['Tệp ảnh rỗng (0 bytes) — không thể kiểm định cho Phòng Thử Đồ AI.'],
        metrics: {
          magicBytesValid: false,
          detectedFormat: null,
          mimeType: null,
          sizeBytes: 0,
          aspectDeviationPct: 100,
          laplacianVariance: 0,
          luminanceStdDev: 0,
          maxBorderTouchRatio: 0,
          borderTouchRatios: { top: 0, bottom: 0, left: 0, right: 0 },
          transparentCornerPixels: 0,
          totalCornerPixels: 0,
          corrupted: false,
        },
        resolvedAssetId: null,
        source: 'buffer',
      };
    }

    if (input.buffer.length > config.maxUploadBytes) {
      throw new MediaApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Kích thước tệp vượt quá giới hạn tối đa 10MB. / File size exceeds 10MB limit.',
        { sizeBytes: input.buffer.length, maxUploadBytes: config.maxUploadBytes },
      );
    }

    const analysis = await analyzeGarmentImage(input.buffer);
    return {
      ...analysis,
      resolvedAssetId: null,
      source: 'buffer',
    };
  }

  if (input.assetId && input.assetId.trim().length > 0) {
    const assetId = input.assetId.trim();
    const row = await fetchJoinedAssetRow(assetId);
    if (!row) {
      throw new MediaApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy tài nguyên media "${assetId}" để kiểm định ảnh trang phục.`,
      );
    }
    if (actor.supplierId && row.supplier_id !== actor.supplierId) {
      throw new MediaApiException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        'Bạn không có quyền kiểm định tài nguyên media của nhà cung cấp khác.',
      );
    }
    let storedBuffer = await storage.getObjectBuffer(row.bucket_name, row.original_key);
    if (!storedBuffer && row.variants_jsonb) {
      const variants =
        typeof row.variants_jsonb === 'string'
          ? (JSON.parse(row.variants_jsonb) as Record<string, MediaVariantEntry>)
          : (row.variants_jsonb as Record<string, MediaVariantEntry>);
      const variantKey = (v?: MediaVariantEntry): string | undefined =>
        v && typeof v === 'object' ? v.key : undefined;
      const candidates: Array<{ bucket: string; key?: string }> = [
        { bucket: config.infra.buckets.garments, key: variantKey(variants.flat_768x1024) },
        { bucket: config.infra.buckets.public, key: variantKey(variants['720w']) },
        { bucket: config.infra.buckets.public, key: variantKey(variants['1600w']) },
        { bucket: config.infra.buckets.public, key: variantKey(variants['960w']) },
      ];
      for (const candidate of candidates) {
        if (!candidate.key) continue;
        storedBuffer = await storage.getObjectBuffer(candidate.bucket, candidate.key);
        if (storedBuffer) break;
      }
    }
    if (!storedBuffer) {
      return {
        isValid: false,
        qualityScore: 0,
        detectedAspectRatio: 'unknown',
        width: 0,
        height: 0,
        aspectRatio: 0,
        hasAlpha: false,
        cornerTransparencyRatio: 0,
        sharpnessScore: 0,
        contrastScore: 0,
        edgeClipped: false,
        warnings: [
          `Không tìm thấy tệp ảnh gốc (${row.bucket_name}/${row.original_key}) trên MinIO để phân tích nhị phân.`,
        ],
        metrics: {
          magicBytesValid: false,
          detectedFormat: null,
          mimeType: null,
          sizeBytes: 0,
          aspectDeviationPct: 100,
          laplacianVariance: 0,
          luminanceStdDev: 0,
          maxBorderTouchRatio: 0,
          borderTouchRatios: { top: 0, bottom: 0, left: 0, right: 0 },
          transparentCornerPixels: 0,
          totalCornerPixels: 0,
          corrupted: false,
        },
        resolvedAssetId: row.id,
        source: 'asset',
      };
    }
    const analysis = await analyzeGarmentImage(storedBuffer);
    return {
      ...analysis,
      resolvedAssetId: row.id,
      source: 'asset',
    };
  }

  if (input.bucket && input.objectKey) {
    const cleanBucket = input.bucket.trim();
    const cleanKey = input.objectKey.trim().replace(/^\/+/, '');
    if (isPrivateProtectedBucket(cleanBucket)) {
      throw new MediaApiException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        'Không được phép kiểm định trực tiếp đối tượng trong bucket riêng tư (atelier-private-tryon / atelier-documents).',
      );
    }
    const allowedBuckets = new Set([
      config.infra.buckets.public,
      config.infra.buckets.garments,
    ]);
    if (!allowedBuckets.has(cleanBucket) || isUnsafeObjectKey(cleanKey)) {
      throw new MediaApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Bucket hoặc objectKey không hợp lệ để kiểm định ảnh trang phục.',
      );
    }
    const storedBuffer = await storage.getObjectBuffer(cleanBucket, cleanKey);
    if (!storedBuffer) {
      return {
        isValid: false,
        qualityScore: 0,
        detectedAspectRatio: 'unknown',
        width: 0,
        height: 0,
        aspectRatio: 0,
        hasAlpha: false,
        cornerTransparencyRatio: 0,
        sharpnessScore: 0,
        contrastScore: 0,
        edgeClipped: false,
        warnings: [
          `Không tìm thấy tệp ảnh "${cleanBucket}/${cleanKey}" trên MinIO để phân tích nhị phân.`,
        ],
        metrics: {
          magicBytesValid: false,
          detectedFormat: null,
          mimeType: null,
          sizeBytes: 0,
          aspectDeviationPct: 100,
          laplacianVariance: 0,
          luminanceStdDev: 0,
          maxBorderTouchRatio: 0,
          borderTouchRatios: { top: 0, bottom: 0, left: 0, right: 0 },
          transparentCornerPixels: 0,
          totalCornerPixels: 0,
          corrupted: false,
        },
        resolvedAssetId: null,
        source: 'storage',
      };
    }
    const analysis = await analyzeGarmentImage(storedBuffer);
    return {
      ...analysis,
      resolvedAssetId: null,
      source: 'storage',
    };
  }

  throw new MediaApiException(
    HttpStatus.BAD_REQUEST,
    ErrorCode.VALIDATION_ERROR,
    'Vui lòng gửi tệp ảnh (multipart "file", raw image body, JSON "imageBase64"/"fileBase64") hoặc "assetId"/"bucket"+"objectKey".',
  );
}

export async function executeStoreDualTierChatProof(params: {
  input: StoreDualTierChatProofInput;
  actor: { correlationId: string };
  config: MediaPipelineConfig;
  storage: MinioStorageService;
  chatSanitizer: ChatImageSanitizerService;
  privateDocumentsBucket: string;
  logger: ReturnType<typeof createLogger>;
}): Promise<DualTierChatProofStoreResponse> {
  const {
    input,
    actor,
    config,
    storage,
    chatSanitizer,
    privateDocumentsBucket,
    logger,
  } = params;

  const combinedTextHint = [
    input.extractedTextHint,
    input.ocrText,
    input.orderCode ? `ORD_REF: ${input.orderCode}` : null,
  ]
    .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    .join('\n');

  const sanitized = await chatSanitizer.sanitizeChatImageForDualStore(input.imageBuffer, {
    blurRegions: input.blurRegions,
    blurSigma: input.blurSigma,
    imageCategoryHint: input.imageCategoryHint,
    extractedTextHint: combinedTextHint || null,
    ocrText: input.ocrText ?? null,
  });

  const isSensitiveIdCard =
    sanitized.imageCategory === 'SENSITIVE_ID_CARD' ||
    sanitized.proofCategory === ChatImageProofCategory.SENSITIVE_ID_CARD;

  const effectiveCategory: ChatImageProofCategory = isSensitiveIdCard
    ? ChatImageProofCategory.SENSITIVE_ID_CARD
    : (sanitized.proofCategory ??
      (input.storeDualOriginal !== false
        ? ChatImageProofCategory.PAYMENT_OR_RECEIPT_PROOF
        : ChatImageProofCategory.GARMENT_PHOTO));

  const safeSessionId = sanitizeChatPathSegment(input.sessionId, 'anonymous-session');
  const safeAttachmentId = sanitizeChatPathSegment(
    input.attachmentId ?? input.messageId,
    randomUUID(),
  );

  const redactedBucket = config.infra.buckets.privateTryOn || 'atelier-private-tryon';

  const redactedObjectKey = input.customRedactedObjectKey?.trim()
    ? validateSafePrivateChatObjectKey(input.customRedactedObjectKey)
    : `chat-proofs/redacted/${safeSessionId}/${safeAttachmentId}.png`;

  if (isSensitiveIdCard) {
    // Security Invariant: NEVER store unredacted original buffer for SENSITIVE_ID_CARD
    await storage.putObject(
      redactedBucket,
      redactedObjectKey,
      sanitized.sanitizedBuffer,
      'image/png',
    );

    logger.info(
      {
        correlationId: actor.correlationId,
        imageCategory: effectiveCategory,
        detectedRotationDeg: sanitized.detectedRotationDeg,
        redactedBucket,
        redactedObjectKey,
        originalStored: false,
      },
      'Stored full-RAM-blurred SENSITIVE_ID_CARD proof with ZERO original persisted',
    );

    return DualTierChatProofStoreResponseSchema.parse({
      imageCategory: ChatImageProofCategory.SENSITIVE_ID_CARD,
      piiRedacted: true,
      exifStripped: true,
      detectedRotationDeg: sanitized.detectedRotationDeg,
      redactedBucket,
      redactedObjectKey,
      redactedUrl: null,
      originalPrivateBucket: null,
      originalPrivateObjectKey: null,
      viewLevel: ChatProofViewLevel.PARTIAL_STAFF_REDACTED,
      redactedRegions: sanitized.redactedRegions,
      detectedQrPayloads: sanitized.detectedQrPayloads,
      receiptVerifyTokens: [],
      extractedOrderCodes: [],
      extractedReceiptNumbers: [],
      width: sanitized.width,
      height: sanitized.height,
      byteSize: sanitized.sanitizedBuffer.length,
      mimeType: 'image/png',
    });
  }

  let redactedPngBuffer = sanitized.sanitizedBuffer;
  let piiRedacted = sanitized.piiRedacted;
  const redactedRegions = [...sanitized.redactedRegions];

  if (Array.isArray(input.redactedRegionsHint)) {
    for (const region of input.redactedRegionsHint) {
      const cleanRegion = String(region ?? '').trim();
      if (cleanRegion && !redactedRegions.includes(cleanRegion)) {
        redactedRegions.push(cleanRegion);
      }
    }
  }

  if (Buffer.isBuffer(input.redactedImageBuffer) && input.redactedImageBuffer.length >= 12) {
    if (input.redactedImageBuffer.length > config.maxUploadBytes) {
      throw new MediaApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Kích thước redactedImageBase64 vượt quá giới hạn tối đa 10MB.',
      );
    }
    const redactedMagic = detectMagicBytes(input.redactedImageBuffer);
    if (!redactedMagic.valid || redactedMagic.kind !== 'image') {
      throw new MediaApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Ảnh redactedImageBase64 sai Magic Bytes (yêu cầu PNG, JPEG hoặc WebP). / Invalid redacted image Magic Bytes.',
      );
    }
    try {
      const redactedMeta = await sharp(input.redactedImageBuffer, {
        failOn: 'none',
        limitInputPixels: MAX_SAFE_IMAGE_PIXELS,
      }).metadata();
      assertSafeImagePixelDimensions(redactedMeta.width, redactedMeta.height);
      redactedPngBuffer = await sharp(input.redactedImageBuffer, {
        failOn: 'none',
        limitInputPixels: MAX_SAFE_IMAGE_PIXELS,
      })
        .rotate()
        .toColourspace('srgb')
        .png({ compressionLevel: 1 })
        .toBuffer();
      piiRedacted = true;
      if (!redactedRegions.includes('OCR_PII_MASK')) {
        redactedRegions.push('OCR_PII_MASK');
      }
    } catch (err: unknown) {
      if (err instanceof BadRequestException || err instanceof MediaApiException) {
        throw err;
      }
      throw new MediaApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Không thể giải mã ảnh redactedImageBase64.',
      );
    }
  } else if (redactedRegions.length > 0) {
    piiRedacted = true;
  }

  const shouldStoreDualOriginal =
    input.storeDualOriginal !== false &&
    effectiveCategory !== ChatImageProofCategory.INVALID_OR_UNREADABLE &&
    Buffer.isBuffer(sanitized.cleanOriginalPngBuffer) &&
    sanitized.cleanOriginalPngBuffer.length > 0;

  const originalObjectKey = shouldStoreDualOriginal
    ? input.customOriginalObjectKey?.trim()
      ? validateSafePrivateChatObjectKey(input.customOriginalObjectKey)
      : `chat-proofs/original/${safeSessionId}/${safeAttachmentId}.png`
    : null;

  await Promise.all([
    storage.putObject(redactedBucket, redactedObjectKey, redactedPngBuffer, 'image/png'),
    ...(shouldStoreDualOriginal && originalObjectKey && sanitized.cleanOriginalPngBuffer
      ? [
          storage.putObject(
            privateDocumentsBucket,
            originalObjectKey,
            sanitized.cleanOriginalPngBuffer,
            'image/png',
          ),
        ]
      : []),
  ]);

  const originalPrivateBucket =
    shouldStoreDualOriginal && originalObjectKey ? privateDocumentsBucket : null;
  const viewLevel =
    shouldStoreDualOriginal && originalObjectKey
      ? ChatProofViewLevel.PARTIAL_STAFF_REDACTED
      : ChatProofViewLevel.LEGACY_REDACTED_ONLY;
  const redactedUrl = `/internal/media/private-documents?bucket=${encodeURIComponent(redactedBucket)}&objectKey=${encodeURIComponent(redactedObjectKey)}`;

  logger.info(
    {
      correlationId: actor.correlationId,
      imageCategory: effectiveCategory,
      detectedRotationDeg: sanitized.detectedRotationDeg,
      redactedBucket,
      redactedObjectKey,
      originalPrivateBucket,
      originalPrivateObjectKey: originalObjectKey,
      extractedOrderCodesCount: sanitized.extractedOrderCodes.length,
      extractedReceiptNumbersCount: sanitized.extractedReceiptNumbers.length,
    },
    'Stored dual-tier chat proof in private buckets',
  );

  return DualTierChatProofStoreResponseSchema.parse({
    imageCategory: effectiveCategory,
    piiRedacted,
    exifStripped: true,
    detectedRotationDeg: sanitized.detectedRotationDeg,
    redactedBucket,
    redactedObjectKey,
    redactedUrl,
    originalPrivateBucket,
    originalPrivateObjectKey: originalObjectKey,
    viewLevel,
    redactedRegions,
    detectedQrPayloads: sanitized.detectedQrPayloads,
    receiptVerifyTokens: sanitized.receiptVerifyTokens,
    extractedOrderCodes: sanitized.extractedOrderCodes,
    extractedReceiptNumbers: sanitized.extractedReceiptNumbers,
    width: sanitized.width,
    height: sanitized.height,
    byteSize: redactedPngBuffer.length,
    mimeType: 'image/png',
  });
}

export function assertAllowedPrivateChatDocumentBucket(params: {
  rawBucket: string | undefined;
  privateDocsBucket: string;
  privateTryOnBucket: string;
}): string {
  const { rawBucket, privateDocsBucket, privateTryOnBucket } = params;
  const resolvedBucket = rawBucket?.trim() || privateDocsBucket;
  if (resolvedBucket !== privateDocsBucket && resolvedBucket !== privateTryOnBucket) {
    throw new MediaApiException(
      HttpStatus.FORBIDDEN,
      ErrorCode.FORBIDDEN,
      `Bucket "${resolvedBucket}" không thuộc kho chứng từ chat riêng tư được phép truy cập nội bộ.`,
      { bucket: resolvedBucket },
    );
  }
  return resolvedBucket;
}

export async function getPrivateChatDocumentFromStorage(params: {
  rawBucket: string | undefined;
  rawObjectKey: string | undefined;
  privateDocsBucket: string;
  privateTryOnBucket: string;
  storage: MinioStorageService;
}): Promise<StoredObjectResult & { bucket: string; objectKey: string }> {
  const bucket = assertAllowedPrivateChatDocumentBucket({
    rawBucket: params.rawBucket,
    privateDocsBucket: params.privateDocsBucket,
    privateTryOnBucket: params.privateTryOnBucket,
  });
  const objectKey = validateSafePrivateChatObjectKey(params.rawObjectKey);
  const stored = await params.storage.getObjectWithMeta(bucket, objectKey);
  if (!stored) {
    throw new MediaApiException(
      HttpStatus.NOT_FOUND,
      ErrorCode.NOT_FOUND,
      'Không tìm thấy chứng từ gốc trong kho lưu trữ riêng tư.',
      { bucket, objectKey },
    );
  }
  return {
    ...stored,
    bucket,
    objectKey,
  };
}

export async function deletePrivateChatDocumentFromStorage(params: {
  rawBucket: string | undefined;
  rawObjectKey: string | undefined;
  privateDocsBucket: string;
  privateTryOnBucket: string;
  storage: MinioStorageService;
}): Promise<DeletePrivateChatDocumentResult> {
  const bucket = assertAllowedPrivateChatDocumentBucket({
    rawBucket: params.rawBucket,
    privateDocsBucket: params.privateDocsBucket,
    privateTryOnBucket: params.privateTryOnBucket,
  });
  const objectKey = validateSafePrivateChatObjectKey(params.rawObjectKey);
  await params.storage.deleteObject(bucket, objectKey);
  return {
    deleted: true,
    bucket,
    objectKey,
  };
}
