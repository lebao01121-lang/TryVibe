import { randomUUID } from 'node:crypto';
import * as dns from 'node:dns/promises';
import * as http from 'node:http';
import * as https from 'node:https';
import * as net from 'node:net';
import * as path from 'node:path';
import { Readable } from 'node:stream';
import { BadRequestException, HttpStatus, Inject, Injectable, Optional } from '@nestjs/common';
import { z } from 'zod';
import {
  AccessoryOverlayLayerDtoSchema,
  canForceDeleteActiveAsset,
  CHAT_PRIVATE_DOCUMENTS_BUCKET,
  ErrorCode,
  foldVietnamese,
  GARMENT_MODEL_3D_ALLOWED_MIME_TYPES,
  GARMENT_MODEL_3D_MAX_SIZE_BYTES,
  HERO_VIDEO_MAX_SIZE_BYTES,
  isPrivateOrReservedIpAddress,
  MediaAssetStatus,
  MediaAssetStatusSchema,
  MediaAssetType,
  MediaAssetTypeSchema,
  MediaVariantEntrySchema,
  ModelComboHashSchema,
  PresignUploadRequestSchema,
  PromoPosterGenerateInputSchema,
  RoleSchema,
  UpdateSpatialMetadataSchema,
  type AssetSpatialMetadataDto,
  type DeleteMediaAssetResultDto,
  type DualTierChatProofStoreResponse,
  type MediaAssetDto,
  type MediaVariantEntry,
  type PresignUploadResponse,
  type PromoPosterGenerateResult,
  type Role,
} from '@atelier/contracts';
import { createLogger } from '@atelier/observability';
import { MediaApiException } from '../common/media-api.exception';
import {
  DEFAULT_ASSETS_BUCKET,
  DEFAULT_PRIVATE_DOCUMENTS_BUCKET,
  MEDIA_CONFIG_TOKEN,
  SERVICE_NAME,
  type MediaPipelineConfig,
} from '../config/env';
import { MediaDbService } from '../db/media-db.service';
import { MediaEventPublisherService } from '../messaging/media-event-publisher.service';
import { ChatImageSanitizerService } from '../pipeline/chat-image-sanitizer.service';
import { detectMagicBytes } from '../pipeline/image-processor';
import {
  compositeModelAccessoryOnCpu,
  ModelStylingImageError,
  normalizeModelComboImage,
  normalizeStudioAlphaAsset,
  normalizeStudioUploadImage,
} from '../pipeline/model-styling-compositor';
import { renderPromoPosterPng } from '../pipeline/promo-poster';
import {
  MinioStorageService,
  parseHttpByteRange,
  type StoredObjectResult,
} from '../storage/minio-storage.service';
import { HeroAssetLockClient } from './hero-asset-lock.client';
import {
  DEFAULT_BOUNDING_BOX,
  DEFAULT_HANGER_ANCHOR_X,
  DEFAULT_HANGER_ANCHOR_Y,
  DEFAULT_LAYER_Z_HINT,
  deletePrivateChatDocumentFromStorage,
  executeFinalizeAssetPipeline,
  executeStoreDualTierChatProof,
  executeValidateGarmentPipeline,
  getPrivateChatDocumentFromStorage,
  isUnsafeObjectKey,
  sanitizeFileName,
  type DeletePrivateChatDocumentResult,
  type MediaAssetJoinedRow,
  type StoreDualTierChatProofInput,
  type ValidateGarmentInput,
  type ValidateGarmentServiceResult,
} from './media-sanitize-variants.helper';
import {
  ModelStylingAssetLockClient,
  type ModelStylingMediaLockReference,
} from './model-styling-asset-lock.client';

export type {
  DeletePrivateChatDocumentResult,
  StoreDualTierChatProofInput,
  ValidateGarmentInput,
  ValidateGarmentServiceResult,
};

export const STAGE8_EXTRA_ASSET_TYPES = [
  MediaAssetType.HERO_POSTER,
  MediaAssetType.EDITORIAL_PHOTO,
  MediaAssetType.PAYMENT_ADVICE,
  MediaAssetType.PROMO_POSTER,
] as const;

export type ExtendedMediaAssetType = MediaAssetType;

const ExtendedMediaAssetTypeSchema = MediaAssetTypeSchema;

function normalizeRawAssetType(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim().toUpperCase().replace(/-/g, '_');
  if (trimmed === 'PAYMENT_ADVICE' || trimmed === 'UNC' || trimmed === 'BANK_SLIP') {
    return MediaAssetType.PAYMENT_ADVICE;
  }
  if (trimmed === 'EDITORIAL' || trimmed === 'EDITORIAL_LOOKBOOK') {
    return MediaAssetType.EDITORIAL_PHOTO;
  }
  if (trimmed === 'POSTER' || trimmed === 'HERO_POSTER_IMAGE') {
    return MediaAssetType.HERO_POSTER;
  }
  return trimmed;
}

const ExtendedPresignRequestSchema = PresignUploadRequestSchema;

export const GeneratePromoPosterRequestSchema = PromoPosterGenerateInputSchema.extend({
  imageUrl: z.string().trim().max(2000).nullable().optional(),
  badgeText: z.string().trim().max(60).nullable().optional(),
});

export type GeneratePromoPosterInput = z.infer<typeof GeneratePromoPosterRequestSchema>;

export interface GeneratePromoPosterResult extends PromoPosterGenerateResult {
  bucketName: string;
  objectKey: string;
  width: number;
  height: number;
  mimeType: string;
  sizeBytes: number;
  qrTargetUrl: string;
  qrVersion: number;
  createdAt: string;
}

export interface DeleteAssetOptions {
  force?: boolean;
}

export interface DeleteAssetResult extends DeleteMediaAssetResultDto {
  deleted: true;
  assetId: string;
  forced: boolean;
  affectedSlotIds: string[];
  pausedSlotIds: string[];
  fallbackPosterSlotIds: string[];
  affectedCampaignId: string | null;
  affectedCampaignName: string | null;
  invalidateHomeStageCache: boolean;
  cacheInvalidationRequired: boolean;
  cacheKeysToInvalidate: string[];
  auditAction?: 'FORCE_DELETE_ACTIVE_ASSET';
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_ASSET_CODE_REGEX = /^[a-zA-Z0-9_-]+$/;

export const StudioAlphaAssetKindSchema = z.enum([
  'accessory_cutout',
  'foreground_hand_mask',
]);
export type StudioAlphaAssetKind = z.infer<typeof StudioAlphaAssetKindSchema>;

export const StudioUploadPurposeSchema = z.enum([
  'studio_model_front',
  'studio_model_back',
  'lookbook_preset_front',
  'lookbook_preset_back',
  'fabric_closeup',
  'accessory_cutout',
  'foreground_hand_mask',
]);
export type StudioUploadPurpose = z.infer<typeof StudioUploadPurposeSchema>;

export const UploadStudioAssetRequestSchema = z.object({
  assetPurpose: StudioUploadPurposeSchema,
  fileName: z.string().trim().max(160).optional(),
  imageBase64: z.string().trim().min(1),
  uploadedBy: z.string().trim().max(128).optional(),
});
export type UploadStudioAssetInput = z.infer<typeof UploadStudioAssetRequestSchema>;

export interface UploadStudioAssetResult {
  assetId: string;
  bucket: string;
  objectKey: string;
  url: string;
  width: number;
  height: number;
  byteSize: number;
  contentType: 'image/webp' | 'image/png';
  hasAlpha: boolean;
}

export const UploadModelComboRequestSchema = z.object({
  studioModelCode: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(SAFE_ASSET_CODE_REGEX, 'studioModelCode chỉ được chứa ký tự [a-zA-Z0-9_-].'),
  comboHash: ModelComboHashSchema,
  imageBase64: z.string().trim().min(1),
  format: z.enum(['webp', 'png']).default('webp'),
});
export type UploadModelComboInput = z.infer<typeof UploadModelComboRequestSchema>;

export interface UploadModelComboResult {
  bucket: string;
  objectKey: string;
  url: string;
  width: number;
  height: number;
  byteSize: number;
  contentType: 'image/webp' | 'image/png';
}

export const UploadStudioAlphaAssetRequestSchema = z.object({
  assetKind: StudioAlphaAssetKindSchema,
  assetCode: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(SAFE_ASSET_CODE_REGEX, 'assetCode chỉ được chứa ký tự [a-zA-Z0-9_-].'),
  imageBase64: z.string().trim().min(1),
});
export type UploadStudioAlphaAssetInput = z.infer<typeof UploadStudioAlphaAssetRequestSchema>;

export interface UploadStudioAlphaAssetResult {
  bucket: string;
  objectKey: string;
  url: string;
  hasAlpha: true;
  width: number;
  height: number;
  byteSize: number;
  contentType: 'image/png';
}

export const CompositeModelAccessoryRequestSchema = z.object({
  baseComboImageBase64: z.string().trim().min(1).optional(),
  baseComboImageUrl: z.string().trim().min(1).optional(),
  accessoryCutoutBase64: z.string().trim().min(1).optional(),
  accessoryCutoutUrl: z.string().trim().min(1).optional(),
  foregroundHandMaskBase64: z.string().trim().min(1).optional(),
  foregroundHandMaskUrl: z.string().trim().min(1).optional(),
  overlay: AccessoryOverlayLayerDtoSchema,
  format: z.enum(['webp', 'png']).default('webp'),
  saveToBucket: z.boolean().default(false),
  outputCode: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(SAFE_ASSET_CODE_REGEX, 'outputCode chỉ được chứa ký tự [a-zA-Z0-9_-].')
    .optional(),
});
export type CompositeModelAccessoryRequestInput = z.infer<
  typeof CompositeModelAccessoryRequestSchema
>;

export interface CompositeModelAccessoryResult {
  contentType: 'image/webp' | 'image/png';
  width: number;
  height: number;
  byteSize: number;
  handOcclusionApplied: boolean;
  imageBase64: string;
  bucket?: string;
  objectKey?: string;
  url?: string;
}

const SAFE_PRESIGN_IMAGE_MIME_TYPES: ReadonlySet<string> = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/avif',
]);
const SAFE_PRESIGN_VIDEO_MIME_TYPES: ReadonlySet<string> = new Set([
  'video/mp4',
  'video/webm',
]);
const SAFE_PRESIGN_DOCUMENT_MIME_TYPES: ReadonlySet<string> = new Set([
  'application/pdf',
]);
const SAFE_PRESIGN_GLB_MIME_TYPES: ReadonlySet<string> = new Set<string>(
  GARMENT_MODEL_3D_ALLOWED_MIME_TYPES,
);
const SAFE_PUBLIC_STREAM_MIME_TYPES: ReadonlySet<string> = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/avif',
  'image/gif',
  'video/mp4',
  'video/webm',
  'model/gltf-binary',
]);

const RegisterSeedAssetItemSchema = z.object({
  id: z.string().uuid(),
  assetType: MediaAssetTypeSchema,
  bucketName: z.string().trim().min(1).max(128).optional(),
  originalKey: z.string().trim().min(1),
  variants: z.record(MediaVariantEntrySchema).nullable().optional(),
  mimeType: z.string().trim().min(1).max(128).optional(),
  sizeBytes: z.number().int().nonnegative().optional(),
  width: z.number().int().positive().nullable().optional(),
  height: z.number().int().positive().nullable().optional(),
  hasAlpha: z.boolean().optional(),
  dominantHex: z.string().trim().max(16).nullable().optional(),
  hangerAnchorX: z.number().min(0).max(1).optional(),
  hangerAnchorY: z.number().min(0).max(1).optional(),
  boundingBoxJsonb: z.record(z.unknown()).nullable().optional(),
  layerZHint: z.number().int().nullable().optional(),
});

const RegisterSeedAssetsRequestSchema = z.object({
  assets: z.array(RegisterSeedAssetItemSchema),
});

export interface RegisterSeedAssetsResult {
  registered: number;
  spatialInitialized: number;
  totalReceived: number;
  assetIds: string[];
}

export type SpatialMetadataMap = Record<string, AssetSpatialMetadataDto>;

export type UpdateSpatialMetadataResult = MediaAssetDto & AssetSpatialMetadataDto;

interface SpatialMetadataRow {
  asset_id: string;
  hanger_anchor_x: number;
  hanger_anchor_y: number;
  bounding_box_jsonb: Record<string, unknown> | string | null;
  layer_z_hint: number | null;
  updated_at: Date | string;
}

export interface MediaActorContext {
  correlationId: string;
  userId: string | null;
  supplierId: string | null;
  roles?: string[];
  isSuperAdmin?: boolean;
  mfaVerified?: boolean;
  mfaHeaderProvided?: boolean;
  hasInternalSecret?: boolean;
}

export interface PresignResult extends PresignUploadResponse {
  publicBaseUrl: string;
}

export interface DirectUploadInput {
  assetType: string;
  fileName: string;
  mimeType: string;
  buffer: Buffer;
  supplierId?: string | null;
  hangerAnchorX?: number;
  hangerAnchorY?: number;
  boundingBoxJsonb?: Record<string, unknown> | null;
  layerZHint?: number;
  productId?: string;
  variantId?: string;
}

export interface ListMediaQuery {
  assetType?: string;
  status?: string;
  supplierId?: string;
  page?: number;
  pageSize?: number;
}

export interface ListMediaResult {
  items: MediaAssetDto[];
  total: number;
  page: number;
  pageSize: number;
}

function isValidUuid(value: string | null | undefined): value is string {
  return typeof value === 'string' && UUID_REGEX.test(value.trim());
}

function toIsoString(value: Date | string | null | undefined): string {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === 'string' && value.length > 0) {
    return value;
  }
  return new Date().toISOString();
}

function parseJsonObject<T>(value: T | string | null | undefined, fallback: T): T {
  if (value === null || value === undefined) {
    return fallback;
  }
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as T;
    } catch {
      return fallback;
    }
  }
  return value;
}

function buildSafeStudioSlug(rawFileName: string | undefined, fallbackSlug: string): string {
  const base = path.basename((rawFileName || '').trim());
  const stem = base.replace(/\.[^.]+$/, '');
  const ascii = foldVietnamese(stem)
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return ascii || fallbackSlug;
}

function mapStudioPurposeToAssetType(purpose: StudioUploadPurpose): MediaAssetType {
  switch (purpose) {
    case 'accessory_cutout':
    case 'foreground_hand_mask':
      return MediaAssetType.STUDIO_LAYER_2_3;
    case 'studio_model_front':
    case 'studio_model_back':
      return MediaAssetType.EDITORIAL_PHOTO;
    case 'lookbook_preset_front':
    case 'lookbook_preset_back':
    case 'fabric_closeup':
    default:
      return MediaAssetType.LOOKBOOK_PHOTO;
  }
}

function formatModelLockReferenceLabel(ref: ModelStylingMediaLockReference): string {
  const typeUpper = ref.entityType.toUpperCase();
  const label = ref.labelVi || ref.entityId;
  if (typeUpper === 'STUDIO_MODEL' || typeUpper === 'STUDIO_MODELS') {
    return `Hồ sơ Người mẫu "${label}"`;
  }
  if (typeUpper === 'LOOKBOOK_PRESET' || typeUpper === 'LOOKBOOK_PRESETS') {
    return `Bộ Lookbook "${label}"`;
  }
  if (typeUpper === 'PRODUCT' || typeUpper === 'PRODUCTS') {
    return `Sản phẩm "${label}"`;
  }
  return `${ref.entityType} "${label}"`;
}

@Injectable()
export class MediaService {
  private readonly logger = createLogger(SERVICE_NAME);
  private readonly chatSanitizer: ChatImageSanitizerService;

  constructor(
    @Inject(MEDIA_CONFIG_TOKEN) private readonly config: MediaPipelineConfig,
    private readonly db: MediaDbService,
    private readonly storage: MinioStorageService,
    private readonly eventPublisher: MediaEventPublisherService,
    private readonly heroAssetLock: HeroAssetLockClient,
    @Optional() private readonly modelStylingAssetLock?: ModelStylingAssetLockClient,
    @Optional() chatImageSanitizer?: ChatImageSanitizerService,
  ) {
    this.chatSanitizer = chatImageSanitizer ?? new ChatImageSanitizerService();
  }

  private getPrivateDocumentsBucket(): string {
    return (
      this.config.infra.buckets.privateDocuments?.trim() ||
      DEFAULT_PRIVATE_DOCUMENTS_BUCKET ||
      CHAT_PRIVATE_DOCUMENTS_BUCKET
    );
  }

  private isPrivateProtectedBucket(bucket: string): boolean {
    const clean = bucket.trim().toLowerCase();
    return (
      clean === this.config.infra.buckets.privateTryOn.toLowerCase() ||
      clean === this.getPrivateDocumentsBucket().toLowerCase() ||
      clean === 'atelier-private-tryon' ||
      clean === 'atelier-documents'
    );
  }

  /** Public/assets buckets, or ONLY the `previews/` prefix of the garments bucket. */
  private isPublicBucketOrPreview(bucket: string, key: string): boolean {
    const { buckets, bucketAssets } = this.config.infra;
    return (
      bucket === buckets.public ||
      bucket === buckets.assets ||
      bucket === bucketAssets ||
      (bucket === buckets.garments && key.startsWith('previews/'))
    );
  }

  private maxBytesForAssetType(assetType: ExtendedMediaAssetType): number {
    if (assetType === MediaAssetType.HERO_VIDEO) {
      return Math.min(this.config.maxVideoUploadBytes, HERO_VIDEO_MAX_SIZE_BYTES);
    }
    if (assetType === MediaAssetType.GARMENT_MODEL_3D_GLB) {
      return GARMENT_MODEL_3D_MAX_SIZE_BYTES;
    }
    return this.config.maxUploadBytes;
  }

  private buildPublicObjectUrl(bucket: string, key: string): string {
    const encodedKey = key
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    return `${this.config.publicBaseUrl}/${encodeURIComponent(bucket)}/${encodedKey}`;
  }

  private buildInternalMinioUrl(bucket: string, key: string): string {
    const encodedKey = key
      .split('/')
      .map((seg) => encodeURIComponent(seg))
      .join('/');
    return `${this.config.infra.minioPublicUrl}/${encodeURIComponent(bucket)}/${encodedKey}`;
  }

  private resolveBucketAndKey(
    assetId: string,
    assetType: ExtendedMediaAssetType,
    fileName: string,
  ): { bucketName: string; objectKey: string } {
    const safeName = sanitizeFileName(fileName);
    if (assetType === MediaAssetType.TRYON_FLAT_3_4) {
      return {
        bucketName: this.config.infra.buckets.garments,
        objectKey: `raw/tryon-flat/${assetId}/${safeName}`,
      };
    }
    // SEC-COM-09: Bank transfer proofs (PAYMENT_ADVICE / UNC) MUST be stored strictly in private atelier-documents
    if (assetType === MediaAssetType.PAYMENT_ADVICE) {
      return {
        bucketName: this.getPrivateDocumentsBucket(),
        objectKey: `payment-advice/${assetId}/${safeName}`,
      };
    }
    const isMarketingAsset =
      assetType === MediaAssetType.HERO_VIDEO ||
      assetType === 'HERO_POSTER' ||
      assetType === 'EDITORIAL_PHOTO' ||
      assetType === 'PROMO_POSTER';
    const prefix = assetType.toLowerCase().replace(/_/g, '-');
    return {
      bucketName: isMarketingAsset
        ? this.config.infra.buckets.assets
        : this.config.infra.buckets.public,
      objectKey: `raw/${prefix}/${assetId}/${safeName}`,
    };
  }

  private mapRowToDto(row: MediaAssetJoinedRow): MediaAssetDto {
    const variants = parseJsonObject<Record<string, MediaVariantEntry>>(
      row.variants_jsonb,
      {},
    );

    const previewEntry =
      variants.preview_url ?? variants.model3d ?? variants['720w'] ?? variants['480w'];
    let publicUrl: string | undefined;
    if (typeof previewEntry === 'string' && previewEntry.length > 0) {
      publicUrl = previewEntry;
    } else if (previewEntry && typeof previewEntry === 'object' && previewEntry.url) {
      publicUrl = previewEntry.url;
    } else if (
      (row.bucket_name === this.config.infra.buckets.public ||
        row.bucket_name === this.config.infra.buckets.assets) &&
      row.status === MediaAssetStatus.READY
    ) {
      publicUrl = this.buildPublicObjectUrl(row.bucket_name, row.original_key);
    }

    let spatialMetadata: AssetSpatialMetadataDto | null = null;
    if (row.sm_asset_id) {
      spatialMetadata = {
        assetId: row.sm_asset_id,
        hangerAnchorX: Number(row.hanger_anchor_x ?? DEFAULT_HANGER_ANCHOR_X),
        hangerAnchorY: Number(row.hanger_anchor_y ?? DEFAULT_HANGER_ANCHOR_Y),
        boundingBoxJsonb: parseJsonObject<Record<string, unknown> | null>(
          row.bounding_box_jsonb,
          null,
        ),
        layerZHint: row.layer_z_hint !== null ? Number(row.layer_z_hint) : null,
        updatedAt: toIsoString(row.sm_updated_at),
      };
    }

    return {
      id: row.id,
      assetType: row.asset_type as MediaAssetType,
      bucketName: row.bucket_name,
      originalKey: row.original_key,
      ...(row.asset_type === MediaAssetType.GARMENT_MODEL_3D_GLB && publicUrl
        ? { originalUrl: publicUrl }
        : {}),
      ...(publicUrl ? { publicUrl } : {}),
      variants,
      mimeType: row.mime_type,
      sizeBytes: Number(row.size_bytes ?? 0),
      width: row.width !== null ? Number(row.width) : null,
      height: row.height !== null ? Number(row.height) : null,
      hasAlpha: Boolean(row.has_alpha),
      dominantHex: row.dominant_hex ?? null,
      uploadedBy: row.uploaded_by ?? null,
      supplierId: row.supplier_id ?? null,
      status: row.status,
      rejectionReason: row.rejection_reason ?? null,
      spatialMetadata,
      createdAt: toIsoString(row.created_at),
    };
  }

  private async fetchJoinedAssetRow(assetId: string): Promise<MediaAssetJoinedRow | null> {
    if (!isValidUuid(assetId)) {
      return null;
    }
    const res = await this.db.query<MediaAssetJoinedRow>(
      `
      SELECT
        m.id,
        m.asset_type,
        m.bucket_name,
        m.original_key,
        m.variants_jsonb,
        m.mime_type,
        m.size_bytes,
        m.width,
        m.height,
        m.has_alpha,
        m.dominant_hex,
        m.uploaded_by,
        m.supplier_id,
        m.status,
        m.rejection_reason,
        m.created_at,
        s.asset_id AS sm_asset_id,
        s.hanger_anchor_x,
        s.hanger_anchor_y,
        s.bounding_box_jsonb,
        s.layer_z_hint,
        s.updated_at AS sm_updated_at
      FROM media_assets m
      LEFT JOIN asset_spatial_metadata s ON s.asset_id = m.id
      WHERE m.id = $1
      LIMIT 1
      `,
      [assetId],
    );
    return res.rows[0] ?? null;
  }

  private async purgeRawAndReject(
    assetId: string,
    bucketName: string,
    objectKey: string,
    rejectionReason: string,
    extra: {
      sizeBytes?: number;
      width?: number | null;
      height?: number | null;
      hasAlpha?: boolean;
    } = {},
  ): Promise<void> {
    try {
      await this.storage.deleteObject(bucketName, objectKey);
    } catch (err: unknown) {
      this.logger.warn(
        {
          assetId,
          bucketName,
          objectKey,
          err: err instanceof Error ? err.message : String(err),
        },
        'Warning while purging rejected object from MinIO',
      );
    }

    await this.db.query(
      `
      UPDATE media_assets
      SET
        status = 'REJECTED',
        rejection_reason = $2,
        size_bytes = COALESCE($3, size_bytes),
        width = COALESCE($4, width),
        height = COALESCE($5, height),
        has_alpha = COALESCE($6, has_alpha)
      WHERE id = $1
      `,
      [
        assetId,
        rejectionReason,
        extra.sizeBytes ?? null,
        extra.width ?? null,
        extra.height ?? null,
        extra.hasAlpha ?? null,
      ],
    );
  }

  async presignUpload(rawBody: unknown, actor: MediaActorContext): Promise<PresignResult> {
    const rawRec =
      rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : null;
    const rawAssetType = rawRec ? normalizeRawAssetType(rawRec.assetType) : '';
    const rawMime =
      rawRec && typeof rawRec.mimeType === 'string'
        ? rawRec.mimeType.split(';')[0]?.trim().toLowerCase() ?? ''
        : '';

    // SEC-COM-02: Strict MIME allowlist on presign (reject text/html, image/svg+xml, application/xhtml+xml, text/javascript, etc.)
    const isDocumentAssetType =
      rawAssetType === MediaAssetType.PAYMENT_ADVICE || rawAssetType === 'DOCUMENT';
    const isGlbAssetType = rawAssetType === MediaAssetType.GARMENT_MODEL_3D_GLB;
    const isAllowedPresignMime =
      (!isGlbAssetType && SAFE_PRESIGN_IMAGE_MIME_TYPES.has(rawMime)) ||
      (rawAssetType === MediaAssetType.HERO_VIDEO && SAFE_PRESIGN_VIDEO_MIME_TYPES.has(rawMime)) ||
      (isDocumentAssetType && SAFE_PRESIGN_DOCUMENT_MIME_TYPES.has(rawMime)) ||
      (isGlbAssetType && SAFE_PRESIGN_GLB_MIME_TYPES.has(rawMime));

    if (!rawMime || !isAllowedPresignMime) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message:
          'Loại MIME không được phép tải lên (chỉ chấp nhận JPEG, PNG, WebP, AVIF, MP4/WebM cho video, GLB cho GARMENT_MODEL_3D_GLB, và PDF cho chứng từ PAYMENT_ADVICE). / Disallowed MIME type for presign upload.',
        details: { mimeType: rawMime || null, assetType: rawAssetType || null },
      });
    }

    const bodyObj = rawRec
      ? {
          ...rawRec,
          assetType: rawAssetType,
          mimeType: rawMime,
        }
      : rawBody;
    const parsed = ExtendedPresignRequestSchema.safeParse(bodyObj);
    if (!parsed.success) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: 'Dữ liệu yêu cầu presign không hợp lệ. / Invalid presign request payload.',
        details: { issues: parsed.error.issues },
      });
    }

    const input = parsed.data;
    const maxBytes = this.maxBytesForAssetType(input.assetType);
    if (input.sizeBytes > maxBytes) {
      const limitMb = Math.round(maxBytes / (1024 * 1024));
      throw new MediaApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        `Kích thước tệp vượt quá giới hạn tối đa ${limitMb}MB. / File size exceeds ${limitMb}MB limit.`,
        { sizeBytes: input.sizeBytes, maxUploadBytes: maxBytes },
      );
    }

    // Tenant boundary: x-supplier-id header always overrides body supplierId
    let effectiveSupplierId: string | null = actor.supplierId;
    if (!effectiveSupplierId && input.supplierId) {
      if (!isValidUuid(input.supplierId)) {
        throw new MediaApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'supplierId phải là UUID hợp lệ. / supplierId must be a valid UUID.',
        );
      }
      effectiveSupplierId = input.supplierId;
    }

    const assetId = randomUUID();
    const { bucketName, objectKey } = this.resolveBucketAndKey(
      assetId,
      input.assetType,
      input.fileName,
    );

    const expiresInSeconds = 300;
    const uploadUrl = await this.storage.presignPutObject(
      bucketName,
      objectKey,
      input.mimeType,
      expiresInSeconds,
    );

    await this.db.query(
      `
      INSERT INTO media_assets (
        id, asset_type, bucket_name, original_key, variants_jsonb,
        mime_type, size_bytes, uploaded_by, supplier_id, status
      )
      VALUES ($1, $2, $3, $4, '{}'::jsonb, $5, $6, $7, $8, 'PENDING')
      `,
      [
        assetId,
        input.assetType,
        bucketName,
        objectKey,
        input.mimeType,
        input.sizeBytes,
        actor.userId,
        effectiveSupplierId,
      ],
    );

    return {
      assetId,
      bucketName,
      objectKey,
      uploadUrl,
      method: 'PUT',
      expiresInSeconds,
      requiredHeaders: {
        'Content-Type': input.mimeType,
      },
      publicBaseUrl: this.config.publicBaseUrl,
    };
  }

  async uploadAndFinalize(
    input: DirectUploadInput,
    actor: MediaActorContext,
  ): Promise<MediaAssetDto> {
    const normalizedType = normalizeRawAssetType(input.assetType);
    const assetTypeParsed = ExtendedMediaAssetTypeSchema.safeParse(normalizedType);
    if (!assetTypeParsed.success) {
      throw new MediaApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'assetType không hợp lệ. / Invalid assetType.',
        {
          allowedAssetTypes: [
            ...Object.values(MediaAssetType),
            ...STAGE8_EXTRA_ASSET_TYPES,
          ],
        },
      );
    }

    const assetType = assetTypeParsed.data;
    const buffer = input.buffer;

    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      throw new MediaApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Tệp tải lên rỗng. / Uploaded file buffer is empty.',
      );
    }

    const maxBytes = this.maxBytesForAssetType(assetType);
    if (buffer.length > maxBytes) {
      const limitMb = Math.round(maxBytes / (1024 * 1024));
      throw new MediaApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        `Kích thước tệp vượt quá giới hạn tối đa ${limitMb}MB. / File size exceeds ${limitMb}MB limit.`,
        { sizeBytes: buffer.length, maxUploadBytes: maxBytes },
      );
    }

    let effectiveSupplierId: string | null = actor.supplierId;
    if (!effectiveSupplierId && input.supplierId) {
      if (!isValidUuid(input.supplierId)) {
        throw new MediaApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'supplierId phải là UUID hợp lệ. / supplierId must be a valid UUID.',
        );
      }
      effectiveSupplierId = input.supplierId;
    }

    const assetId = randomUUID();
    const declaredMimeType =
      input.mimeType?.split(';')[0]?.trim().toLowerCase() || 'application/octet-stream';
    if (
      assetType === MediaAssetType.GARMENT_MODEL_3D_GLB &&
      !SAFE_PRESIGN_GLB_MIME_TYPES.has(declaredMimeType)
    ) {
      throw new MediaApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'GARMENT_MODEL_3D_GLB chỉ chấp nhận MIME model/gltf-binary hoặc application/octet-stream. / Invalid MIME type for GARMENT_MODEL_3D_GLB.',
        { mimeType: declaredMimeType, assetType },
      );
    }
    const { bucketName, objectKey } = this.resolveBucketAndKey(
      assetId,
      assetType,
      input.fileName,
    );

    await this.db.query(
      `
      INSERT INTO media_assets (
        id, asset_type, bucket_name, original_key, variants_jsonb,
        mime_type, size_bytes, uploaded_by, supplier_id, status
      )
      VALUES ($1, $2, $3, $4, '{}'::jsonb, $5, $6, $7, $8, 'PENDING')
      `,
      [
        assetId,
        assetType,
        bucketName,
        objectKey,
        declaredMimeType,
        buffer.length,
        actor.userId,
        effectiveSupplierId,
      ],
    );

    // Upload raw object to MinIO first, then run the exact same finalize validation & purge pipeline
    await this.storage.putObject(bucketName, objectKey, buffer, declaredMimeType);

    return this.finalizeAsset(
      assetId,
      {
        hangerAnchorX: input.hangerAnchorX,
        hangerAnchorY: input.hangerAnchorY,
        boundingBoxJsonb: input.boundingBoxJsonb,
        layerZHint: input.layerZHint,
        productId: input.productId,
        variantId: input.variantId,
      },
      actor,
    );
  }

  async finalizeAsset(
    assetId: string,
    rawBody: unknown,
    actor: MediaActorContext,
  ): Promise<MediaAssetDto> {
    return executeFinalizeAssetPipeline({
      assetId,
      rawBody,
      actor,
      config: this.config,
      db: this.db,
      storage: this.storage,
      eventPublisher: this.eventPublisher,
      getPrivateDocumentsBucket: () => this.getPrivateDocumentsBucket(),
      maxBytesForAssetType: (assetType) => this.maxBytesForAssetType(assetType),
      buildPublicObjectUrl: (bucket, key) => this.buildPublicObjectUrl(bucket, key),
      buildInternalMinioUrl: (bucket, key) => this.buildInternalMinioUrl(bucket, key),
      fetchJoinedAssetRow: (id) => this.fetchJoinedAssetRow(id),
      mapRowToDto: (row) => this.mapRowToDto(row),
      purgeRawAndReject: (id, bucketName, objectKey, rejectionReason, extra) =>
        this.purgeRawAndReject(id, bucketName, objectKey, rejectionReason, extra),
    });
  }

  async listAssets(query: ListMediaQuery, actor: MediaActorContext): Promise<ListMediaResult> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (query.assetType) {
      const parsedType = ExtendedMediaAssetTypeSchema.safeParse(
        normalizeRawAssetType(query.assetType),
      );
      if (!parsedType.success) {
        throw new MediaApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'Giá trị lọc assetType không hợp lệ. / Invalid assetType filter.',
        );
      }
      params.push(parsedType.data);
      conditions.push(`m.asset_type = $${params.length}`);
    }

    if (query.status) {
      const parsedStatus = MediaAssetStatusSchema.safeParse(query.status);
      if (!parsedStatus.success) {
        throw new MediaApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'Giá trị lọc status không hợp lệ. / Invalid status filter.',
        );
      }
      params.push(parsedStatus.data);
      conditions.push(`m.status = $${params.length}`);
    }

    // Strict tenant isolation: x-supplier-id header overrides query param
    const effectiveSupplierId = actor.supplierId ?? (query.supplierId?.trim() || null);
    if (effectiveSupplierId) {
      if (!isValidUuid(effectiveSupplierId)) {
        throw new MediaApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'supplierId phải là UUID hợp lệ. / supplierId must be a valid UUID.',
        );
      }
      params.push(effectiveSupplierId);
      conditions.push(`m.supplier_id = $${params.length}`);
    }

    const page = Math.max(1, Number.isFinite(query.page) ? Math.trunc(query.page as number) : 1);
    const pageSize = Math.min(
      100,
      Math.max(1, Number.isFinite(query.pageSize) ? Math.trunc(query.pageSize as number) : 20),
    );
    const offset = (page - 1) * pageSize;

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const countRes = await this.db.query<{ total: string | number }>(
      `SELECT COUNT(*)::int AS total FROM media_assets m ${whereClause}`,
      params,
    );
    const total = Number(countRes.rows[0]?.total ?? 0);

    const listParams = [...params, pageSize, offset];
    const limitParam = `$${listParams.length - 1}`;
    const offsetParam = `$${listParams.length}`;

    const rowsRes = await this.db.query<MediaAssetJoinedRow>(
      `
      SELECT
        m.id,
        m.asset_type,
        m.bucket_name,
        m.original_key,
        m.variants_jsonb,
        m.mime_type,
        m.size_bytes,
        m.width,
        m.height,
        m.has_alpha,
        m.dominant_hex,
        m.uploaded_by,
        m.supplier_id,
        m.status,
        m.rejection_reason,
        m.created_at,
        s.asset_id AS sm_asset_id,
        s.hanger_anchor_x,
        s.hanger_anchor_y,
        s.bounding_box_jsonb,
        s.layer_z_hint,
        s.updated_at AS sm_updated_at
      FROM media_assets m
      LEFT JOIN asset_spatial_metadata s ON s.asset_id = m.id
      ${whereClause}
      ORDER BY m.created_at DESC
      LIMIT ${limitParam} OFFSET ${offsetParam}
      `,
      listParams,
    );

    return {
      items: rowsRes.rows.map((row: MediaAssetJoinedRow) => this.mapRowToDto(row)),
      total,
      page,
      pageSize,
    };
  }

  async getAssetById(assetId: string, actor: MediaActorContext): Promise<MediaAssetDto> {
    const row = await this.fetchJoinedAssetRow(assetId);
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
        'Bạn không có quyền xem tài nguyên media của nhà cung cấp khác. / Cross-tenant media access denied.',
      );
    }

    return this.mapRowToDto(row);
  }

  async deleteAsset(
    assetId: string,
    actor: MediaActorContext,
    options: DeleteAssetOptions = {},
  ): Promise<DeleteAssetResult> {
    const row = await this.fetchJoinedAssetRow(assetId);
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
        'Bạn không có quyền xóa tài nguyên media của nhà cung cấp khác. / Cross-tenant media delete denied.',
      );
    }

    // Stage 8 Reference Lock: check if asset is attached to SCHEDULED or ACTIVE hero_stage_slots
    const usage = await this.heroAssetLock.checkAssetUsage(row.id, actor.correlationId);
    const requestedForce = options.force === true;
    const parsedRoles: Role[] = Array.isArray(actor.roles)
      ? actor.roles
          .map((r) => RoleSchema.safeParse(r))
          .filter((res): res is { success: true; data: Role } => res.success)
          .map((res) => res.data)
      : [];
    const hasSuperAdminRole =
      actor.isSuperAdmin === true ||
      (parsedRoles.length > 0 && canForceDeleteActiveAsset(parsedRoles));
    const hasMfaVerified = actor.mfaVerified === true;

    if (usage.inUse) {
      const canForce = requestedForce && hasSuperAdminRole;

      if (canForce && !hasMfaVerified) {
        throw new MediaApiException(
          HttpStatus.FORBIDDEN,
          ErrorCode.MFA_REQUIRED,
          'Thao tác Force Delete video/ảnh đang chạy chiến dịch yêu cầu xác thực 2FA của SUPER_ADMIN.',
          {
            assetId: row.id,
            campaignId: usage.campaignId,
            campaignName: usage.campaignName,
            endsAt: usage.endsAt,
            slotIds: usage.slotIds,
          },
        );
      }

      if (!canForce) {
        const campaignLabel = usage.campaignName
          ? `"${usage.campaignName}"`
          : usage.campaignId
            ? `chiến dịch ${usage.campaignId}`
            : 'chiến dịch đang phát sóng';
        const endsSuffix = usage.endsAt ? ` (kết thúc lúc ${usage.endsAt})` : '';
        throw new MediaApiException(
          HttpStatus.CONFLICT,
          'ASSET_IN_ACTIVE_CAMPAIGN',
          `Không thể xóa video/ảnh đang gắn chiến dịch ${campaignLabel}${endsSuffix}. Chỉ SUPER_ADMIN mới có thể ép xóa (force=true).`,
          {
            code: 'ASSET_IN_ACTIVE_CAMPAIGN',
            assetId: row.id,
            campaignId: usage.campaignId,
            campaignName: usage.campaignName,
            endsAt: usage.endsAt,
            slotIds: usage.slotIds,
            slots: usage.slots,
          },
        );
      }
    }

    // Chặng 3.4a Reference Lock (+ SEC-COM-17b): require SUPER_ADMIN + MFA verified on force=true (matching heroAssetLock)
    if (this.modelStylingAssetLock) {
      const dto = this.mapRowToDto(row);
      const publicUrl =
        dto.publicUrl ?? this.buildPublicObjectUrl(row.bucket_name, row.original_key);
      const modelLock = await this.modelStylingAssetLock.checkAssetLock({
        assetId: row.id,
        publicUrl,
        objectKey: row.original_key,
        correlationId: actor.correlationId,
      });

      if (modelLock.locked) {
        const canForceModelLock = requestedForce && hasSuperAdminRole;

        if (canForceModelLock && !hasMfaVerified) {
          throw new MediaApiException(
            HttpStatus.FORBIDDEN,
            ErrorCode.MFA_REQUIRED,
            'Thao tác Force Delete tài nguyên đang gắn Hồ sơ Người mẫu / Bộ Lookbook yêu cầu xác thực 2FA của SUPER_ADMIN.',
            {
              code: 'MEDIA_ASSET_IN_USE',
              assetId: row.id,
              objectKey: row.original_key,
              publicUrl,
              references: modelLock.references,
            },
          );
        }

        if (!canForceModelLock) {
          const refSummary =
            modelLock.references.length > 0
              ? modelLock.references.map(formatModelLockReferenceLabel).join(', ')
              : 'Hồ sơ Người mẫu / Bộ Lookbook đang xuất bản';
          throw new MediaApiException(
            HttpStatus.CONFLICT,
            ErrorCode.CONFLICT,
            `Không thể xóa tệp media vì đang được sử dụng bởi ${refSummary}. Vui lòng gỡ tham chiếu hoặc chuyển về bản nháp trước khi xóa.`,
            {
              code: 'MEDIA_ASSET_IN_USE',
              assetId: row.id,
              objectKey: row.original_key,
              publicUrl,
              references: modelLock.references,
            },
          );
        }
      }
    }

    const targets = new Map<string, { bucket: string; key: string }>();
    const addTarget = (bucket: string, key: string) => {
      const cleanBucket = bucket.trim();
      const cleanKey = key.trim().replace(/^\/+/, '');
      if (cleanBucket && cleanKey) {
        targets.set(`${cleanBucket}::${cleanKey}`, {
          bucket: cleanBucket,
          key: cleanKey,
        });
      }
    };

    addTarget(row.bucket_name, row.original_key);

    const variants = parseJsonObject<Record<string, MediaVariantEntry>>(
      row.variants_jsonb,
      {},
    );
    const publicBucket = this.config.infra.buckets.public;
    const garmentsBucket = this.config.infra.buckets.garments;
    const resolveVariantBucket = (key: string, url?: string): string => {
      if (typeof url === 'string') {
        const publicMatch = /\/v1\/media\/public\/([^/?#]+)\/(.+)$/.exec(url.trim());
        if (publicMatch?.[1]) {
          return publicMatch[1];
        }
      }
      if (key.startsWith('garments/')) {
        return garmentsBucket;
      }
      if (key.startsWith('variants/')) {
        return publicBucket;
      }
      return row.bucket_name || publicBucket;
    };

    for (const entry of Object.values(variants)) {
      if (entry && typeof entry === 'object' && typeof entry.key === 'string' && entry.key.trim()) {
        const key = entry.key.trim();
        addTarget(resolveVariantBucket(key, entry.url), key);
      } else if (typeof entry === 'string') {
        const publicMatch = /\/v1\/media\/public\/([^/?#]+)\/([^?#]+)$/.exec(entry.trim());
        if (publicMatch?.[1] && publicMatch[2]) {
          addTarget(publicMatch[1], publicMatch[2]);
        }
      }
    }
    if (row.asset_type === MediaAssetType.TRYON_FLAT_3_4) {
      addTarget(publicBucket, `variants/${row.id}/flat_preview_768x1024.webp`);
    }

    // Best-effort MinIO cleanup — never crash if object already missing or storage offline
    for (const target of targets.values()) {
      try {
        await this.storage.deleteObject(target.bucket, target.key);
      } catch (err: unknown) {
        this.logger.warn(
          {
            assetId,
            bucket: target.bucket,
            key: target.key,
            err: err instanceof Error ? err.message : String(err),
          },
          'Best-effort MinIO deleteObject skipped/failed during asset deletion',
        );
      }
    }

    await this.db.query('DELETE FROM media_assets WHERE id = $1', [row.id]);

    let affectedSlotIds: string[] = [];
    let pausedSlotIds: string[] = [];
    let fallbackPosterSlotIds: string[] = [];

    if (usage.inUse && requestedForce) {
      const cb = await this.heroAssetLock.notifyAssetDeleted(row.id, {
        deletedBy: actor.userId,
        force: true,
        correlationId: actor.correlationId,
      });
      affectedSlotIds =
        cb.affectedSlotIds.length > 0 ? cb.affectedSlotIds : usage.slotIds;
      pausedSlotIds = cb.pausedSlotIds;
      fallbackPosterSlotIds = cb.fallbackPosterSlotIds;
    }

    const wasForcedActive = usage.inUse && requestedForce;
    return {
      deleted: true,
      assetId: row.id,
      forced: wasForcedActive,
      affectedSlotIds,
      pausedSlotIds,
      fallbackPosterSlotIds,
      affectedCampaignId: wasForcedActive ? usage.campaignId : null,
      affectedCampaignName: wasForcedActive ? usage.campaignName : null,
      invalidateHomeStageCache: wasForcedActive,
      cacheInvalidationRequired: wasForcedActive,
      cacheKeysToInvalidate: wasForcedActive ? ['storefront:home-stage*'] : [],
      ...(wasForcedActive ? { auditAction: 'FORCE_DELETE_ACTIVE_ASSET' as const } : {}),
    };
  }

  private async resolvePosterSourceImageBuffer(imageUrl: string | null | undefined): Promise<Buffer | null> {
    const clean = imageUrl?.trim();
    if (!clean) {
      return null;
    }

    // Fast path: if URL points to this media-pipeline public proxy, read directly from MinIO
    const publicPrefixMatch = /\/v1\/media\/public\/([^/]+)\/(.+)$/.exec(clean);
    if (publicPrefixMatch) {
      try {
        const bucket = decodeURIComponent(publicPrefixMatch[1]).trim();
        const key = publicPrefixMatch[2]
          .split('/')
          .map((seg) => decodeURIComponent(seg))
          .join('/')
          .replace(/^\/+/, '');
        if (
          !this.isPrivateProtectedBucket(bucket) &&
          this.isPublicBucketOrPreview(bucket, key) &&
          !isUnsafeObjectKey(key) &&
          !key.toLowerCase().startsWith('raw/')
        ) {
          const buf = await this.storage.getObjectBuffer(bucket, key);
          if (buf && buf.length > 0 && buf.length <= this.config.maxUploadBytes) {
            const magic = detectMagicBytes(buf);
            if (magic.valid && magic.kind === 'image') {
              return buf;
            }
          }
        }
      } catch {
        // Fall through to HTTP fetch or monogram fallback
      }
    }

    if (/^https?:\/\//i.test(clean)) {
      const safeTarget = await this.validatePublicRemoteImageUrlForSsrf(clean);
      if (!safeTarget) {
        this.logger.warn(
          { imageUrl: clean.slice(0, 120) },
          'Blocked promo-poster remote imageUrl by SSRF guard',
        );
        return null;
      }

      try {
        const fetched = await this.fetchPinnedPublicImageBuffer(safeTarget, {
          timeoutMs: 4000,
          maxBytes: this.config.maxUploadBytes,
        });
        if (fetched.ok && fetched.buffer && fetched.buffer.length > 0) {
          const magic = detectMagicBytes(fetched.buffer);
          if (magic.valid && magic.kind === 'image') {
            return fetched.buffer;
          }
        }
      } catch {
        // Gracefully use luxury fallback frame if remote URL unreachable, redirected, or oversized
      }
    }

    return null;
  }

  private async fetchPinnedPublicImageBuffer(
    target: { url: URL; pinnedIp: string; family: 4 | 6 },
    opts: { timeoutMs: number; maxBytes: number },
  ): Promise<{ ok: boolean; status: number; buffer: Buffer | null; tooLarge?: boolean }> {
    const isHttps = target.url.protocol === 'https:';
    const transport = isHttps ? https : http;
    const hostname = target.url.hostname.replace(/^\[|\]$/g, '');
    const port = target.url.port ? Number.parseInt(target.url.port, 10) : isHttps ? 443 : 80;
    const requestPath = `${target.url.pathname || '/'}${target.url.search || ''}`;

    return new Promise((resolve) => {
      let settled = false;
      const done = (result: { ok: boolean; status: number; buffer: Buffer | null; tooLarge?: boolean }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };

      const lookupPinned: http.RequestOptions['lookup'] = (
        _host: string,
        lookupOpts: unknown,
        callback?: unknown,
      ) => {
        if (typeof lookupOpts === 'function') {
          (lookupOpts as (err: null, address: string, family: number) => void)(
            null,
            target.pinnedIp,
            target.family,
          );
          return;
        }
        const cb = callback as (
          err: null,
          address: string | Array<{ address: string; family: number }>,
          family?: number,
        ) => void;
        if (lookupOpts && typeof lookupOpts === 'object' && (lookupOpts as { all?: boolean }).all) {
          cb(null, [{ address: target.pinnedIp, family: target.family }]);
          return;
        }
        cb(null, target.pinnedIp, target.family);
      };

      const req = transport.request(
        {
          hostname,
          port,
          path: requestPath,
          method: 'GET',
          headers: {
            Host: target.url.host,
            Accept: 'image/png,image/jpeg,image/webp,image/avif,*/*;q=0.1',
          },
          lookup: lookupPinned,
          ...(isHttps ? { servername: hostname } : {}),
        },
        (res) => {
          const status = res.statusCode ?? 0;
          // Equivalent to redirect: 'error' — reject any 3xx redirect to prevent SSRF redirect bypass
          if (status >= 300 && status < 400) {
            res.destroy();
            done({ ok: false, status, buffer: null });
            return;
          }
          if (status < 200 || status >= 300) {
            res.resume();
            done({ ok: false, status, buffer: null });
            return;
          }
          const contentLengthRaw = res.headers['content-length'];
          if (typeof contentLengthRaw === 'string') {
            const declaredLen = Number.parseInt(contentLengthRaw, 10);
            if (Number.isFinite(declaredLen) && declaredLen > opts.maxBytes) {
              res.destroy();
              done({ ok: false, status, buffer: null, tooLarge: true });
              return;
            }
          }
          const chunks: Buffer[] = [];
          let totalBytes = 0;
          res.on('data', (chunk: Buffer | Uint8Array) => {
            if (settled) return;
            const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            totalBytes += b.length;
            if (totalBytes > opts.maxBytes) {
              res.destroy();
              done({ ok: false, status, buffer: null, tooLarge: true });
              return;
            }
            chunks.push(b);
          });
          res.on('end', () => {
            done({ ok: true, status, buffer: Buffer.concat(chunks, totalBytes) });
          });
          res.on('error', () => {
            done({ ok: false, status, buffer: null });
          });
        },
      );

      const timer = setTimeout(() => {
        req.destroy();
        done({ ok: false, status: 0, buffer: null });
      }, opts.timeoutMs);

      req.on('error', () => {
        done({ ok: false, status: 0, buffer: null });
      });
      req.end();
    });
  }

  private isBlockedSsrfIp(rawIp: string): boolean {
    return isPrivateOrReservedIpAddress(rawIp);
  }

  private async validatePublicRemoteImageUrlForSsrf(
    rawUrl: string,
  ): Promise<{ url: URL; pinnedIp: string; family: 4 | 6 } | null> {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      return null;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return null;
    }
    if (parsed.username || parsed.password) {
      return null;
    }
    const hostname = parsed.hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
    if (
      !hostname ||
      hostname === 'localhost' ||
      hostname.endsWith('.localhost') ||
      hostname.endsWith('.local') ||
      hostname.endsWith('.internal') ||
      hostname === 'metadata.google.internal' ||
      hostname === 'metadata.goog'
    ) {
      return null;
    }

    const literalIpVersion = net.isIP(hostname);
    if (literalIpVersion !== 0) {
      if (this.isBlockedSsrfIp(hostname)) {
        return null;
      }
      return {
        url: parsed,
        pinnedIp: hostname,
        family: literalIpVersion === 6 ? 6 : 4,
      };
    }

    try {
      const records = await dns.lookup(hostname, { all: true, verbatim: true });
      if (!records || records.length === 0) {
        return null;
      }
      for (const rec of records) {
        if (this.isBlockedSsrfIp(rec.address)) {
          return null;
        }
      }
      const primary = records[0]!;
      return {
        url: parsed,
        pinnedIp: primary.address,
        family: primary.family === 6 ? 6 : 4,
      };
    } catch {
      return null;
    }
  }

  async generatePromoPoster(
    rawBody: unknown,
    actor: MediaActorContext,
  ): Promise<GeneratePromoPosterResult> {
    const parsed = GeneratePromoPosterRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new MediaApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu tạo Promo Poster không hợp lệ. / Invalid promo-poster request payload.',
        { issues: parsed.error.issues },
      );
    }

    const input = parsed.data;
    const productImageBuffer = await this.resolvePosterSourceImageBuffer(input.imageUrl);
    const rendered = await renderPromoPosterPng({
      productName: input.productName,
      imageUrl: input.imageUrl,
      productImageBuffer,
      originalPriceVnd: input.originalPriceVnd,
      salePriceVnd: input.salePriceVnd,
      campaignTitle: input.campaignTitle,
      badgeText: input.badgeText?.trim() || 'ƯU ĐÃI ĐẶC QUYỀN',
      targetUrl: input.targetUrl,
      voucherCode: input.voucherCode,
    });

    const assetId = randomUUID();
    const bucketName = this.config.infra.buckets.assets;
    const objectKey = `posters/promo/${assetId}/promo-poster.png`;

    await this.storage.putObject(bucketName, objectKey, rendered.buffer, rendered.mimeType);
    const url = this.buildPublicObjectUrl(bucketName, objectKey);

    const variants: Record<string, MediaVariantEntry> = {
      poster: {
        key: objectKey,
        url,
        width: rendered.width,
        height: rendered.height,
        mimeType: rendered.mimeType,
        sizeBytes: rendered.sizeBytes,
      },
      preview_url: url,
    };

    await this.db.query(
      `
      INSERT INTO media_assets (
        id, asset_type, bucket_name, original_key, variants_jsonb,
        mime_type, size_bytes, width, height, has_alpha, uploaded_by, supplier_id, status
      )
      VALUES ($1, 'PROMO_POSTER', $2, $3, $4::jsonb, $5, $6, $7, $8, FALSE, $9, $10, 'READY')
      `,
      [
        assetId,
        bucketName,
        objectKey,
        JSON.stringify(variants),
        rendered.mimeType,
        rendered.sizeBytes,
        rendered.width,
        rendered.height,
        actor.userId,
        actor.supplierId,
      ],
    );

    const createdAt = new Date().toISOString();
    return {
      assetId,
      url,
      publicUrl: url,
      bucketName,
      objectKey,
      width: rendered.width,
      height: rendered.height,
      mimeType: rendered.mimeType,
      sizeBytes: rendered.sizeBytes,
      qrTargetUrl: input.targetUrl,
      qrVersion: rendered.qrVersion,
      createdAt,
    };
  }

  async getSpatialMetadataMap(): Promise<SpatialMetadataMap> {
    const res = await this.db.query<SpatialMetadataRow>(
      `
      SELECT
        asset_id,
        hanger_anchor_x,
        hanger_anchor_y,
        bounding_box_jsonb,
        layer_z_hint,
        updated_at
      FROM asset_spatial_metadata
      `,
    );

    const map: SpatialMetadataMap = {};
    for (const row of res.rows) {
      map[row.asset_id] = {
        assetId: row.asset_id,
        hangerAnchorX: Number(row.hanger_anchor_x ?? DEFAULT_HANGER_ANCHOR_X),
        hangerAnchorY: Number(row.hanger_anchor_y ?? DEFAULT_HANGER_ANCHOR_Y),
        boundingBoxJsonb: parseJsonObject<Record<string, unknown> | null>(
          row.bounding_box_jsonb,
          null,
        ),
        layerZHint: row.layer_z_hint !== null ? Number(row.layer_z_hint) : null,
        updatedAt: toIsoString(row.updated_at),
      };
    }

    return map;
  }

  async registerSeedAssets(rawBody: unknown): Promise<RegisterSeedAssetsResult> {
    const parsed = RegisterSeedAssetsRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new MediaApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Danh sách seed assets đăng ký không hợp lệ. / Invalid register-seed-assets payload.',
        { issues: parsed.error.issues },
      );
    }

    const { assets } = parsed.data;
    if (assets.length === 0) {
      return {
        registered: 0,
        spatialInitialized: 0,
        totalReceived: 0,
        assetIds: [],
      };
    }

    let registered = 0;
    let spatialInitialized = 0;

    await this.db.transaction(async (tx) => {
      for (const item of assets) {
        const bucketName = item.bucketName || this.config.infra.buckets.public;
        const variants = item.variants ?? {};
        const mimeType = item.mimeType || 'image/webp';
        const sizeBytes = item.sizeBytes ?? 0;
        const hasAlpha = item.hasAlpha ?? true;

        const assetRes = await tx.query<{ id: string }>(
          `
          INSERT INTO media_assets (
            id,
            asset_type,
            bucket_name,
            original_key,
            variants_jsonb,
            mime_type,
            size_bytes,
            width,
            height,
            has_alpha,
            dominant_hex,
            status
          )
          VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10, $11, 'READY')
          ON CONFLICT (id) DO NOTHING
          RETURNING id
          `,
          [
            item.id,
            item.assetType,
            bucketName,
            item.originalKey,
            JSON.stringify(variants),
            mimeType,
            sizeBytes,
            item.width ?? null,
            item.height ?? null,
            hasAlpha,
            item.dominantHex ?? null,
          ],
        );
        if (assetRes.rows.length > 0) {
          registered += 1;
        }

        const anchorX = item.hangerAnchorX ?? DEFAULT_HANGER_ANCHOR_X;
        const anchorY = item.hangerAnchorY ?? DEFAULT_HANGER_ANCHOR_Y;
        const boundingBox =
          item.boundingBoxJsonb !== undefined ? item.boundingBoxJsonb : DEFAULT_BOUNDING_BOX;
        const layerZHint =
          item.layerZHint !== undefined ? item.layerZHint : DEFAULT_LAYER_Z_HINT;

        const spatialRes = await tx.query<{ asset_id: string }>(
          `
          INSERT INTO asset_spatial_metadata (
            asset_id,
            hanger_anchor_x,
            hanger_anchor_y,
            bounding_box_jsonb,
            layer_z_hint,
            updated_at
          )
          VALUES ($1, $2, $3, $4::jsonb, $5, NOW())
          ON CONFLICT (asset_id) DO UPDATE SET
            hanger_anchor_x = EXCLUDED.hanger_anchor_x,
            hanger_anchor_y = EXCLUDED.hanger_anchor_y,
            updated_at = NOW()
          WHERE ABS(asset_spatial_metadata.hanger_anchor_y - 0.06) < 0.005
          RETURNING asset_id
          `,
          [
            item.id,
            anchorX,
            anchorY,
            boundingBox !== null ? JSON.stringify(boundingBox) : null,
            layerZHint,
          ],
        );
        if (spatialRes.rows.length > 0) {
          spatialInitialized += 1;
        }
      }
    });

    return {
      registered,
      spatialInitialized,
      totalReceived: assets.length,
      assetIds: assets.map((item) => item.id),
    };
  }

  async updateSpatialMetadata(
    assetId: string,
    rawBody: unknown,
    actor: MediaActorContext,
  ): Promise<UpdateSpatialMetadataResult> {
    const parsed = UpdateSpatialMetadataSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new MediaApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Tọa độ neo không gian (spatial metadata) không hợp lệ. / Invalid spatial metadata payload.',
        { issues: parsed.error.issues },
      );
    }

    const row = await this.fetchJoinedAssetRow(assetId);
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
        'Bạn không có quyền hiệu chỉnh tài nguyên media của nhà cung cấp khác. / Cross-tenant media access denied.',
      );
    }

    const input = parsed.data;
    const existingBox = parseJsonObject<Record<string, unknown> | null>(
      row.bounding_box_jsonb,
      null,
    );
    const nextBoundingBox =
      input.boundingBoxJsonb !== undefined ? input.boundingBoxJsonb : existingBox;
    const nextLayerZHint =
      input.layerZHint !== undefined
        ? input.layerZHint
        : (row.layer_z_hint ?? DEFAULT_LAYER_Z_HINT);

    await this.db.query(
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
      [
        assetId,
        input.hangerAnchorX,
        input.hangerAnchorY,
        nextBoundingBox !== null ? JSON.stringify(nextBoundingBox) : null,
        nextLayerZHint,
      ],
    );

    const updated = await this.fetchJoinedAssetRow(assetId);
    if (!updated) {
      throw new MediaApiException(
        HttpStatus.INTERNAL_SERVER_ERROR,
        ErrorCode.INTERNAL_ERROR,
        'Failed to reload updated media spatial metadata.',
      );
    }

    const dto = this.mapRowToDto(updated);
    const spatialMetadata: AssetSpatialMetadataDto = dto.spatialMetadata ?? {
      assetId,
      hangerAnchorX: input.hangerAnchorX,
      hangerAnchorY: input.hangerAnchorY,
      boundingBoxJsonb: nextBoundingBox,
      layerZHint: nextLayerZHint,
      updatedAt: new Date().toISOString(),
    };

    return {
      ...dto,
      ...spatialMetadata,
      spatialMetadata,
    };
  }

  private validatePublicBucketAndKey(
    bucket: string,
    rawKey: string,
  ): { cleanBucket: string; cleanKey: string } {
    const cleanBucket = bucket.trim();
    const cleanKey = rawKey.replace(/^\/+/, '');

    // Hard privacy rule: NEVER serve atelier-private-tryon or atelier-documents unsigned -> 403 Forbidden
    if (this.isPrivateProtectedBucket(cleanBucket)) {
      throw new MediaApiException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        `Truy cập công khai không ký tên vào bucket riêng tư "${cleanBucket}" bị nghiêm cấm (403). / Unsigned access to private bucket is strictly forbidden.`,
        { bucket: cleanBucket },
      );
    }

    // Allow atelier-public & atelier-assets freely, or strictly authorized preview prefixes on atelier-garments
    if (!this.isPublicBucketOrPreview(cleanBucket, cleanKey)) {
      throw new MediaApiException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        'Bucket hoặc đối tượng này không được phép truy cập công khai. / Public access denied for requested bucket or object.',
        { bucket: cleanBucket },
      );
    }

    if (isUnsafeObjectKey(cleanKey)) {
      throw new MediaApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Đường dẫn đối tượng không hợp lệ. / Invalid object key.',
      );
    }

    // SEC-COM-02: Block unfinalized raw/ staging objects from being served publicly (prevents stored XSS via skipped finalize)
    if (cleanKey.toLowerCase().startsWith('raw/')) {
      throw new MediaApiException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        'Không cho phép truy cập công khai đối tượng thô chưa hoàn tất xử lý (raw/). / Public access to unfinalized raw/ objects is strictly forbidden.',
        { bucket: cleanBucket, key: cleanKey },
      );
    }

    return { cleanBucket, cleanKey };
  }

  private assertSafePublicStreamContentType(
    rawContentType: string | undefined,
    cleanBucket: string,
    cleanKey: string,
  ): string {
    // SEC-COM-02: Never stream active web content (HTML, SVG, JS, XML) inline via public proxy
    const normalizedContentType = (rawContentType || '').split(';')[0]?.trim().toLowerCase() ?? '';
    if (!SAFE_PUBLIC_STREAM_MIME_TYPES.has(normalizedContentType)) {
      throw new MediaApiException(
        HttpStatus.FORBIDDEN,
        ErrorCode.FORBIDDEN,
        `Định dạng nội dung "${normalizedContentType || 'unknown'}" không được phép phát trực tiếp qua proxy công khai. / Disallowed Content-Type for public media streaming.`,
        { bucket: cleanBucket, key: cleanKey, contentType: normalizedContentType },
      );
    }
    return normalizedContentType;
  }

  async getPublicObject(bucket: string, rawKey: string): Promise<StoredObjectResult> {
    const { cleanBucket, cleanKey } = this.validatePublicBucketAndKey(bucket, rawKey);
    const stored = await this.storage.getObjectWithMeta(cleanBucket, cleanKey);
    if (!stored) {
      throw new MediaApiException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        'Không tìm thấy đối tượng media trên MinIO. / Requested media object was not found.',
        { bucket: cleanBucket, key: cleanKey },
      );
    }
    const contentType = this.assertSafePublicStreamContentType(
      stored.contentType,
      cleanBucket,
      cleanKey,
    );
    return {
      ...stored,
      contentType,
    };
  }

  async openPublicObjectStream(
    bucket: string,
    rawKey: string,
    rangeHeader?: string,
  ): Promise<
    | {
        kind: 'full';
        stream: Readable;
        contentType: string;
        contentLength: number;
        totalLength: number;
        etag?: string;
      }
    | {
        kind: 'partial';
        stream: Readable;
        contentType: string;
        contentLength: number;
        totalLength: number;
        contentRange: string;
        etag?: string;
      }
    | {
        kind: 'unsatisfiable';
        contentType: string;
        totalLength: number;
        etag?: string;
      }
  > {
    const { cleanBucket, cleanKey } = this.validatePublicBucketAndKey(bucket, rawKey);
    const storageAny = this.storage as MinioStorageService & {
      headObjectMeta?: MinioStorageService['headObjectMeta'];
      openObjectStream?: MinioStorageService['openObjectStream'];
    };

    if (
      typeof storageAny.headObjectMeta === 'function' &&
      typeof storageAny.openObjectStream === 'function'
    ) {
      const meta = await storageAny.headObjectMeta(cleanBucket, cleanKey);
      if (!meta) {
        throw new MediaApiException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          'Không tìm thấy đối tượng media trên MinIO. / Requested media object was not found.',
          { bucket: cleanBucket, key: cleanKey },
        );
      }
      const contentType = this.assertSafePublicStreamContentType(
        meta.contentType,
        cleanBucket,
        cleanKey,
      );

      if (rangeHeader && rangeHeader.trim().length > 0) {
        const parsedRange = parseHttpByteRange(rangeHeader, meta.contentLength);
        if (parsedRange === 'unsatisfiable') {
          return {
            kind: 'unsatisfiable',
            contentType,
            totalLength: meta.contentLength,
            etag: meta.etag,
          };
        }
        const stream = await storageAny.openObjectStream(cleanBucket, cleanKey, parsedRange);
        if (!stream) {
          throw new MediaApiException(
            HttpStatus.NOT_FOUND,
            ErrorCode.NOT_FOUND,
            'Không tìm thấy đối tượng media trên MinIO. / Requested media object was not found.',
            { bucket: cleanBucket, key: cleanKey },
          );
        }
        return {
          kind: 'partial',
          stream,
          contentType,
          contentLength: parsedRange.end - parsedRange.start + 1,
          totalLength: meta.contentLength,
          contentRange: `bytes ${parsedRange.start}-${parsedRange.end}/${meta.contentLength}`,
          etag: meta.etag,
        };
      }

      const stream = await storageAny.openObjectStream(cleanBucket, cleanKey);
      if (!stream) {
        throw new MediaApiException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          'Không tìm thấy đối tượng media trên MinIO. / Requested media object was not found.',
          { bucket: cleanBucket, key: cleanKey },
        );
      }
      return {
        kind: 'full',
        stream,
        contentType,
        contentLength: meta.contentLength,
        totalLength: meta.contentLength,
        etag: meta.etag,
      };
    }

    // Fallback for in-memory mock storage stubs in unit tests implementing only getObjectWithMeta
    const stored = await this.getPublicObject(cleanBucket, cleanKey);
    const totalLength = stored.buffer.length;
    if (rangeHeader && rangeHeader.trim().length > 0) {
      const parsedRange = parseHttpByteRange(rangeHeader, totalLength);
      if (parsedRange === 'unsatisfiable') {
        return {
          kind: 'unsatisfiable',
          contentType: stored.contentType,
          totalLength,
          etag: stored.etag,
        };
      }
      const slice = stored.buffer.subarray(parsedRange.start, parsedRange.end + 1);
      return {
        kind: 'partial',
        stream: Readable.from([slice]),
        contentType: stored.contentType,
        contentLength: slice.length,
        totalLength,
        contentRange: `bytes ${parsedRange.start}-${parsedRange.end}/${totalLength}`,
        etag: stored.etag,
      };
    }
    return {
      kind: 'full',
      stream: Readable.from([stored.buffer]),
      contentType: stored.contentType,
      contentLength: totalLength,
      totalLength,
      etag: stored.etag,
    };
  }

  async validateGarment(
    input: ValidateGarmentInput,
    actor: MediaActorContext,
  ): Promise<ValidateGarmentServiceResult> {
    return executeValidateGarmentPipeline({
      input,
      actor,
      config: this.config,
      storage: this.storage,
      isPrivateProtectedBucket: (bucket) => this.isPrivateProtectedBucket(bucket),
      fetchJoinedAssetRow: (assetId) => this.fetchJoinedAssetRow(assetId),
    });
  }

  private resolveModelAssetsBucket(): string {
    const bucket = (
      this.config.infra.bucketAssets ||
      this.config.infra.buckets.assets ||
      DEFAULT_ASSETS_BUCKET
    ).trim();
    if (!bucket || this.isPrivateProtectedBucket(bucket)) {
      throw new MediaApiException(
        HttpStatus.INTERNAL_SERVER_ERROR,
        ErrorCode.INTERNAL_ERROR,
        'Cấu hình bucket atelier-assets không hợp lệ hoặc vi phạm tách biệt bucket riêng tư.',
      );
    }
    return bucket;
  }

  private decodeModelStylingBase64(rawBase64: string, fieldName: string): Buffer {
    const trimmed = rawBase64.trim();
    const dataUriMatch = /^data:([^;]+);base64,([\s\S]+)$/i.exec(trimmed);
    const cleaned = (dataUriMatch ? dataUriMatch[2] : trimmed).replace(/\s+/g, '');

    if (
      cleaned.length === 0 ||
      cleaned.length % 4 === 1 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned)
    ) {
      throw new MediaApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        `Chuỗi base64 của "${fieldName}" không hợp lệ. / Invalid base64 payload for "${fieldName}".`,
      );
    }

    const buffer = Buffer.from(cleaned, 'base64');
    if (buffer.length === 0) {
      throw new MediaApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        `Dữ liệu ảnh "${fieldName}" rỗng (0 bytes).`,
      );
    }
    if (buffer.length > this.config.maxUploadBytes) {
      const limitMb = Math.round(this.config.maxUploadBytes / (1024 * 1024));
      throw new MediaApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        `Kích thước ảnh "${fieldName}" vượt quá giới hạn tối đa ${limitMb}MB.`,
        { sizeBytes: buffer.length, maxUploadBytes: this.config.maxUploadBytes },
      );
    }
    return buffer;
  }

  private parseInternalStorageReference(rawUrl: string): { bucket: string; key: string } | null {
    const clean = rawUrl.trim();
    const withoutQuery = clean.split(/[?#]/, 1)[0] ?? clean;

    const publicProxyMatch = /\/v1\/media\/public\/([^/]+)\/(.+)$/.exec(withoutQuery);
    if (publicProxyMatch) {
      try {
        const bucket = decodeURIComponent(publicProxyMatch[1]!);
        const key = publicProxyMatch[2]!
          .split('/')
          .map((seg) => decodeURIComponent(seg))
          .join('/');
        return { bucket, key };
      } catch {
        throw new MediaApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'URL lưu trữ chứa ký tự mã hóa không hợp lệ.',
        );
      }
    }

    const schemeMatch = /^(?:s3|minio):\/\/([^/]+)\/(.+)$/i.exec(withoutQuery);
    if (schemeMatch) {
      try {
        const bucket = decodeURIComponent(schemeMatch[1]!);
        const key = schemeMatch[2]!
          .split('/')
          .map((seg) => decodeURIComponent(seg))
          .join('/');
        return { bucket, key };
      } catch {
        throw new MediaApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          'Đường dẫn storage scheme không hợp lệ.',
        );
      }
    }

    const minioPrefixes = Array.from(
      new Set([
        this.config.infra.minioEndpointUrl.replace(/\/+$/, ''),
        this.config.infra.minioPublicUrl.replace(/\/+$/, ''),
      ]),
    );
    for (const prefix of minioPrefixes) {
      if (withoutQuery.startsWith(`${prefix}/`)) {
        const rest = withoutQuery.slice(prefix.length + 1);
        const slashIdx = rest.indexOf('/');
        if (slashIdx > 0 && slashIdx < rest.length - 1) {
          try {
            const bucket = decodeURIComponent(rest.slice(0, slashIdx));
            const key = rest
              .slice(slashIdx + 1)
              .split('/')
              .map((seg) => decodeURIComponent(seg))
              .join('/');
            return { bucket, key };
          } catch {
            throw new MediaApiException(
              HttpStatus.BAD_REQUEST,
              ErrorCode.VALIDATION_ERROR,
              'Đường dẫn MinIO chứa ký tự mã hóa không hợp lệ.',
            );
          }
        }
      }
    }

    return null;
  }

  private async resolveModelStylingImageBuffer(opts: {
    base64?: string | null;
    url?: string | null;
    fieldName: string;
    required: boolean;
  }): Promise<Buffer | null> {
    if (opts.base64 && opts.base64.trim().length > 0) {
      const buf = this.decodeModelStylingBase64(opts.base64, opts.fieldName);
      const magic = detectMagicBytes(buf);
      if (!magic.valid || magic.kind !== 'image') {
        throw new MediaApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          `Ảnh "${opts.fieldName}" sai Magic Bytes (chỉ chấp nhận PNG, JPEG hoặc WebP thực).`,
          { fieldName: opts.fieldName },
        );
      }
      return buf;
    }

    const cleanUrl = opts.url?.trim();
    if (!cleanUrl) {
      if (opts.required) {
        throw new MediaApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          `Thiếu dữ liệu ảnh bắt buộc "${opts.fieldName}" (cần base64 hoặc URL hợp lệ).`,
          { fieldName: opts.fieldName },
        );
      }
      return null;
    }

    const storageRef = this.parseInternalStorageReference(cleanUrl);
    if (storageRef) {
      const cleanBucket = storageRef.bucket.trim();
      const cleanKey = storageRef.key.replace(/^\/+/, '');

      if (this.isPrivateProtectedBucket(cleanBucket)) {
        throw new MediaApiException(
          HttpStatus.FORBIDDEN,
          ErrorCode.FORBIDDEN,
          'Nghiêm cấm truy cập bucket riêng tư (atelier-private-tryon / atelier-documents) từ pipeline model-styling (Zero-PII isolation).',
          { bucket: cleanBucket, fieldName: opts.fieldName },
        );
      }

      if (isUnsafeObjectKey(cleanKey)) {
        throw new MediaApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          `Đường dẫn đối tượng "${opts.fieldName}" không hợp lệ (chống path traversal).`,
          { fieldName: opts.fieldName },
        );
      }

      if (
        !this.isPublicBucketOrPreview(cleanBucket, cleanKey) ||
        cleanKey.toLowerCase().startsWith('raw/')
      ) {
        throw new MediaApiException(
          HttpStatus.FORBIDDEN,
          ErrorCode.FORBIDDEN,
          `Bucket/khóa "${cleanBucket}/${cleanKey}" không được phép đọc trong pipeline model-styling.`,
          { bucket: cleanBucket, fieldName: opts.fieldName },
        );
      }

      const buf = await this.storage.getObjectBuffer(cleanBucket, cleanKey);
      if (!buf || buf.length === 0) {
        if (opts.required) {
          throw new MediaApiException(
            HttpStatus.NOT_FOUND,
            ErrorCode.NOT_FOUND,
            `Không tìm thấy ảnh "${opts.fieldName}" tại ${cleanBucket}/${cleanKey}.`,
            { bucket: cleanBucket, objectKey: cleanKey, fieldName: opts.fieldName },
          );
        }
        return null;
      }
      if (buf.length > this.config.maxUploadBytes) {
        throw new MediaApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          `Kích thước ảnh "${opts.fieldName}" vượt quá giới hạn tối đa.`,
          { fieldName: opts.fieldName, sizeBytes: buf.length },
        );
      }
      const magic = detectMagicBytes(buf);
      if (!magic.valid || magic.kind !== 'image') {
        throw new MediaApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          `Đối tượng lưu trữ "${opts.fieldName}" sai Magic Bytes ảnh.`,
          { fieldName: opts.fieldName },
        );
      }
      return buf;
    }

    if (/^https?:\/\//i.test(cleanUrl)) {
      const safeTarget = await this.validatePublicRemoteImageUrlForSsrf(cleanUrl);
      if (!safeTarget) {
        if (!opts.required) {
          this.logger.warn(
            { fieldName: opts.fieldName, url: cleanUrl.slice(0, 120) },
            'Skipped optional model-styling imageUrl blocked by SSRF guard',
          );
          return null;
        }
        throw new MediaApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          `URL ảnh "${opts.fieldName}" bị chặn bởi cơ chế bảo vệ SSRF.`,
          { fieldName: opts.fieldName },
        );
      }

      try {
        const fetched = await this.fetchPinnedPublicImageBuffer(safeTarget, {
          timeoutMs: 5000,
          maxBytes: this.config.maxUploadBytes,
        });
        if (fetched.tooLarge) {
          throw new MediaApiException(
            HttpStatus.BAD_REQUEST,
            ErrorCode.VALIDATION_ERROR,
            `Ảnh "${opts.fieldName}" vượt quá giới hạn kích thước tối đa.`,
            { fieldName: opts.fieldName },
          );
        }
        if (!fetched.ok || !fetched.buffer) {
          if (!opts.required) {
            return null;
          }
          throw new MediaApiException(
            HttpStatus.BAD_REQUEST,
            ErrorCode.VALIDATION_ERROR,
            `Không thể tải ảnh "${opts.fieldName}" từ URL nguồn (HTTP ${fetched.status}).`,
            { fieldName: opts.fieldName, status: fetched.status },
          );
        }

        const buf = fetched.buffer;
        const magic = detectMagicBytes(buf);
        if (!magic.valid || magic.kind !== 'image') {
          throw new MediaApiException(
            HttpStatus.BAD_REQUEST,
            ErrorCode.VALIDATION_ERROR,
            `Ảnh tải từ URL "${opts.fieldName}" sai Magic Bytes (yêu cầu PNG, JPEG hoặc WebP).`,
            { fieldName: opts.fieldName },
          );
        }
        return buf;
      } catch (err: unknown) {
        if (err instanceof MediaApiException) {
          throw err;
        }
        if (!opts.required) {
          return null;
        }
        throw new MediaApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          `Lỗi khi nạp ảnh "${opts.fieldName}" từ URL: ${err instanceof Error ? err.message : String(err)}`,
          { fieldName: opts.fieldName },
        );
      }
    }

    if (opts.required) {
      throw new MediaApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        `URL ảnh "${opts.fieldName}" không hợp lệ.`,
        { fieldName: opts.fieldName },
      );
    }
    return null;
  }

  /**
   * Chặng 2.2b — Endpoint 1: POST /internal/media/model-combos
   * Stores normalized WebP/PNG model outfit combo renders into Zero-PII bucket `atelier-assets`
   * under deterministic key `model-combos/${studioModelCode}/${comboHash}.${ext}`.
   */
  async uploadModelComboAsset(
    rawBody: unknown,
    actor: MediaActorContext,
  ): Promise<UploadModelComboResult> {
    const parsed = UploadModelComboRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new MediaApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu tải lên model-combo không hợp lệ (kiểm tra studioModelCode, comboHash SHA-256 và imageBase64).',
        { issues: parsed.error.issues },
      );
    }

    const input = parsed.data;
    const rawBuffer = this.decodeModelStylingBase64(input.imageBase64, 'imageBase64');

    let normalized;
    try {
      normalized = await normalizeModelComboImage(rawBuffer, input.format);
    } catch (err: unknown) {
      if (err instanceof ModelStylingImageError) {
        throw new MediaApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          err.message,
          { reason: err.reason },
        );
      }
      throw err;
    }

    const bucket = this.resolveModelAssetsBucket();
    const objectKey = `model-combos/${input.studioModelCode}/${input.comboHash}.${normalized.ext}`;

    await this.storage.putObject(bucket, objectKey, normalized.buffer, normalized.contentType);
    const url = this.buildPublicObjectUrl(bucket, objectKey);

    this.logger.info(
      {
        correlationId: actor.correlationId,
        bucket,
        objectKey,
        width: normalized.width,
        height: normalized.height,
        byteSize: normalized.byteSize,
        contentType: normalized.contentType,
      },
      'Stored normalized model combo render in atelier-assets',
    );

    return {
      bucket,
      objectKey,
      url,
      width: normalized.width,
      height: normalized.height,
      byteSize: normalized.byteSize,
      contentType: normalized.contentType,
    };
  }

  /**
   * Chặng 2.2b — Endpoint 2: POST /internal/media/studio-alpha-assets
   * Validates transparent PNG/WebP (`hasAlpha === true`) and stores into `atelier-assets`
   * under deterministic key `studio-alpha/${assetKind}/${assetCode}.png`.
   */
  async uploadStudioAlphaAsset(
    rawBody: unknown,
    actor: MediaActorContext,
  ): Promise<UploadStudioAlphaAssetResult> {
    const parsed = UploadStudioAlphaAssetRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new MediaApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu tải lên studio-alpha-asset không hợp lệ (kiểm tra assetKind, assetCode và imageBase64).',
        { issues: parsed.error.issues },
      );
    }

    const input = parsed.data;
    const rawBuffer = this.decodeModelStylingBase64(input.imageBase64, 'imageBase64');

    let normalized;
    try {
      normalized = await normalizeStudioAlphaAsset(rawBuffer);
    } catch (err: unknown) {
      if (err instanceof ModelStylingImageError) {
        throw new MediaApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          err.message,
          { reason: err.reason },
        );
      }
      throw err;
    }

    const bucket = this.resolveModelAssetsBucket();
    const objectKey = `studio-alpha/${input.assetKind}/${input.assetCode}.png`;

    await this.storage.putObject(bucket, objectKey, normalized.buffer, normalized.contentType);
    const url = this.buildPublicObjectUrl(bucket, objectKey);

    this.logger.info(
      {
        correlationId: actor.correlationId,
        bucket,
        objectKey,
        assetKind: input.assetKind,
        hasAlpha: true,
        width: normalized.width,
        height: normalized.height,
        byteSize: normalized.byteSize,
      },
      'Stored transparent studio alpha asset in atelier-assets',
    );

    return {
      bucket,
      objectKey,
      url,
      hasAlpha: true,
      width: normalized.width,
      height: normalized.height,
      byteSize: normalized.byteSize,
      contentType: normalized.contentType,
    };
  }

  /**
   * Chặng 2.2b — Endpoint 3: POST /internal/media/composite-model-accessory
   * 100% CPU `sharp` Tier 3 accessory + soft shadow + foreground hand-occlusion compositor (0 GPU VRAM).
   */
  async compositeModelAccessory(
    rawBody: unknown,
    actor: MediaActorContext,
  ): Promise<CompositeModelAccessoryResult> {
    const parsed = CompositeModelAccessoryRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new MediaApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu ghép phụ kiện (composite-model-accessory) không hợp lệ.',
        { issues: parsed.error.issues },
      );
    }

    const input = parsed.data;

    const [baseImageBuffer, accessoryCutoutBuffer] = await Promise.all([
      this.resolveModelStylingImageBuffer({
        base64: input.baseComboImageBase64,
        url: input.baseComboImageUrl,
        fieldName: 'baseComboImage',
        required: true,
      }),
      this.resolveModelStylingImageBuffer({
        base64: input.accessoryCutoutBase64,
        url: input.accessoryCutoutUrl ?? input.overlay.accessoryCutoutUrl,
        fieldName: 'accessoryCutout',
        required: true,
      }),
    ]);

    if (!baseImageBuffer || !accessoryCutoutBuffer) {
      throw new MediaApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Thiếu ảnh nền người mẫu hoặc ảnh phụ kiện tách nền.',
      );
    }

    let foregroundHandMaskBuffer: Buffer | null = null;
    if (input.overlay.handOcclusionEnabled) {
      foregroundHandMaskBuffer = await this.resolveModelStylingImageBuffer({
        base64: input.foregroundHandMaskBase64,
        url: input.foregroundHandMaskUrl ?? input.overlay.foregroundHandMaskUrl,
        fieldName: 'foregroundHandMask',
        required: false,
      });
    }

    let composited;
    try {
      composited = await compositeModelAccessoryOnCpu({
        baseImageBuffer,
        accessoryCutoutBuffer,
        foregroundHandMaskBuffer,
        overlay: input.overlay,
        format: input.format,
      });
    } catch (err: unknown) {
      if (err instanceof ModelStylingImageError) {
        throw new MediaApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          err.message,
          { reason: err.reason },
        );
      }
      throw err;
    }

    const result: CompositeModelAccessoryResult = {
      contentType: composited.contentType,
      width: composited.width,
      height: composited.height,
      byteSize: composited.byteSize,
      handOcclusionApplied: composited.handOcclusionApplied,
      imageBase64: composited.buffer.toString('base64'),
    };

    if (input.saveToBucket) {
      const bucket = this.resolveModelAssetsBucket();
      const safeOutputCode = input.outputCode || randomUUID();
      const objectKey = `model-composites/${safeOutputCode}.${composited.ext}`;
      await this.storage.putObject(bucket, objectKey, composited.buffer, composited.contentType);
      result.bucket = bucket;
      result.objectKey = objectKey;
      result.url = this.buildPublicObjectUrl(bucket, objectKey);
    }

    this.logger.info(
      {
        correlationId: actor.correlationId,
        width: composited.width,
        height: composited.height,
        handOcclusionApplied: composited.handOcclusionApplied,
        savedToBucket: Boolean(result.bucket),
        objectKey: result.objectKey ?? null,
      },
      'Composited Tier 3 model accessory on CPU via sharp',
    );

    return result;
  }

  /**
   * Chặng 3.4a — POST /internal/media/studio-uploads
   * Drag-and-drop Studio asset upload into Zero-PII bucket `atelier-assets` under
   * `studio-assets/${assetPurpose}/${safeSlug}-${shortUuid}.${ext}` and best-effort registration
   * in `media_assets` so MediaStudioTab & 409 Reference Lock work end-to-end.
   */
  async uploadStudioAsset(
    rawBody: unknown,
    actor: MediaActorContext,
  ): Promise<UploadStudioAssetResult> {
    const parsed = UploadStudioAssetRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      throw new MediaApiException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Dữ liệu tải lên studio-uploads không hợp lệ (kiểm tra assetPurpose và imageBase64).',
        { issues: parsed.error.issues },
      );
    }

    const input = parsed.data;
    const rawBuffer = this.decodeModelStylingBase64(input.imageBase64, 'imageBase64');
    const requiresAlpha =
      input.assetPurpose === 'accessory_cutout' ||
      input.assetPurpose === 'foreground_hand_mask';

    let normalized;
    try {
      normalized = await normalizeStudioUploadImage(rawBuffer, requiresAlpha);
    } catch (err: unknown) {
      if (err instanceof ModelStylingImageError) {
        throw new MediaApiException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          err.message,
          { reason: err.reason, assetPurpose: input.assetPurpose },
        );
      }
      throw err;
    }

    const bucket = this.resolveModelAssetsBucket();
    const assetId = randomUUID();
    const shortUuid = assetId.replace(/-/g, '').slice(0, 8);
    const safeSlug = buildSafeStudioSlug(
      input.fileName,
      input.assetPurpose.replace(/_/g, '-'),
    );
    const objectKey = `studio-assets/${input.assetPurpose}/${safeSlug}-${shortUuid}.${normalized.ext}`;

    await this.storage.putObject(bucket, objectKey, normalized.buffer, normalized.contentType);
    const url = this.buildPublicObjectUrl(bucket, objectKey);

    const variants: Record<string, MediaVariantEntry> = {
      [input.assetPurpose]: {
        key: objectKey,
        url,
        width: normalized.width,
        height: normalized.height,
        mimeType: normalized.contentType,
        sizeBytes: normalized.byteSize,
      },
      preview_url: url,
    };

    const uploadedByUuid = isValidUuid(input.uploadedBy)
      ? input.uploadedBy.trim()
      : actor.userId;

    // Best-effort DB registration in media_assets so MediaStudioTab lists it and deleteAsset enforces 409 lock
    try {
      await this.db.query(
        `
        INSERT INTO media_assets (
          id, asset_type, bucket_name, original_key, variants_jsonb,
          mime_type, size_bytes, width, height, has_alpha, uploaded_by, supplier_id, status
        )
        VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10, $11, $12, 'READY')
        `,
        [
          assetId,
          mapStudioPurposeToAssetType(input.assetPurpose),
          bucket,
          objectKey,
          JSON.stringify(variants),
          normalized.contentType,
          normalized.byteSize,
          normalized.width,
          normalized.height,
          normalized.hasAlpha,
          uploadedByUuid,
          actor.supplierId,
        ],
      );
    } catch (err: unknown) {
      this.logger.warn(
        {
          correlationId: actor.correlationId,
          assetId,
          bucket,
          objectKey,
          err: err instanceof Error ? err.message : String(err),
        },
        'Best-effort media_assets insert skipped/failed for studio-uploads (object persisted in atelier-assets)',
      );
    }

    this.logger.info(
      {
        correlationId: actor.correlationId,
        assetId,
        assetPurpose: input.assetPurpose,
        bucket,
        objectKey,
        width: normalized.width,
        height: normalized.height,
        byteSize: normalized.byteSize,
        contentType: normalized.contentType,
        hasAlpha: normalized.hasAlpha,
      },
      'Stored studio upload asset in atelier-assets',
    );

    return {
      assetId,
      bucket,
      objectKey,
      url,
      width: normalized.width,
      height: normalized.height,
      byteSize: normalized.byteSize,
      contentType: normalized.contentType,
      hasAlpha: normalized.hasAlpha,
    };
  }

  /**
   * POST /internal/media/chat-dual-store
   * Dual-tier chat proof storage on 100% CPU (delegates to media-sanitize-variants.helper).
   */
  async storeDualTierChatProof(
    input: StoreDualTierChatProofInput,
    actor: MediaActorContext,
  ): Promise<DualTierChatProofStoreResponse> {
    return executeStoreDualTierChatProof({
      input,
      actor,
      config: this.config,
      storage: this.storage,
      chatSanitizer: this.chatSanitizer,
      privateDocumentsBucket: this.getPrivateDocumentsBucket(),
      logger: this.logger,
    });
  }

  async getPrivateChatDocument(
    rawBucket: string | undefined,
    rawObjectKey: string | undefined,
  ): Promise<StoredObjectResult & { bucket: string; objectKey: string }> {
    return getPrivateChatDocumentFromStorage({
      rawBucket,
      rawObjectKey,
      privateDocsBucket: this.getPrivateDocumentsBucket(),
      privateTryOnBucket:
        this.config.infra.buckets.privateTryOn || 'atelier-private-tryon',
      storage: this.storage,
    });
  }

  async deletePrivateChatDocument(
    rawBucket: string | undefined,
    rawObjectKey: string | undefined,
  ): Promise<DeletePrivateChatDocumentResult> {
    return deletePrivateChatDocumentFromStorage({
      rawBucket,
      rawObjectKey,
      privateDocsBucket: this.getPrivateDocumentsBucket(),
      privateTryOnBucket:
        this.config.infra.buckets.privateTryOn || 'atelier-private-tryon',
      storage: this.storage,
    });
  }
}
