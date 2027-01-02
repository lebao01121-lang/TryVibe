import { z } from 'zod';

export const MediaAssetType = {
  RACK_CUTOUT_2_3: 'RACK_CUTOUT_2_3',
  STUDIO_LAYER_2_3: 'STUDIO_LAYER_2_3',
  PACKAGING_LAYER: 'PACKAGING_LAYER',
  TRYON_FLAT_3_4: 'TRYON_FLAT_3_4',
  LOOKBOOK_PHOTO: 'LOOKBOOK_PHOTO',
  HERO_VIDEO: 'HERO_VIDEO',
  HERO_POSTER: 'HERO_POSTER',
  EDITORIAL_PHOTO: 'EDITORIAL_PHOTO',
  PROMO_POSTER: 'PROMO_POSTER',
  PAYMENT_ADVICE: 'PAYMENT_ADVICE',
  GARMENT_MODEL_3D_GLB: 'GARMENT_MODEL_3D_GLB',
} as const;
export type MediaAssetType = (typeof MediaAssetType)[keyof typeof MediaAssetType];
export const MediaAssetTypeSchema = z.enum([
  MediaAssetType.RACK_CUTOUT_2_3,
  MediaAssetType.STUDIO_LAYER_2_3,
  MediaAssetType.PACKAGING_LAYER,
  MediaAssetType.TRYON_FLAT_3_4,
  MediaAssetType.LOOKBOOK_PHOTO,
  MediaAssetType.HERO_VIDEO,
  MediaAssetType.HERO_POSTER,
  MediaAssetType.EDITORIAL_PHOTO,
  MediaAssetType.PROMO_POSTER,
  MediaAssetType.PAYMENT_ADVICE,
  MediaAssetType.GARMENT_MODEL_3D_GLB,
]);

export const GARMENT_MODEL_3D_MAX_SIZE_BYTES = 15 * 1024 * 1024;
export const GARMENT_MODEL_3D_ALLOWED_MIME_TYPES = [
  'model/gltf-binary',
  'application/octet-stream',
] as const;
export type GarmentModel3dMimeType = (typeof GARMENT_MODEL_3D_ALLOWED_MIME_TYPES)[number];
export const GarmentModel3dMimeTypeSchema = z.enum(GARMENT_MODEL_3D_ALLOWED_MIME_TYPES);

export interface GlbBinaryInspectionResult {
  valid: boolean;
  reason?: string;
  version?: number;
  byteLength?: number;
  json?: Record<string, unknown>;
  binChunkOffset?: number;
  binChunkLength?: number;
}

const GLB_MAGIC_LE = 0x46546c67; // "glTF"
const GLB_CHUNK_JSON_LE = 0x4e4f534a; // "JSON"
const GLB_CHUNK_BIN_LE = 0x004e4942; // "BIN\0"

function hasForbiddenExternalGlbUri(root: Record<string, unknown>): boolean {
  const stack: unknown[] = [root];
  const seen = new Set<object>();
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object') continue;
    if (seen.has(cur)) continue;
    seen.add(cur);
    if (Array.isArray(cur)) {
      for (let i = 0; i < cur.length; i += 1) stack.push(cur[i]);
      continue;
    }
    const rec = cur as Record<string, unknown>;
    if (rec.uri !== undefined && rec.uri !== null) {
      if (typeof rec.uri !== 'string' || !/^data:/i.test(rec.uri)) return true;
    }
    for (const val of Object.values(rec)) {
      if (val && typeof val === 'object') stack.push(val);
    }
  }
  return false;
}

export function inspectGlbBinaryHeaderAndJson(
  bytes: Uint8Array,
  maxBytes: number = GARMENT_MODEL_3D_MAX_SIZE_BYTES,
): GlbBinaryInspectionResult {
  if (!(bytes instanceof Uint8Array)) {
    return { valid: false, reason: 'INVALID_BYTE_ARRAY' };
  }
  const byteLength = bytes.byteLength;
  if (byteLength < 20) {
    return { valid: false, reason: 'GLB_TOO_SMALL', byteLength };
  }
  if (byteLength > maxBytes) {
    return { valid: false, reason: 'FILE_SIZE_EXCEEDED', byteLength };
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, byteLength);
  if (view.getUint32(0, true) !== GLB_MAGIC_LE) {
    return { valid: false, reason: 'INVALID_GLB_MAGIC', byteLength };
  }
  const version = view.getUint32(4, true);
  if (version !== 2) {
    return { valid: false, reason: 'UNSUPPORTED_GLB_VERSION', version, byteLength };
  }
  if (view.getUint32(8, true) !== byteLength) {
    return { valid: false, reason: 'GLB_LENGTH_MISMATCH', version, byteLength };
  }

  const chunk0Len = view.getUint32(12, true);
  if (view.getUint32(16, true) !== GLB_CHUNK_JSON_LE) {
    return { valid: false, reason: 'INVALID_GLB_JSON_CHUNK_TYPE', version, byteLength };
  }
  if (chunk0Len === 0 || 20 + chunk0Len > byteLength) {
    return { valid: false, reason: 'INVALID_GLB_JSON_CHUNK_LENGTH', version, byteLength };
  }

  let jsonText: string;
  try {
    jsonText = new TextDecoder('utf-8', { fatal: true }).decode(
      bytes.subarray(20, 20 + chunk0Len),
    );
  } catch {
    return { valid: false, reason: 'INVALID_GLB_JSON_UTF8', version, byteLength };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    return { valid: false, reason: 'INVALID_GLB_JSON', version, byteLength };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { valid: false, reason: 'INVALID_GLB_JSON_ROOT', version, byteLength };
  }
  const json = parsed as Record<string, unknown>;

  const asset = json.asset;
  const assetVersion =
    asset && typeof asset === 'object' && !Array.isArray(asset)
      ? (asset as Record<string, unknown>).version
      : undefined;
  if (typeof assetVersion !== 'string' || !assetVersion.startsWith('2.')) {
    return { valid: false, reason: 'INVALID_GLTF_ASSET_VERSION', version, byteLength };
  }

  if (hasForbiddenExternalGlbUri(json)) {
    return { valid: false, reason: 'EXTERNAL_GLB_URI_FORBIDDEN', version, byteLength };
  }

  const afterChunk0 = 20 + chunk0Len;
  if (afterChunk0 === byteLength) {
    return { valid: true, version, byteLength, json };
  }
  if (afterChunk0 + 8 > byteLength) {
    return { valid: false, reason: 'TRUNCATED_GLB_BIN_HEADER', version, byteLength };
  }
  const chunk1Len = view.getUint32(afterChunk0, true);
  if (view.getUint32(afterChunk0 + 4, true) !== GLB_CHUNK_BIN_LE) {
    return { valid: false, reason: 'INVALID_GLB_BIN_CHUNK_TYPE', version, byteLength };
  }
  const binChunkOffset = afterChunk0 + 8;
  if (binChunkOffset + chunk1Len !== byteLength) {
    return { valid: false, reason: 'GLB_BIN_CHUNK_LENGTH_MISMATCH', version, byteLength };
  }

  return {
    valid: true,
    version,
    byteLength,
    json,
    binChunkOffset,
    binChunkLength: chunk1Len,
  };
}

export const HERO_VIDEO_MAX_SIZE_BYTES = 25 * 1024 * 1024;
export const CHAT_PRIVATE_DOCUMENTS_BUCKET = 'atelier-documents' as const;
export type ChatPrivateDocumentsBucket = typeof CHAT_PRIVATE_DOCUMENTS_BUCKET;
export const HERO_VIDEO_ALLOWED_MIME_TYPES = ['video/mp4', 'video/webm'] as const;
export type HeroVideoMimeType = (typeof HERO_VIDEO_ALLOWED_MIME_TYPES)[number];
export const HeroVideoMimeTypeSchema = z.enum(HERO_VIDEO_ALLOWED_MIME_TYPES);

export const MEDIA_IMAGE_ALLOWED_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export type MediaImageMimeType = (typeof MEDIA_IMAGE_ALLOWED_MIME_TYPES)[number];
export const MediaImageMimeTypeSchema = z.enum(MEDIA_IMAGE_ALLOWED_MIME_TYPES);

export const PRESIGN_IMAGE_ALLOWED_MIME_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/avif',
] as const;
export type PresignImageMimeType = (typeof PRESIGN_IMAGE_ALLOWED_MIME_TYPES)[number];
export const PresignImageMimeTypeSchema = z.enum(PRESIGN_IMAGE_ALLOWED_MIME_TYPES);

export const PRESIGN_DOCUMENT_ALLOWED_MIME_TYPES = ['application/pdf'] as const;
export type PresignDocumentMimeType = (typeof PRESIGN_DOCUMENT_ALLOWED_MIME_TYPES)[number];
export const PresignDocumentMimeTypeSchema = z.enum(PRESIGN_DOCUMENT_ALLOWED_MIME_TYPES);

export const PRESIGN_DOCUMENT_ASSET_TYPES: ReadonlySet<MediaAssetType> = new Set<MediaAssetType>([
  MediaAssetType.PAYMENT_ADVICE,
]);

export const PRESIGN_ALL_ALLOWED_MIME_TYPES = [
  ...PRESIGN_IMAGE_ALLOWED_MIME_TYPES,
  ...HERO_VIDEO_ALLOWED_MIME_TYPES,
  ...PRESIGN_DOCUMENT_ALLOWED_MIME_TYPES,
  ...GARMENT_MODEL_3D_ALLOWED_MIME_TYPES,
] as const;
export type PresignAllowedMimeType = (typeof PRESIGN_ALL_ALLOWED_MIME_TYPES)[number];
export const PresignAllowedMimeTypeSchema = z.enum(PRESIGN_ALL_ALLOWED_MIME_TYPES);

export const MEDIA_ALL_ALLOWED_MIME_TYPES = [
  ...MEDIA_IMAGE_ALLOWED_MIME_TYPES,
  ...HERO_VIDEO_ALLOWED_MIME_TYPES,
  ...GARMENT_MODEL_3D_ALLOWED_MIME_TYPES,
] as const;
export type MediaAllowedMimeType = (typeof MEDIA_ALL_ALLOWED_MIME_TYPES)[number];
export const MediaAllowedMimeTypeSchema = z.enum(MEDIA_ALL_ALLOWED_MIME_TYPES);

export const MediaAssetStatus = {
  PENDING: 'PENDING',
  READY: 'READY',
  REJECTED: 'REJECTED',
} as const;
export type MediaAssetStatus = (typeof MediaAssetStatus)[keyof typeof MediaAssetStatus];
export const MediaAssetStatusSchema = z.enum([
  MediaAssetStatus.PENDING,
  MediaAssetStatus.READY,
  MediaAssetStatus.REJECTED,
]);

export const AssetSpatialMetadataDtoSchema = z.object({
  assetId: z.string().min(1),
  hangerAnchorX: z.number().min(0).max(1),
  hangerAnchorY: z.number().min(0).max(1),
  boundingBoxJsonb: z.record(z.unknown()).nullable(),
  layerZHint: z.number().int().nullable(),
  updatedAt: z.string(),
});
export type AssetSpatialMetadataDto = z.infer<typeof AssetSpatialMetadataDtoSchema>;

export const UpdateSpatialMetadataSchema = z.object({
  hangerAnchorX: z.number().min(0).max(1),
  hangerAnchorY: z.number().min(0).max(1),
  boundingBoxJsonb: z.record(z.unknown()).nullable().optional(),
  layerZHint: z.number().int().nullable().optional(),
});
export type UpdateSpatialMetadataRequest = z.infer<typeof UpdateSpatialMetadataSchema>;

export const MediaVariantEntrySchema = z.union([
  z.string(),
  z.object({
    key: z.string().min(1),
    url: z.string().min(1),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
    mimeType: z.string().optional(),
    sizeBytes: z.number().int().nonnegative().optional(),
  }),
]);
export type MediaVariantEntry = z.infer<typeof MediaVariantEntrySchema>;

export const MediaAssetDtoSchema = z.object({
  id: z.string().min(1),
  assetType: MediaAssetTypeSchema,
  bucketName: z.string().min(1),
  originalKey: z.string().min(1),
  originalUrl: z.string().optional(),
  publicUrl: z.string().optional(),
  variants: z.record(MediaVariantEntrySchema),
  mimeType: z.string().min(1),
  sizeBytes: z.number().int().nonnegative(),
  width: z.number().int().positive().nullable(),
  height: z.number().int().positive().nullable(),
  hasAlpha: z.boolean(),
  dominantHex: z.string().nullable(),
  uploadedBy: z.string().nullable(),
  supplierId: z.string().nullable(),
  status: MediaAssetStatusSchema,
  rejectionReason: z.string().nullable(),
  spatialMetadata: AssetSpatialMetadataDtoSchema.nullable(),
  createdAt: z.string(),
});
export type MediaAssetDto = z.infer<typeof MediaAssetDtoSchema>;

export const PresignUploadRequestSchema = z
  .object({
    assetType: MediaAssetTypeSchema,
    fileName: z.string().trim().min(1).max(255),
    mimeType: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .transform((value) => value.toLowerCase())
      .pipe(PresignAllowedMimeTypeSchema),
    sizeBytes: z
      .number()
      .int()
      .positive()
      .max(25 * 1024 * 1024),
    supplierId: z.string().min(1).nullable().optional(),
  })
  .superRefine((val, ctx) => {
    const isPdf = (PRESIGN_DOCUMENT_ALLOWED_MIME_TYPES as readonly string[]).includes(val.mimeType);
    const isVideo = (HERO_VIDEO_ALLOWED_MIME_TYPES as readonly string[]).includes(val.mimeType);
    const isGlb = (GARMENT_MODEL_3D_ALLOWED_MIME_TYPES as readonly string[]).includes(val.mimeType);

    if (isPdf && !PRESIGN_DOCUMENT_ASSET_TYPES.has(val.assetType)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['mimeType'],
        message: 'application/pdf is only permitted for document asset types (e.g. PAYMENT_ADVICE).',
      });
    }

    if (isVideo && val.assetType !== MediaAssetType.HERO_VIDEO) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['mimeType'],
        message: 'Video MIME types (video/mp4, video/webm) are only permitted for HERO_VIDEO assets.',
      });
    }

    if (val.assetType === MediaAssetType.HERO_VIDEO && !isVideo) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['mimeType'],
        message: 'HERO_VIDEO assets require video/mp4 or video/webm MIME type.',
      });
    }

    if (isGlb && val.assetType !== MediaAssetType.GARMENT_MODEL_3D_GLB) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['mimeType'],
        message:
          'GLB MIME types (model/gltf-binary, application/octet-stream) are only permitted for GARMENT_MODEL_3D_GLB assets.',
      });
    }

    if (val.assetType === MediaAssetType.GARMENT_MODEL_3D_GLB && !isGlb) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['mimeType'],
        message:
          'GARMENT_MODEL_3D_GLB assets require model/gltf-binary or application/octet-stream MIME type.',
      });
    }

    if (
      val.assetType === MediaAssetType.GARMENT_MODEL_3D_GLB &&
      val.sizeBytes > GARMENT_MODEL_3D_MAX_SIZE_BYTES
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['sizeBytes'],
        message: 'GARMENT_MODEL_3D_GLB assets cannot exceed 15MB.',
      });
    }
  });
export type PresignUploadRequest = z.infer<typeof PresignUploadRequestSchema>;

export const PresignUploadResponseSchema = z.object({
  assetId: z.string().min(1),
  bucketName: z.string().min(1),
  objectKey: z.string().min(1),
  uploadUrl: z.string().url(),
  method: z.literal('PUT'),
  expiresInSeconds: z.number().int().positive(),
  requiredHeaders: z.record(z.string()),
});
export type PresignUploadResponse = z.infer<typeof PresignUploadResponseSchema>;

export const FinalizeMediaRequestSchema = z.object({
  assetId: z.string().min(1),
  hangerAnchorX: z.number().min(0).max(1).optional(),
  hangerAnchorY: z.number().min(0).max(1).optional(),
  boundingBoxJsonb: z.record(z.unknown()).nullable().optional(),
  layerZHint: z.number().int().optional(),
});
export type FinalizeMediaRequest = z.infer<typeof FinalizeMediaRequestSchema>;

export const MediaBoundingBoxDtoSchema = z.object({
  x: z.number().int().nonnegative(),
  y: z.number().int().nonnegative(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  normalizedX: z.number().min(0).max(1),
  normalizedY: z.number().min(0).max(1),
  normalizedWidth: z.number().min(0).max(1),
  normalizedHeight: z.number().min(0).max(1),
  imageWidth: z.number().int().positive(),
  imageHeight: z.number().int().positive(),
  computedFromPixels: z.boolean(),
});
export type MediaBoundingBoxDto = z.infer<typeof MediaBoundingBoxDtoSchema>;

export const DeleteMediaAssetResultDtoSchema = z.object({
  deleted: z.boolean(),
  assetId: z.string().min(1),
  forced: z.boolean().optional(),
  affectedSlotIds: z.array(z.string().min(1)).optional(),
  pausedSlotIds: z.array(z.string().min(1)).optional(),
  fallbackPosterSlotIds: z.array(z.string().min(1)).optional(),
  invalidateHomeStageCache: z.boolean().optional(),
});
export type DeleteMediaAssetResultDto = z.infer<typeof DeleteMediaAssetResultDtoSchema>;

export const DirectMediaUploadInputSchema = z.object({
  assetType: MediaAssetTypeSchema.default(MediaAssetType.HERO_VIDEO),
  fileName: z.string().trim().min(1).max(255),
  mimeType: MediaAllowedMimeTypeSchema,
  sizeBytes: z.coerce.number().int().positive().max(HERO_VIDEO_MAX_SIZE_BYTES),
  supplierId: z.string().min(1).nullable().optional(),
});
export type DirectMediaUploadInput = z.infer<typeof DirectMediaUploadInputSchema>;

export const DirectMediaUploadResultSchema = z.object({
  assetId: z.string().min(1),
  assetType: MediaAssetTypeSchema,
  bucketName: z.string().min(1),
  objectKey: z.string().min(1),
  url: z.string().min(1),
  publicUrl: z.string().min(1).optional(),
  mimeType: z.string().min(1),
  sizeBytes: z.number().int().nonnegative(),
  width: z.number().int().positive().nullable().optional(),
  height: z.number().int().positive().nullable().optional(),
  createdAt: z.string(),
});
export type DirectMediaUploadResult = z.infer<typeof DirectMediaUploadResultSchema>;

export const AssetInActiveCampaignSlotRefSchema = z.object({
  slotId: z.string().min(1),
  campaignId: z.string().min(1).nullable(),
  campaignName: z.string().min(1),
  status: z.enum(['SCHEDULED', 'ACTIVE']),
  endsAt: z.string().nullable(),
  onVideoMissingPolicy: z.enum(['AUTO_UNPUBLISH_HERO', 'FALLBACK_TO_POSTER']).optional(),
});
export type AssetInActiveCampaignSlotRef = z.infer<typeof AssetInActiveCampaignSlotRefSchema>;

export const AssetInActiveCampaignErrorSchema = z.object({
  statusCode: z.literal(409).optional(),
  code: z.literal('ASSET_IN_ACTIVE_CAMPAIGN'),
  message: z.string().min(1),
  assetId: z.string().min(1).optional(),
  campaignId: z.string().min(1).nullable().optional(),
  campaignName: z.string().min(1),
  endsAt: z.string().nullable(),
  slotIds: z.array(z.string().min(1)).optional(),
  usages: z.array(AssetInActiveCampaignSlotRefSchema).optional(),
  requiresSuperAdminForce: z.boolean().optional(),
});
export type AssetInActiveCampaignError = z.infer<typeof AssetInActiveCampaignErrorSchema>;

export const AssetUsageCheckResponseSchema = z.object({
  assetId: z.string().min(1),
  inUse: z.boolean(),
  activeCount: z.number().int().nonnegative(),
  campaignId: z.string().min(1).nullable(),
  campaignName: z.string().nullable(),
  endsAt: z.string().nullable(),
  slotIds: z.array(z.string().min(1)).default([]),
  usages: z.array(AssetInActiveCampaignSlotRefSchema).default([]),
});
export type AssetUsageCheckResponse = z.infer<typeof AssetUsageCheckResponseSchema>;

export const OnAssetDeletedCallbackInputSchema = z.object({
  assetId: z.string().min(1),
  deletedBy: z.string().nullable().optional(),
  forced: z.boolean().optional(),
});
export type OnAssetDeletedCallbackInput = z.infer<typeof OnAssetDeletedCallbackInputSchema>;

export const OnAssetDeletedCallbackResultSchema = z.object({
  assetId: z.string().min(1),
  affectedSlotIds: z.array(z.string().min(1)).default([]),
  pausedSlotIds: z.array(z.string().min(1)).default([]),
  fallbackPosterSlotIds: z.array(z.string().min(1)).default([]),
  invalidateHomeStageCache: z.boolean(),
});
export type OnAssetDeletedCallbackResult = z.infer<typeof OnAssetDeletedCallbackResultSchema>;

export const PromoPosterGenerateInputSchema = z.object({
  productName: z.string().trim().min(1).max(200),
  imageUrl: z.string().trim().min(1).max(2000),
  originalPriceVnd: z.coerce.number().int().nonnegative(),
  salePriceVnd: z.coerce.number().int().nonnegative(),
  campaignTitle: z.string().trim().min(1).max(160),
  badgeText: z.string().trim().max(60).nullable().optional(),
  targetUrl: z.string().trim().min(1).max(2000),
  voucherCode: z.string().trim().max(64).nullable().optional(),
  campaignId: z.string().min(1).nullable().optional(),
  themeColorHex: z.string().trim().max(16).nullable().optional(),
});
export type PromoPosterGenerateInput = z.infer<typeof PromoPosterGenerateInputSchema>;

export const PromoPosterGenerateResultSchema = z.object({
  assetId: z.string().min(1),
  url: z.string().min(1),
  publicUrl: z.string().min(1).optional(),
  objectKey: z.string().min(1).optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  qrTargetUrl: z.string().min(1).optional(),
  mimeType: z.string().optional(),
  createdAt: z.string().optional(),
});
export type PromoPosterGenerateResult = z.infer<typeof PromoPosterGenerateResultSchema>;
