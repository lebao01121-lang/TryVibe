import { z } from 'zod';

// ============================================================================
// Tri-Engine Zero-Trust Generative VTON Tier & Garment Category Contracts
// ============================================================================

export const TryOnProviderTier = {
  TIER3_REALTIME_VIDEO_WEBRTC: 'TIER3_REALTIME_VIDEO_WEBRTC',
  TIER2_CLOUD_HD_IMAGE: 'TIER2_CLOUD_HD_IMAGE',
  TIER1_ZEROGPU_FREE: 'TIER1_ZEROGPU_FREE',
  UNCONFIGURED: 'UNCONFIGURED',
} as const;
export type TryOnProviderTier =
  (typeof TryOnProviderTier)[keyof typeof TryOnProviderTier];
export const TryOnProviderTierSchema = z.enum([
  TryOnProviderTier.TIER3_REALTIME_VIDEO_WEBRTC,
  TryOnProviderTier.TIER2_CLOUD_HD_IMAGE,
  TryOnProviderTier.TIER1_ZEROGPU_FREE,
  TryOnProviderTier.UNCONFIGURED,
]);

export const TryOnGarmentCategory = {
  UPPER: 'UPPER',
  LOWER: 'LOWER',
  OVERALL: 'OVERALL',
  NONE: 'NONE',
} as const;
export type TryOnGarmentCategory =
  (typeof TryOnGarmentCategory)[keyof typeof TryOnGarmentCategory];
export const TryOnGarmentCategorySchema = z.enum([
  TryOnGarmentCategory.UPPER,
  TryOnGarmentCategory.LOWER,
  TryOnGarmentCategory.OVERALL,
  TryOnGarmentCategory.NONE,
]);

export const GarmentLayerCategory = {
  UPPER: 'UPPER',
  LOWER: 'LOWER',
  OVERALL: 'OVERALL',
  OUTERWEAR: 'OUTERWEAR',
  AO_DAI: 'AO_DAI',
} as const;
export type GarmentLayerCategory =
  (typeof GarmentLayerCategory)[keyof typeof GarmentLayerCategory];
export const GarmentLayerCategorySchema = z.enum([
  GarmentLayerCategory.UPPER,
  GarmentLayerCategory.LOWER,
  GarmentLayerCategory.OVERALL,
  GarmentLayerCategory.OUTERWEAR,
  GarmentLayerCategory.AO_DAI,
]);

/**
 * Active wearable garment categories eligible for Generative VTON synthesis.
 * Non-garment / hygiene SKUs (Perfume, Wallets, Socks, Boxers, Shoes, Bags) MUST use `TryOnGarmentCategory.NONE`.
 */
export const TryOnVtonGarmentCategorySchema = z.enum([
  TryOnGarmentCategory.UPPER,
  TryOnGarmentCategory.LOWER,
  TryOnGarmentCategory.OVERALL,
]);
export type TryOnVtonGarmentCategory = z.infer<typeof TryOnVtonGarmentCategorySchema>;

const NON_VTON_CATEGORY_RE =
  /\b(?:nuoc[-_\s]?hoa|perfume|edp|giay[-_\s]+(?:nam|tay|sneaker|loafer|oxford|derby|slip|the[-_\s]?thao|da)|sneakers?|loafers?|footwear|dep[-_\s]+(?:nam|quai|de[-_\s]?trau|eva|slide|le|kep|sieu[-_\s]?nhe)|sandals?|slippers?|balo|backpacks?|tui[-_\s]+(?:deo|tote|xach|messenger|crossbody|du[-_\s]?lich|nam|da)|vi[-_\s]+(?:da|nam|cardholder)|rfid|wallets?|that[-_\s]?lung|day[-_\s]?nit|belts?|non[-_\s]+(?:nam|bucket|dad|luoi|ket|snapback|beanie|the[-_\s]?thao)|mu[-_\s]+(?:nam|luoi|bucket|len|ket)|baseball[-_\s]?cap|snapback|bucket[-_\s]?hat|dad[-_\s]?hat|tat[-_\s]+(?:nam|vo|co|the[-_\s]?thao)|combo[-_\s]+(?:\d+[-_\s]+)?(?:tat|vo)|vo[-_\s]+(?:nam|co|cong[-_\s]?thai|the[-_\s]?thao|basic)|socks?|boxers?|quan[-_\s]?lot|do[-_\s]?lot|underwear|phu[-_\s]?kien|accessor(?:y|ies))\b/i;
const UPPER_VTON_CATEGORY_RE =
  /\b(?:ao[-_\s]?(?:so[-_\s]?mi|thun|polo|khoac|hoodie|sweater|tank|ba[-_\s]?lo|blazer|cardigan|len|gile|vest|nam)|shirt|polo|jacket|coat|trench|blazer|hoodie|sweater|cardigan|tank[-_\s]?top|overshirt)\b/i;
const LOWER_VTON_CATEGORY_RE =
  /\b(?:quan[-_\s]?(?:jeans?|dai|tay|au|short|sooc|kaki|cargo|jogger|nam|the[-_\s]?thao|ong|lung)|trousers?|pants|chinos?|jeans?|shorts?)\b/i;

function foldVietnameseTryOnText(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[đĐ]/g, 'd')
    .toLowerCase();
}

export function resolveYaMeTryOnCategory(categoryOrName: string): TryOnGarmentCategory {
  const folded = categoryOrName ? foldVietnameseTryOnText(categoryOrName).trim() : '';
  if (!folded || NON_VTON_CATEGORY_RE.test(folded)) return TryOnGarmentCategory.NONE;
  // Explicit upperwear beats fabric keywords (e.g. "Áo Sơ Mi Vải Kaki", "Áo Khoác Raw Jean").
  if (UPPER_VTON_CATEGORY_RE.test(folded)) return TryOnGarmentCategory.UPPER;
  return LOWER_VTON_CATEGORY_RE.test(folded) ? TryOnGarmentCategory.LOWER : TryOnGarmentCategory.UPPER;
}

/**
 * Returns `true` when the garment requires full-body camera framing
 * (`OVERALL` sets or `LOWER` men's trousers/jeans/shorts), and `false` for `UPPER`, `OUTERWEAR`, or `NONE`.
 */
export function requiresFullBodyFraming(
  category: TryOnGarmentCategory | GarmentLayerCategory | null | undefined,
): boolean {
  return (
    category === TryOnGarmentCategory.OVERALL ||
    category === TryOnGarmentCategory.LOWER ||
    category === GarmentLayerCategory.AO_DAI
  );
}

export const TRYON_STREAM_MAX_SECONDS = 40;
export const TRYON_DEFAULT_MAX_STREAM_SECONDS = TRYON_STREAM_MAX_SECONDS;
export const TRYON_DEFAULT_RETENTION_SECONDS = 900;
export const DECART_DEFAULT_VTON_MODEL = 'lucy-vton-latest';
export const DECART_FREE_SETUP_URL = 'https://platform.decart.ai';
export const FAL_DEFAULT_REALTIME_VTON_MODEL = 'decart/lucy2-vton/realtime';
export const FAL_BILLING_SETUP_URL = 'https://fal.ai/dashboard/billing';

export const LiveVideoProviderSchema = z.enum([
  'decart_lucy',
  'fal_lucy',
  'remote_gpu',
  'none',
]);
export type LiveVideoProvider = z.infer<typeof LiveVideoProviderSchema>;

export const TryOnDeviceBackendSchema = z.enum(['cuda', 'mps', 'cpu']);
export type TryOnDeviceBackend = z.infer<typeof TryOnDeviceBackendSchema>;

export const TryOnMotionReelPresetSchema = z.enum([
  'editorial_sway',
  'runway_zoom',
  'gentle_breeze',
  'depth_orbit',
]);
export type TryOnMotionReelPreset = z.infer<typeof TryOnMotionReelPresetSchema>;

export const TRYON_ZERO_TRUST_SHIELDS = [
  'VerifiedEndpointAllowlist',
  'OutboundUrlAndSsrfGuard',
  'MagicBytesAndPillowSanitizer',
  'PrivacyConsentAndRoomAuthGuard',
  'StrictAutoPurge15Min',
] as const;
export type TryOnZeroTrustShield = (typeof TRYON_ZERO_TRUST_SHIELDS)[number];

export const TryOnCapabilitiesSchema = z.object({
  activeTier: TryOnProviderTierSchema,
  realtimeVideoAvailable: z.boolean(),
  hdImageVtonAvailable: z.boolean(),
  activeProviders: z.array(z.string()),
  maxStreamSeconds: z
    .number()
    .int()
    .positive()
    .default(TRYON_DEFAULT_MAX_STREAM_SECONDS),
  retentionSeconds: z
    .number()
    .int()
    .positive()
    .default(TRYON_DEFAULT_RETENTION_SECONDS),
  requiresPrivacyConsent: z.literal(true),
  securityShieldsActive: z.array(z.string()),
  localWorkerOnline: z.boolean().optional(),
  weightsReady: z.boolean().optional(),
  loraLoaded: z.boolean().optional(),
  vramFreeMb: z
    .number()
    .nonnegative()
    .nullable()
    .optional()
    .transform((value) => (value == null ? undefined : value)),
  gpuName: z
    .string()
    .nullable()
    .optional()
    .transform((value) => (value == null ? undefined : value)),
  streamVtonAvailable: z.boolean().optional(),
  streamMaxSeconds: z
    .number()
    .int()
    .positive()
    .default(TRYON_STREAM_MAX_SECONDS),
  liveVideoProvider: LiveVideoProviderSchema.nullable()
    .optional()
    .transform((value) => (value == null ? undefined : value)),
  liveVideoModel: z
    .string()
    .nullable()
    .optional()
    .transform((value) => (value == null ? undefined : value)),
  liveVideoFreeSetupUrl: z
    .string()
    .nullable()
    .optional()
    .transform((value) => (value == null ? undefined : value)),
  smoothLiveMirror60Fps: z
    .boolean()
    .nullable()
    .optional()
    .transform((value) => (value == null ? undefined : value)),
  depth3dVideoReady: z
    .boolean()
    .nullable()
    .optional()
    .transform((value) => (value == null ? undefined : value)),
  deviceBackend: TryOnDeviceBackendSchema.nullable()
    .optional()
    .transform((value) => (value == null ? undefined : value)),
});
export type TryOnCapabilitiesDTO = Omit<
  z.infer<typeof TryOnCapabilitiesSchema>,
  | 'streamMaxSeconds'
  | 'liveVideoProvider'
  | 'liveVideoModel'
  | 'liveVideoFreeSetupUrl'
  | 'smoothLiveMirror60Fps'
  | 'depth3dVideoReady'
  | 'deviceBackend'
> & {
  streamMaxSeconds?: number;
  liveVideoProvider?: LiveVideoProvider;
  liveVideoModel?: string;
  liveVideoFreeSetupUrl?: string;
  smoothLiveMirror60Fps?: boolean;
  depth3dVideoReady?: boolean;
  deviceBackend?: 'cuda' | 'mps' | 'cpu';
};
export type TryOnCapabilitiesDto = TryOnCapabilitiesDTO;

const BLOCKED_EXTERNAL_AI_HOSTS = [
  'fal.media',
  'fal.run',
  'hf.space',
  'huggingface.co',
  'gradio.live',
  'fashn.ai',
  'decart.ai',
  'replicate.delivery',
] as const;

/**
 * Validates that a synthesized Try-On result URL is NOT a raw third-party external AI provider URL.
 * All external AI outputs MUST be downloaded by `services/ai-tryon`, validated via magic bytes,
 * Pillow-reencoded (stripping 100% EXIF metadata), stored encrypted in TryVibe's private MinIO bucket
 * (15-minute retention), and served to clients exclusively via the owner-checked `/bff/` image route.
 */
export function isSanitizedTryOnResultUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    const hostname = parsed.hostname.toLowerCase();
    return !BLOCKED_EXTERNAL_AI_HOSTS.some(
      (blocked) => hostname === blocked || hostname.endsWith(`.${blocked}`),
    );
  } catch {
    return false;
  }
}

export const SanitizedMinioPresignedUrlSchema = z
  .string()
  .refine((url) => url.startsWith('/bff/') || isSanitizedTryOnResultUrl(url), {
    message:
      'Raw third-party external AI provider URLs must never be returned directly to clients; expected a TryVibe `/bff/` image route or public storage URL.',
  });

// ============================================================================
// Core Try-On Enums & Pose Metadata
// ============================================================================

export const TryOnSource = {
  CAMERA_MEDIAPIPE: 'CAMERA_MEDIAPIPE',
  STATIC_UPLOAD: 'STATIC_UPLOAD',
} as const;
export type TryOnSource = (typeof TryOnSource)[keyof typeof TryOnSource];
export const TryOnSourceSchema = z.enum([
  TryOnSource.CAMERA_MEDIAPIPE,
  TryOnSource.STATIC_UPLOAD,
]);

export const TryOnMode = {
  SINGLE: 'SINGLE',
  MIX_MATCH_OUTFIT: 'MIX_MATCH_OUTFIT',
} as const;
export type TryOnMode = (typeof TryOnMode)[keyof typeof TryOnMode];
export const TryOnModeSchema = z.enum([TryOnMode.SINGLE, TryOnMode.MIX_MATCH_OUTFIT]);

export const TryOnProviderType = {
  MOCK: 'MOCK',
  FAL_CATVTON: 'FAL_CATVTON',
  FASHN_VTON: 'FASHN_VTON',
  HF_GRADIO_VTON: 'HF_GRADIO_VTON',
  DECART_WEBRTC: 'DECART_WEBRTC',
  REMOTE_STREAM_VTON: 'REMOTE_STREAM_VTON',
  SMART_POSE_WARP: 'SMART_POSE_WARP',
  CACHE_HIT: 'CACHE_HIT',
  UNCONFIGURED: 'UNCONFIGURED',
} as const;
export type TryOnProviderType = (typeof TryOnProviderType)[keyof typeof TryOnProviderType];
export const TryOnProviderTypeSchema = z.enum([
  TryOnProviderType.MOCK,
  TryOnProviderType.FAL_CATVTON,
  TryOnProviderType.FASHN_VTON,
  TryOnProviderType.HF_GRADIO_VTON,
  TryOnProviderType.DECART_WEBRTC,
  TryOnProviderType.REMOTE_STREAM_VTON,
  TryOnProviderType.SMART_POSE_WARP,
  TryOnProviderType.CACHE_HIT,
  TryOnProviderType.UNCONFIGURED,
]);

export const TryOnPosePointSchema = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  visibility: z.number().min(0).max(1).optional(),
});
export type TryOnPosePoint = z.infer<typeof TryOnPosePointSchema>;

export const TryOnFaceBoxSchema = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  w: z.number().min(0).max(1),
  h: z.number().min(0).max(1),
});
export type TryOnFaceBox = z.infer<typeof TryOnFaceBoxSchema>;

export const TryOnPoseLandmarksSchema = z.object({
  nose: TryOnPosePointSchema.optional(),
  leftShoulder: TryOnPosePointSchema.optional(),
  rightShoulder: TryOnPosePointSchema.optional(),
  leftHip: TryOnPosePointSchema.optional(),
  rightHip: TryOnPosePointSchema.optional(),
  chinY: z.number().min(0).max(1).optional(),
  faceBox: TryOnFaceBoxSchema.optional(),
});
export type TryOnPoseLandmarks = z.infer<typeof TryOnPoseLandmarksSchema>;

export const TryOnSessionStatus = {
  QUEUED: 'QUEUED',
  PROCESSING_STEP_1: 'PROCESSING_STEP_1',
  PROCESSING_STEP_2: 'PROCESSING_STEP_2',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
} as const;
export type TryOnSessionStatus = (typeof TryOnSessionStatus)[keyof typeof TryOnSessionStatus];
export const TryOnSessionStatusSchema = z.enum([
  TryOnSessionStatus.QUEUED,
  TryOnSessionStatus.PROCESSING_STEP_1,
  TryOnSessionStatus.PROCESSING_STEP_2,
  TryOnSessionStatus.COMPLETED,
  TryOnSessionStatus.FAILED,
]);

export const TryOnSignalType = {
  OPEN_MODAL: 'OPEN_MODAL',
  TRYON_COMPLETED: 'TRYON_COMPLETED',
  SIZE_ADVISED: 'SIZE_ADVISED',
  ADD_TO_CART_AFTER_TRYON: 'ADD_TO_CART_AFTER_TRYON',
  LIVE_VIDEO_HOTSWAP: 'LIVE_VIDEO_HOTSWAP',
  LIVE_VIDEO_SNAPSHOT: 'LIVE_VIDEO_SNAPSHOT',
} as const;
export type TryOnSignalType = (typeof TryOnSignalType)[keyof typeof TryOnSignalType];
export const TryOnSignalTypeSchema = z.enum([
  TryOnSignalType.OPEN_MODAL,
  TryOnSignalType.TRYON_COMPLETED,
  TryOnSignalType.SIZE_ADVISED,
  TryOnSignalType.ADD_TO_CART_AFTER_TRYON,
  TryOnSignalType.LIVE_VIDEO_HOTSWAP,
  TryOnSignalType.LIVE_VIDEO_SNAPSHOT,
]);

// ============================================================================
// Tri-Engine VTON Synthesis / Job Request & Response DTOs
// ============================================================================

export const TriEngineVtonGarmentItemSchema = z.object({
  productId: z.string().min(1),
  variantId: z.string().min(1).optional(),
  slot: z.string().min(1).optional(),
  garmentCategory: TryOnVtonGarmentCategorySchema.optional(),
  cleanGarmentUrl768x1024: z.string().url().optional(),
  garmentImageUrl: z.string().url().optional(),
  colorHex: z.string().optional(),
});
export type TriEngineVtonGarmentItem = z.infer<typeof TriEngineVtonGarmentItemSchema>;

export const TryOnVisionSynthesisHintsSchema = z.object({
  bareSkinTorsoDetected: z.boolean().optional(),
  severeBacklitDetected: z.boolean().optional(),
  sleeveStyleHint: z
    .enum(['sleeveless', 'short_sleeve', 'long_sleeve'])
    .optional(),
});
export type TryOnVisionSynthesisHints = z.infer<
  typeof TryOnVisionSynthesisHintsSchema
>;

export const TriEngineVtonRequestSchema = z.object({
  privacyConsent: z.literal(true),
  personFrameHash: z.string().min(1).optional(),
  personObjectKey: z.string().min(1).optional(),
  personImageDataUrl: z.string().min(1).optional(),
  lightingPreset: z.enum(['morning', 'atelier', 'evening']).optional(),
  mode: TryOnModeSchema.optional(),
  preferredTier: TryOnProviderTierSchema.optional(),
  garmentCategory: TryOnGarmentCategorySchema.optional(),
  requiresFullBodyFraming: z.boolean().optional(),
  garments: z.array(TriEngineVtonGarmentItemSchema).min(1),
  poseLandmarks: z
    .union([TryOnPoseLandmarksSchema, z.array(z.unknown())])
    .nullable()
    .optional(),
  visionHints: TryOnVisionSynthesisHintsSchema.optional(),
});
export type TriEngineVtonRequest = z.infer<typeof TriEngineVtonRequestSchema>;

export const TriEngineVtonResponseSchema = z.object({
  jobId: z.string().min(1).optional(),
  sessionId: z.string().min(1).optional(),
  status: z.string().min(1),
  activeTier: TryOnProviderTierSchema,
  providerUsed: z.string().min(1),
  providerDisplayBadge: z.string().nullable().optional(),
  garmentCategory: TryOnGarmentCategorySchema.optional(),
  requiresFullBodyFraming: z.boolean().optional(),
  cacheHit: z.boolean().default(false),
  cacheKey: z.string().optional(),
  /**
   * Sanitized TryVibe MinIO presigned URL (15-minute TTL, EXIF-stripped WebP).
   * Raw 3rd-party external AI provider URLs MUST NEVER be returned directly to clients.
   */
  sanitizedMinioPresignedUrl: SanitizedMinioPresignedUrlSchema.nullable(),
  /**
   * Backward-compatible alias for `sanitizedMinioPresignedUrl` (never a raw 3rd-party AI URL).
   */
  resultUrl: SanitizedMinioPresignedUrlSchema.nullable().optional(),
  retentionSeconds: z
    .number()
    .int()
    .positive()
    .default(TRYON_DEFAULT_RETENTION_SECONDS),
  expiresAt: z.string().nullable().optional(),
  purgeAt: z.string().nullable().optional(),
  remainingQuota: z.number().int().nonnegative().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  errorCode: z.string().nullable().optional(),
  errorMessage: z.string().nullable().optional(),
});
export type TriEngineVtonResponse = z.infer<typeof TriEngineVtonResponseSchema>;

// ============================================================================
// Upload, Session, Realtime, Bookmark & Signal DTOs
// ============================================================================

export const CreateTryOnSessionRequestSchema = z.object({
  tempImageId: z.string().min(1),
  objectKey: z.string().min(1),
  sha256Hash: z.string().min(16).max(128),
  mode: TryOnModeSchema,
  garmentCategory: TryOnGarmentCategorySchema.optional(),
  requiresFullBodyFraming: z.boolean().optional(),
  upperProductId: z.string().min(1).optional(),
  upperVariantId: z.string().min(1).optional(),
  lowerProductId: z.string().min(1).optional(),
  lowerVariantId: z.string().min(1).optional(),
  onePieceProductId: z.string().min(1).optional(),
  onePieceVariantId: z.string().min(1).optional(),
  privacyConsent: z.literal(true),
  simulateFailure: z.boolean().optional(),
  poseLandmarks: TryOnPoseLandmarksSchema.nullable().optional(),
});
export type CreateTryOnSessionRequest = z.infer<typeof CreateTryOnSessionRequestSchema>;

export const CreateTryOnSessionResponseSchema = z.object({
  sessionId: z.string().min(1),
  status: TryOnSessionStatusSchema,
  activeTier: TryOnProviderTierSchema.optional(),
  providerUsed: TryOnProviderTypeSchema,
  providerDisplayBadge: z.string().nullable().optional(),
  garmentCategory: TryOnGarmentCategorySchema.optional(),
  requiresFullBodyFraming: z.boolean().optional(),
  totalSteps: z.number().int().positive(),
  cacheHit: z.boolean(),
  /**
   * Sanitized TryVibe MinIO presigned URL (raw 3rd-party external AI URLs are never returned).
   */
  sanitizedMinioPresignedUrl: SanitizedMinioPresignedUrlSchema.nullable().optional(),
  resultUrl: SanitizedMinioPresignedUrlSchema.nullable().optional(),
  errorCode: z.string().nullable().optional(),
  expiresAt: z.string().nullable().optional(),
  remainingQuota: z.number().int().nonnegative(),
  durationMs: z.number().int().nonnegative().optional(),
});
export type CreateTryOnSessionResponse = z.infer<typeof CreateTryOnSessionResponseSchema>;

export const TryOnSessionStatusDtoSchema = z.object({
  sessionId: z.string().min(1),
  status: TryOnSessionStatusSchema,
  mode: TryOnModeSchema,
  activeTier: TryOnProviderTierSchema.optional(),
  providerUsed: TryOnProviderTypeSchema,
  providerDisplayBadge: z.string().nullable().optional(),
  garmentCategory: TryOnGarmentCategorySchema.optional(),
  requiresFullBodyFraming: z.boolean().optional(),
  progressPct: z.number().int().min(0).max(100),
  stepOrder: z.number().int().nonnegative(),
  totalSteps: z.number().int().positive(),
  stepMessage: z.string(),
  /**
   * Sanitized TryVibe MinIO presigned URL (raw 3rd-party external AI URLs are never returned).
   */
  sanitizedMinioPresignedUrl: SanitizedMinioPresignedUrlSchema.nullable().optional(),
  resultUrl: SanitizedMinioPresignedUrlSchema.nullable(),
  errorCode: z.string().nullable().optional(),
  errorMessage: z.string().nullable(),
  expiresAt: z.string().nullable(),
  purgeAt: z.string().nullable(),
  totalDurationMs: z.number().int().nonnegative().nullable(),
  remainingQuota: z.number().int().nonnegative(),
  createdAt: z.string(),
  completedAt: z.string().nullable(),
});
export type TryOnSessionStatusDto = z.infer<typeof TryOnSessionStatusDtoSchema>;

export const TryOnRealtimeEventSchema = z.object({
  sessionId: z.string().min(1),
  event: z.enum(['tryon:progress', 'tryon:completed', 'tryon:failed']),
  status: TryOnSessionStatusSchema.optional(),
  activeTier: TryOnProviderTierSchema.optional(),
  providerUsed: TryOnProviderTypeSchema.optional(),
  providerDisplayBadge: z.string().nullable().optional(),
  progressPct: z.number().int().min(0).max(100).optional(),
  stepOrder: z.number().int().nonnegative().optional(),
  totalSteps: z.number().int().positive().optional(),
  stepMessage: z.string().optional(),
  sanitizedMinioPresignedUrl: SanitizedMinioPresignedUrlSchema.nullable().optional(),
  resultUrl: SanitizedMinioPresignedUrlSchema.nullable().optional(),
  errorCode: z.string().nullable().optional(),
  errorMessage: z.string().nullable().optional(),
  remainingQuota: z.number().int().nonnegative().optional(),
  expiresAt: z.string().nullable().optional(),
  durationMs: z.number().int().nonnegative().optional(),
});
export type TryOnRealtimeEvent = z.infer<typeof TryOnRealtimeEventSchema>;

export const TryOnBookmarkDtoSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  userId: z.string().nullable().optional(),
  guestSessionId: z.string().nullable().optional(),
  upperSkuId: z.string().nullable(),
  lowerSkuId: z.string().nullable(),
  onePieceSkuId: z.string().nullable(),
  label: z.string().nullable(),
  resultUrl: z.string().nullable(),
  expiresAt: z.string().nullable().optional(),
  createdAt: z.string(),
});
export type TryOnBookmarkDto = z.infer<typeof TryOnBookmarkDtoSchema>;

export const CreateTryOnBookmarkSchema = z.object({
  sessionId: z.string().min(1),
  upperSkuId: z.string().min(1).nullable().optional(),
  lowerSkuId: z.string().min(1).nullable().optional(),
  onePieceSkuId: z.string().min(1).nullable().optional(),
  label: z.string().trim().max(120).optional(),
});
export type CreateTryOnBookmarkRequest = z.infer<typeof CreateTryOnBookmarkSchema>;

export const TryOnSignalRequestSchema = z.object({
  productId: z.string().min(1),
  skuId: z.string().min(1).optional(),
  skuCode: z.string().min(1).optional(),
  sizeCode: z.string().min(1).optional(),
  sessionId: z.string().min(1).optional(),
  signalType: TryOnSignalTypeSchema,
});
export type TryOnSignalRequest = z.infer<typeof TryOnSignalRequestSchema>;

// ============================================================================
// Stage 2: Offline Multilayer Garment Parser (SegFormer ONNX + Catalog Match)
// ============================================================================

export const CatalogSuggestionItemSchema = z.object({
  spuId: z.string().min(1),
  title: z.string().min(1),
  slug: z.string().min(1),
  priceVnd: z.number().nonnegative(),
  imageUrl: z.string().min(1),
  category: z.string().min(1),
  dominantColorHex: z.string().min(1),
  similarityScore: z.number().min(0).max(1),
  inStock: z.boolean(),
});
export type CatalogSuggestionItem = z.infer<typeof CatalogSuggestionItemSchema>;

export const ParsedGarmentLayerSchema = z.object({
  layerId: z.string().min(1),
  category: GarmentLayerCategorySchema,
  label: z.string().min(1),
  dominantColorHex: z.string().min(1),
  coverageRatio: z.number().min(0).max(1),
  confidence: z.number().min(0).max(1),
  cropDataUrl: z.string().min(1).nullable().optional(),
  suggestedCatalogProducts: z.array(CatalogSuggestionItemSchema).default([]),
});
export type ParsedGarmentLayer = z.infer<typeof ParsedGarmentLayerSchema>;

export const ParseMultilayerRequestSchema = z
  .object({
    imageDataUrl: z.string().min(1).optional(),
    imageUrl: z.string().url().optional(),
    maxSuggestions: z.number().int().min(1).max(10).optional(),
  })
  .refine(
    (data) =>
      Boolean(data.imageDataUrl && data.imageDataUrl.trim().length > 0) ||
      Boolean(data.imageUrl && data.imageUrl.trim().length > 0),
    {
      message: 'Either imageDataUrl or imageUrl must be provided.',
    },
  );
export type ParseMultilayerRequest = z.infer<typeof ParseMultilayerRequestSchema>;

export const ParseMultilayerBackendSchema = z.enum([
  'segformer_onnx',
  'opencv_grabcut',
]);
export type ParseMultilayerBackend = z.infer<typeof ParseMultilayerBackendSchema>;

export const ParseMultilayerResponseSchema = z.object({
  ok: z.boolean(),
  backend: z.union([ParseMultilayerBackendSchema, z.string().min(1)]),
  latencyMs: z.number().nonnegative(),
  layers: z.array(ParsedGarmentLayerSchema),
  errorCode: z.string().nullable().optional(),
  message: z.string().nullable().optional(),
});
export type ParseMultilayerResponse = z.infer<typeof ParseMultilayerResponseSchema>;

// ============================================================================
// Stage 4: Live WebRTC Video Mirror Signaling & 0:40 Circuit Breaker DTOs
// ============================================================================

export const TryOnStreamIceCandidateSchema = z.object({
  candidate: z.string(),
  sdpMid: z.string().nullable().optional(),
  sdpMLineIndex: z.number().int().nullable().optional(),
  usernameFragment: z.string().nullable().optional(),
});
export type TryOnStreamIceCandidate = z.infer<typeof TryOnStreamIceCandidateSchema>;

export const TryOnStreamOfferSchema = z.object({
  sessionId: z.string().min(1),
  sdp: z.string().min(1),
  type: z.literal('offer').optional(),
  privacyConsent: z.literal(true).optional(),
  garmentProductId: z.string().min(1).optional(),
  garmentVariantId: z.string().min(1).optional(),
  garmentCategory: GarmentLayerCategorySchema.optional(),
  garmentImageUrl: z.string().min(1).optional(),
  iceCandidates: z.array(TryOnStreamIceCandidateSchema).optional(),
  maxDurationSeconds: z
    .number()
    .int()
    .positive()
    .max(TRYON_STREAM_MAX_SECONDS)
    .optional(),
});
export type TryOnStreamOffer = z.infer<typeof TryOnStreamOfferSchema>;

export const TryOnStreamAnswerSchema = z.object({
  ok: z.boolean(),
  sessionId: z.string().min(1).optional(),
  sdp: z.string().min(1).nullable().optional(),
  type: z.literal('answer').optional(),
  iceServers: z
    .array(
      z.object({
        urls: z.union([z.string(), z.array(z.string())]),
        username: z.string().optional(),
        credential: z.string().optional(),
      }),
    )
    .optional(),
  streamMaxSeconds: z
    .number()
    .int()
    .positive()
    .max(TRYON_STREAM_MAX_SECONDS)
    .default(TRYON_STREAM_MAX_SECONDS),
  expiresAt: z.string().nullable().optional(),
  code: z.string().nullable().optional(),
  message: z.string().nullable().optional(),
  fallbackMode: z.string().nullable().optional(),
});
export type TryOnStreamAnswer = z.infer<typeof TryOnStreamAnswerSchema>;

export const TryOnStreamHotSwapSchema = z.object({
  sessionId: z.string().min(1),
  productId: z.string().min(1),
  variantId: z.string().min(1).optional(),
  skuId: z.string().min(1).optional(),
  garmentCategory: GarmentLayerCategorySchema.optional(),
  garmentImageUrl: z.string().min(1).optional(),
  title: z.string().optional(),
  colorHex: z.string().optional(),
});
export type TryOnStreamHotSwap = z.infer<typeof TryOnStreamHotSwapSchema>;

export const TryOnStreamTokenRequestSchema = z.object({
  sessionId: z.string().min(1).max(128).optional(),
  privacyConsent: z.boolean(),
  clothType: z.string().min(1).max(64).optional(),
});
export type TryOnStreamTokenRequest = z.infer<
  typeof TryOnStreamTokenRequestSchema
>;

export const TryOnStreamTokenResponseSchema = z.object({
  ok: z.boolean(),
  provider: LiveVideoProviderSchema,
  model: z.string().default(DECART_DEFAULT_VTON_MODEL),
  apiKey: z.string().min(1).nullable().optional(),
  expiresAt: z.string().nullable().optional(),
  streamMaxSeconds: z
    .number()
    .int()
    .positive()
    .max(TRYON_STREAM_MAX_SECONDS)
    .default(TRYON_STREAM_MAX_SECONDS),
  freeSetupUrl: z.string().url().nullable().optional(),
  fallbackMode: z.string().nullable().optional(),
  code: z.string().nullable().optional(),
  message: z.string().nullable().optional(),
  dailyRemaining: z.number().int().nonnegative().nullable().optional(),
  dailyLimit: z.number().int().positive().nullable().optional(),
});
export type TryOnStreamTokenResponse = z.infer<
  typeof TryOnStreamTokenResponseSchema
>;

export const TryOnMotionClipEngineSchema = z.enum(['catv2ton', 'magic_tryon']);
export type TryOnMotionClipEngine = z.infer<typeof TryOnMotionClipEngineSchema>;

export const TryOnMotionClipRequestSchema = z
  .object({
    sessionId: z.string().min(1).max(128).optional(),
    privacyConsent: z.literal(true),
    framesB64: z.array(z.string().min(1)).min(1).max(120).optional(),
    videoB64: z.string().min(1).optional(),
    garmentImageB64: z.string().min(1).optional(),
    garmentImageUrl: z.string().min(1).optional(),
    clothType: z.string().min(1).max(64).optional(),
    garmentCategory: GarmentLayerCategorySchema.optional(),
    engine: TryOnMotionClipEngineSchema.optional(),
    durationSeconds: z.number().min(1).max(5).optional(),
    fps: z.number().int().min(4).max(30).optional(),
  })
  .refine(
    (data) =>
      Boolean(data.videoB64 && data.videoB64.trim().length > 0) ||
      Boolean(data.framesB64 && data.framesB64.length > 0),
    {
      message: 'Either videoB64 or framesB64 (up to 120 frames) must be provided.',
    },
  )
  .refine(
    (data) =>
      Boolean(data.garmentImageB64 && data.garmentImageB64.trim().length > 0) ||
      Boolean(data.garmentImageUrl && data.garmentImageUrl.trim().length > 0),
    {
      message: 'Either garmentImageB64 or garmentImageUrl must be provided.',
    },
  );
export type TryOnMotionClipRequest = z.infer<typeof TryOnMotionClipRequestSchema>;

export const TryOnMotionClipResponseSchema = z.object({
  ok: z.boolean(),
  sessionId: z.string().min(1).optional(),
  engine: z.string().min(1).optional(),
  mimeType: z.string().min(1).optional(),
  clipB64: z.string().min(1).nullable().optional(),
  clipUrl: z.string().min(1).nullable().optional(),
  durationSeconds: z.number().nonnegative().optional(),
  fps: z.number().nonnegative().optional(),
  frameCount: z.number().int().nonnegative().optional(),
  latencyMs: z.number().nonnegative().optional(),
  vramPeakMb: z.number().nonnegative().optional(),
  code: z.string().nullable().optional(),
  message: z.string().nullable().optional(),
  fallbackMode: z.string().nullable().optional(),
});
export type TryOnMotionClipResponse = z.infer<typeof TryOnMotionClipResponseSchema>;

// ============================================================================
// Stage 4: Admin AI Lookbook Studio (TryVibe CatVTON LoRA) & NHAP_AI Demand
// ============================================================================

export const LookbookGenerateRequestSchema = z.object({
  seasonSlug: z.string().min(1).optional(),
  seasonName: z.string().min(1).optional(),
  modelImageUrl: z.string().min(1).optional(),
  modelImageDataUrl: z.string().min(1).optional(),
  garmentProductId: z.string().min(1).optional(),
  garmentTitle: z.string().min(1).optional(),
  garmentImageUrl: z.string().min(1).optional(),
  garmentImageDataUrl: z.string().min(1).optional(),
  garmentCategory: GarmentLayerCategorySchema.optional(),
  lightingPreset: z.enum(['morning', 'atelier', 'evening']).optional(),
  numInferenceSteps: z.number().int().min(8).max(40).optional(),
  guidanceScale: z.number().min(1).max(7.5).optional(),
  useTryVibeLora: z.boolean().optional(),
  promptNotes: z.string().max(400).optional(),
});
export type LookbookGenerateRequest = z.infer<typeof LookbookGenerateRequestSchema>;

export const LookbookGenerateResponseSchema = z.object({
  ok: z.boolean(),
  jobId: z.string().min(1).optional(),
  seasonSlug: z.string().nullable().optional(),
  providerUsed: z.string().min(1).optional(),
  loraLoaded: z.boolean().optional(),
  loraPath: z.string().nullable().optional(),
  sanitizedMinioPresignedUrl: SanitizedMinioPresignedUrlSchema.nullable().optional(),
  imageUrl: z.string().min(1).nullable().optional(),
  resultDataUrl: z.string().min(1).nullable().optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  latencyMs: z.number().nonnegative().optional(),
  errorCode: z.string().nullable().optional(),
  message: z.string().nullable().optional(),
});
export type LookbookGenerateResponse = z.infer<typeof LookbookGenerateResponseSchema>;

export const TryOnDemandPrioritySchema = z.enum([
  'CRITICAL',
  'HIGH',
  'MEDIUM',
  'LOW',
]);
export type TryOnDemandPriority = z.infer<typeof TryOnDemandPrioritySchema>;

export const TryOnDemandSignalItemSchema = z.object({
  spuId: z.string().min(1),
  title: z.string().min(1),
  skuCode: z.string().min(1),
  colorName: z.string().min(1),
  size: z.string().min(1),
  tryonCount: z.number().int().nonnegative(),
  liveVideoHotSwaps: z.number().int().nonnegative().optional(),
  liveVideoSnapshots: z.number().int().nonnegative().optional(),
  stockQty: z.number().int().nonnegative(),
  demandRatio: z.number().nonnegative(),
  recommendedQty: z.number().int().nonnegative(),
  priority: z.union([TryOnDemandPrioritySchema, z.string().min(1)]),
  draftCode: z.string().min(1),
});
export type TryOnDemandSignalItem = z.infer<typeof TryOnDemandSignalItemSchema>;

export const TryOnLiveVideoTelemetrySchema = z.object({
  liveVideoHotSwaps: z.number().int().nonnegative(),
  liveVideoSnapshots: z.number().int().nonnegative(),
  snapshotRatePct: z.number().nonnegative(),
});
export type TryOnLiveVideoTelemetry = z.infer<typeof TryOnLiveVideoTelemetrySchema>;

export const TryOnDemandSignalsResponseSchema = z.object({
  ok: z.boolean(),
  generatedAt: z.string().min(1),
  draftPrefix: z.literal('NHAP_AI'),
  signals: z.array(TryOnDemandSignalItemSchema),
  liveVideoTelemetry: TryOnLiveVideoTelemetrySchema.optional(),
  source: z.string().optional(),
  message: z.string().nullable().optional(),
});
export type TryOnDemandSignalsResponse = z.infer<
  typeof TryOnDemandSignalsResponseSchema
>;

// ============================================================================
// Pillar 2: Try-On Multimodal Vision Inspect Contracts (Ollama Vision + Fallback)
// ============================================================================

export const TryOnVisionTaskSchema = z.enum([
  'PORTRAIT_PREFLIGHT',
  'GARMENT_ANALYZE',
  'RESULT_STYLIST',
]);
export type TryOnVisionTask = z.infer<typeof TryOnVisionTaskSchema>;

export const TryOnVisionQualityStatusSchema = z.enum([
  'OPTIMAL',
  'ADJUST_RECOMMENDED',
  'WARNING',
]);
export type TryOnVisionQualityStatus = z.infer<
  typeof TryOnVisionQualityStatusSchema
>;

export const TryOnVisionPortraitCheckSchema = z.object({
  qualityStatus: TryOnVisionQualityStatusSchema,
  qualityScore: z.number().min(0).max(100),
  isFullBodyVisible: z.boolean(),
  lightingOk: z.boolean(),
  occlusionDetected: z.boolean(),
  heavyOuterwearDetected: z.boolean(),
  bareSkinTorsoDetected: z.boolean().optional(),
  severeBacklitDetected: z.boolean().optional(),
  headlineVi: z.string().min(1),
  tipsVi: z.array(z.string().min(1)).max(4),
});
export type TryOnVisionPortraitCheck = z.infer<
  typeof TryOnVisionPortraitCheckSchema
>;

export const TryOnDetectedGarmentLayerSchema = z.object({
  slot: z.enum(['upper', 'lower', 'onePiece', 'outerwear']),
  labelVi: z.string().min(1),
  colorNameVi: z.string().min(1).optional(),
  sleeveStyle: z.enum(['sleeveless', 'short_sleeve', 'long_sleeve']).optional(),
});
export type TryOnDetectedGarmentLayer = z.infer<
  typeof TryOnDetectedGarmentLayerSchema
>;

export const TryOnVisionGarmentAnalysisSchema = z.object({
  recommendedSlot: z.enum(['upper', 'lower', 'onePiece', 'outerwear']),
  garmentCategory: TryOnGarmentCategorySchema,
  sleeveStyle: z.enum(['sleeveless', 'short_sleeve', 'long_sleeve']),
  necklineVi: z.string().min(1),
  silhouetteVi: z.string().min(1),
  fabricHintVi: z.string().min(1),
  colorNameVi: z.string().min(1),
  stylingNoteVi: z.string().min(1),
  isMultiLayerSet: z.boolean().optional(),
  hasPersonWearing: z.boolean().optional(),
  detectedLayers: z.array(TryOnDetectedGarmentLayerSchema).max(3).optional(),
});
export type TryOnVisionGarmentAnalysis = z.infer<
  typeof TryOnVisionGarmentAnalysisSchema
>;

export const TryOnVisionStylistCritiqueSchema = z.object({
  harmonyScore: z.number().min(0).max(100),
  headlineVi: z.string().min(1),
  fitCommentVi: z.string().min(1),
  colorMaterialNoteVi: z.string().min(1),
  pairingSuggestionsVi: z.array(z.string().min(1)).max(3),
});
export type TryOnVisionStylistCritique = z.infer<
  typeof TryOnVisionStylistCritiqueSchema
>;

export const TryOnVisionInspectRequestSchema = z.object({
  task: TryOnVisionTaskSchema,
  imageDataUrl: z.string().min(32).max(14_500_000),
  privacyConsent: z.boolean().optional(),
  garmentSummary: z.string().max(240).optional(),
  targetCategory: TryOnGarmentCategorySchema.optional(),
  requiresFullBody: z.boolean().optional(),
});
export type TryOnVisionInspectRequest = z.infer<
  typeof TryOnVisionInspectRequestSchema
>;

export const TryOnVisionInspectResponseSchema = z.object({
  ok: z.boolean(),
  task: TryOnVisionTaskSchema,
  aiProvider: z.enum(['ollama_vision', 'heuristic_fallback']),
  model: z.string().min(1),
  latencyMs: z.number().nonnegative(),
  vramReleased: z.boolean(),
  portraitCheck: TryOnVisionPortraitCheckSchema.optional(),
  garmentAnalysis: TryOnVisionGarmentAnalysisSchema.optional(),
  stylistCritique: TryOnVisionStylistCritiqueSchema.optional(),
});
export type TryOnVisionInspectResponse = z.infer<
  typeof TryOnVisionInspectResponseSchema
>;

// ============================================================================
// Multi-Layer Garment Set Scan Contracts (Pinterest / Editorial Outfit Drop)
// ============================================================================

export const TryOnMultiLayerScanSlotSchema = z.enum([
  'upper',
  'lower',
  'onePiece',
  'outerwear',
]);
export type TryOnMultiLayerScanSlot = z.infer<
  typeof TryOnMultiLayerScanSlotSchema
>;

export const TryOnMultiLayerScanItemSchema = z.object({
  slot: TryOnMultiLayerScanSlotSchema,
  cleanGarmentDataUrl: z.string().min(32),
  coverageRatio: z.number().min(0).max(1),
  sleeveStyle: z.enum(['sleeveless', 'short_sleeve', 'long_sleeve']).optional(),
  labelVi: z.string().min(1).optional(),
  colorNameVi: z.string().min(1).optional(),
});
export type TryOnMultiLayerScanItem = z.infer<
  typeof TryOnMultiLayerScanItemSchema
>;

export const TryOnMultiLayerScanRequestSchema = z.object({
  imageDataUrl: z.string().min(32).max(14_500_000),
  targetSlots: z.array(TryOnMultiLayerScanSlotSchema).min(1).max(3).optional(),
  garmentSummary: z.string().max(240).optional(),
});
export type TryOnMultiLayerScanRequest = z.infer<
  typeof TryOnMultiLayerScanRequestSchema
>;

export const TryOnMultiLayerScanResponseSchema = z.object({
  ok: z.boolean(),
  isMultiLayerSet: z.boolean(),
  layers: z.array(TryOnMultiLayerScanItemSchema),
  aiProvider: z.enum(['ollama_vision', 'heuristic_fallback']).optional(),
  latencyMs: z.number().nonnegative().optional(),
  message: z.string().nullable().optional(),
});
export type TryOnMultiLayerScanResponse = z.infer<
  typeof TryOnMultiLayerScanResponseSchema
>;

// ============================================================================
// Admin 1-Click Kaggle Tunnel Hot-Connect Contracts (:3001 <-> :4000 <-> :4009)
// ============================================================================

export const AdminLiveVideoTunnelProviderSchema = z.enum([
  'remote_gpu',
  'disabled',
  'auto',
  'decart_lucy',
  'fal_lucy',
]);
export type AdminLiveVideoTunnelProvider = z.infer<
  typeof AdminLiveVideoTunnelProviderSchema
>;

export const AdminLiveVideoTunnelUpdateRequestSchema = z.object({
  rawEnvBlock: z.string().max(4096).optional(),
  remoteStreamVtonUrl: z.string().max(512).optional(),
  remoteStreamVtonSecret: z.string().max(512).optional(),
  liveVideoProvider: AdminLiveVideoTunnelProviderSchema.optional(),
  persistToEnv: z.boolean().optional(),
});
export type AdminLiveVideoTunnelUpdateRequest = z.infer<
  typeof AdminLiveVideoTunnelUpdateRequestSchema
>;

export const AdminLiveVideoTunnelStatusSchema = z.object({
  ok: z.boolean(),
  configured: z.boolean(),
  liveVideoProvider: AdminLiveVideoTunnelProviderSchema,
  remoteStreamVtonUrl: z.string().nullable(),
  secretConfigured: z.boolean(),
  secretMasked: z.string().nullable(),
  healthy: z.boolean(),
  gpuName: z.string().nullable().optional(),
  gpuCount: z.number().int().nonnegative().optional(),
  vramTotalGb: z.number().nonnegative().optional(),
  dualGpuActive: z.boolean().optional(),
  occlusionMaskReady: z.boolean().optional(),
  lcmLoraLoaded: z.boolean().optional(),
  frameTunnelReady: z.boolean().optional(),
  latencyMs: z.number().nonnegative().nullable().optional(),
  checkedAt: z.string().min(1),
  persistedToEnv: z.boolean().optional(),
  message: z.string().nullable().optional(),
});
export type AdminLiveVideoTunnelStatus = z.infer<
  typeof AdminLiveVideoTunnelStatusSchema
>;

// ============================================================================
// Smooth 60 FPS Live Garment Rig & 3D Depth-Anything-V2 Depth Map Contracts
// ============================================================================

export interface TryOnAnchorPoint {
  x: number;
  y: number;
}

export const TryOnAnchorPointSchema = z.object({
  x: z.number(),
  y: z.number(),
});

export interface TryOnGarmentAnchorRig {
  shoulderLeft: TryOnAnchorPoint;
  shoulderRight: TryOnAnchorPoint;
  hipLeft: TryOnAnchorPoint;
  hipRight: TryOnAnchorPoint;
  neckCenter: TryOnAnchorPoint;
  sleeveLeftTip: TryOnAnchorPoint;
  sleeveRightTip: TryOnAnchorPoint;
  garmentBounds: {
    x0: number;
    y0: number;
    x1: number;
    y1: number;
  };
}

export const TryOnGarmentAnchorRigSchema = z.object({
  shoulderLeft: TryOnAnchorPointSchema,
  shoulderRight: TryOnAnchorPointSchema,
  hipLeft: TryOnAnchorPointSchema,
  hipRight: TryOnAnchorPointSchema,
  neckCenter: TryOnAnchorPointSchema,
  sleeveLeftTip: TryOnAnchorPointSchema,
  sleeveRightTip: TryOnAnchorPointSchema,
  garmentBounds: z.object({
    x0: z.number(),
    y0: z.number(),
    x1: z.number(),
    y1: z.number(),
  }),
});

export interface TryOnLiveGarmentRigLayer {
  productId?: string;
  variantId?: string;
  name?: string;
  slot: 'upper' | 'lower' | 'onePiece' | 'outerwear';
  zOrder: number;
  sleeveStyle: 'sleeveless' | 'short_sleeve' | 'long_sleeve';
  garmentRgbaDataUrl: string;
  anchorRig: TryOnGarmentAnchorRig;
  meshGrid: {
    cols: number;
    rows: number;
  };
  luminanceMean: number;
}

export const TryOnLiveGarmentRigLayerSchema = z.object({
  productId: z.string().optional(),
  variantId: z.string().optional(),
  name: z.string().optional(),
  slot: z.enum(['upper', 'lower', 'onePiece', 'outerwear']),
  zOrder: z.number().int(),
  sleeveStyle: z.enum(['sleeveless', 'short_sleeve', 'long_sleeve']),
  garmentRgbaDataUrl: z.string().min(1),
  anchorRig: TryOnGarmentAnchorRigSchema,
  meshGrid: z.object({
    cols: z.number().int().positive(),
    rows: z.number().int().positive(),
  }),
  luminanceMean: z.number(),
});

export interface TryOnLiveGarmentRigResponse {
  ok: boolean;
  layers: TryOnLiveGarmentRigLayer[];
  primaryRig: TryOnLiveGarmentRigLayer | null;
  latencyMs: number;
  engine: string;
  zeroPiiRamOnly: boolean;
}

export const TryOnLiveGarmentRigResponseSchema = z.object({
  ok: z.boolean(),
  layers: z.array(TryOnLiveGarmentRigLayerSchema),
  primaryRig: TryOnLiveGarmentRigLayerSchema.nullable(),
  latencyMs: z.number().nonnegative(),
  engine: z.string().min(1),
  zeroPiiRamOnly: z.boolean(),
});

export interface TryOnDepthMapResponse {
  ok: boolean;
  depthMapDataUrl: string;
  clothMaskDataUrl: string;
  personMaskDataUrl: string;
  width: number;
  height: number;
  depthBackend: string;
  latencyMs: number;
  zeroPiiRamOnly: boolean;
}

export const TryOnDepthMapResponseSchema = z.object({
  ok: z.boolean(),
  depthMapDataUrl: z.string().min(1),
  clothMaskDataUrl: z.string().min(1),
  personMaskDataUrl: z.string().min(1),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  depthBackend: z.string().min(1),
  latencyMs: z.number().nonnegative(),
  zeroPiiRamOnly: z.boolean(),
});
