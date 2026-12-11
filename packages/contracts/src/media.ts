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
]);

export const HERO_VIDEO_MAX_SIZE_BYTES = 25 * 1024 * 1024;
export const HERO_VIDEO_ALLOWED_MIME_TYPES = ['video/mp4', 'video/webm'] as const;
export type HeroVideoMimeType = (typeof HERO_VIDEO_ALLOWED_MIME_TYPES)[number];
export const HeroVideoMimeTypeSchema = z.enum(HERO_VIDEO_ALLOWED_MIME_TYPES);

export const MEDIA_IMAGE_ALLOWED_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export type MediaImageMimeType = (typeof MEDIA_IMAGE_ALLOWED_MIME_TYPES)[number];
export const MediaImageMimeTypeSchema = z.enum(MEDIA_IMAGE_ALLOWED_MIME_TYPES);

export const MEDIA_ALL_ALLOWED_MIME_TYPES = [
  ...MEDIA_IMAGE_ALLOWED_MIME_TYPES,
  ...HERO_VIDEO_ALLOWED_MIME_TYPES,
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

export const PresignUploadRequestSchema = z.object({
  assetType: MediaAssetTypeSchema,
  fileName: z.string().trim().min(1).max(255),
  mimeType: z.string().trim().min(1).max(120),
  sizeBytes: z
    .number()
    .int()
    .positive()
    .max(25 * 1024 * 1024),
  supplierId: z.string().min(1).nullable().optional(),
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
