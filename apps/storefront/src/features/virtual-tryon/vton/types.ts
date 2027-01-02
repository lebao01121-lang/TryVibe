import type {
  CatalogSuggestionItem,
  GarmentLayerCategory,
  LiveVideoProvider,
  ParseMultilayerRequest,
  ParseMultilayerResponse,
  ParsedGarmentLayer,
  TryOnAnchorPoint,
  TryOnCapabilitiesDTO,
  TryOnDepthMapResponse,
  TryOnGarmentAnchorRig,
  TryOnGarmentCategory,
  TryOnLiveGarmentRigLayer,
  TryOnLiveGarmentRigResponse,
  TryOnProviderTier,
  TryOnStreamAnswer,
  TryOnStreamHotSwap,
  TryOnStreamIceCandidate,
  TryOnStreamOffer,
  TryOnStreamTokenRequest,
  TryOnStreamTokenResponse,
  TryOnVisionSynthesisHints,
} from '@atelier/contracts';

export type {
  CatalogSuggestionItem,
  GarmentLayerCategory,
  LiveVideoProvider,
  ParseMultilayerRequest,
  ParseMultilayerResponse,
  ParsedGarmentLayer,
  TryOnAnchorPoint,
  TryOnCapabilitiesDTO,
  TryOnDepthMapResponse,
  TryOnGarmentAnchorRig,
  TryOnLiveGarmentRigLayer,
  TryOnLiveGarmentRigResponse,
  TryOnStreamAnswer,
  TryOnStreamHotSwap,
  TryOnStreamIceCandidate,
  TryOnStreamOffer,
  TryOnStreamTokenRequest,
  TryOnStreamTokenResponse,
  TryOnVisionSynthesisHints,
};

export type LightingPresetId = 'morning' | 'atelier' | 'evening';

export type TryOnGarmentSlot = 'upper' | 'lower' | 'onePiece' | 'outerwear';

export type GarmentSleeveStyle = 'short_sleeve' | 'long_sleeve' | 'sleeveless';

export type LiveMirrorEngineSubMode = 'cloud_webrtc';

export interface NormalizedGarmentBounds {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface ScanPhysicalGarmentRequest {
  imageBase64: string;
  hintSlot?: TryOnGarmentSlot;
}

export interface ScanPhysicalGarmentResponse {
  garmentRgbaDataUrl: string;
  garmentStudioDataUrl: string;
  detectedSlot: TryOnGarmentSlot;
  sleeveStyle: GarmentSleeveStyle;
  sharpnessScore: number;
  coverageRatio: number;
  garmentBounds: NormalizedGarmentBounds;
}

export interface ExtractFittedLayerRequest {
  imageBase64: string;
  slot: TryOnGarmentSlot;
}

export interface ExtractFittedLayerResponse {
  fittedRgbaDataUrl: string;
  detectedSlot: TryOnGarmentSlot;
  sleeveStyle: GarmentSleeveStyle;
  coverageRatio: number;
  garmentBounds: NormalizedGarmentBounds;
}

export type TryOnProviderId =
  | 'local_gpu'
  | 'local_catvton'
  | 'fal'
  | 'fashn'
  | 'catvton'
  | 'hf_gradio'
  | 'decart_webrtc'
  | 'remote_stream_vton'
  | 'cache_hit'
  | (string & {});

export type TryOnSynthesisMode = 'SINGLE' | 'OUTFIT';

/** Optional CatVTON speed preset: `fast` = 8 denoising steps, `hd` = 20 steps (default). */
export type TryOnQualityMode = 'fast' | 'hd';

export type TryOnSynthesisJobStatus =
  | 'QUEUED'
  | 'PROCESSING'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED';

export type TryOnSizeCode = 'XS' | 'S' | 'M' | 'L' | 'XL' | 'XXL';

export interface NormalizedPoseLandmark {
  x: number;
  y: number;
  z: number;
  visibility: number;
}

export interface SessionPersonFrame {
  frameId: string;
  frameHash: string;
  dataUrl: string;
  width: 768;
  height: 1024;
  source: 'camera' | 'upload' | 'preset';
  presetId?: string;
  label: string;
  poseLandmarks: NormalizedPoseLandmark[];
  /** True when no pose was found, so `poseLandmarks` only describe an average standing person */
  isPoseGuessed?: boolean;
  ambientRgb: [number, number, number];
  /** True only when head, hips, knees (25, 26), and ankles (27, 28) are cleanly captured inside the frame */
  isFullBodyCaptured: boolean;
  /** Optional 0–100 scan quality score derived from sharpness, luminance & contrast */
  qualityScore?: number;
  /** Optional Vietnamese quality warning when frame was captured under haze / backlight / blur */
  hazeWarning?: string | null;
  capturedAt: number;
  expiresAt: number;
}

export interface QuickTryOnModelPreset {
  id: string;
  name: string;
  heightCm: number;
  weightKg: number;
  bustCm: number;
  waistCm: number;
  hipCm: number;
  recommendedSize: TryOnSizeCode;
  subtitle: string;
  imageUrl: string;
  fallbackLandmarks: NormalizedPoseLandmark[];
  ambientRgb: [number, number, number];
}

export interface TryOnSynthesisGarmentInput {
  productId: string;
  variantId: string;
  slot: TryOnGarmentSlot;
  garmentCategory?: TryOnGarmentCategory;
  name: string;
  garmentImageUrl: string;
  /** Optional 3D binary glTF (.glb) asset URL for Three.js PBR volumetric rendering */
  model3dUrl?: string | null;
  /** Optional transparent RGBA cutout DataURL for instant 30–60 FPS local mesh deformation */
  garmentRgbaDataUrl?: string;
  /** Optional 768x1024 #FFFFFF studio sheet DataURL for CatVTON diffusion conditioning */
  garmentStudioDataUrl?: string;
  /** Optional detected sleeve cut for articulated arm mesh */
  sleeveStyle?: GarmentSleeveStyle;
  /** Optional tight normalized [0..1] alpha bounds */
  garmentBounds?: NormalizedGarmentBounds;
  colorHex: string;
  colorName: string;
}

export interface TryOnSynthesisProgress {
  jobId?: string;
  status: TryOnSynthesisJobStatus;
  progressPct: number;
  stageLabel: string;
  stepCurrent: number;
  stepTotal: number;
}

export interface TryOnSynthesisResult {
  cacheKey: string;
  cacheHit: boolean;
  provider: TryOnProviderId;
  providerBadge: string;
  activeTier?: TryOnProviderTier;
  resultDataUrl: string;
  latencyMs: number;
  cleanCollarApplied: boolean;
  jobId?: string;
  expiresInSeconds?: number;
  quotaRemaining?: number;
  stepTotal?: number;
}

export interface LightingPresetMeta {
  id: LightingPresetId;
  label: string;
  tintRgb: [number, number, number];
  tintStrength: number;
  contrast: number;
  brightness: number;
  warmthShift: number;
}

export const LIGHTING_PRESET_META: Record<LightingPresetId, LightingPresetMeta> = {
  morning: {
    id: 'morning',
    label: 'Nắng Sớm',
    tintRgb: [255, 248, 236],
    tintStrength: 0.14,
    contrast: 1.03,
    brightness: 1.04,
    warmthShift: 0.04,
  },
  atelier: {
    id: 'atelier',
    label: 'Showroom Atelier',
    tintRgb: [248, 244, 237],
    tintStrength: 0.08,
    contrast: 1.02,
    brightness: 1.0,
    warmthShift: 0.01,
  },
  evening: {
    id: 'evening',
    label: 'Đèn Tiệc Tối',
    tintRgb: [242, 206, 162],
    tintStrength: 0.22,
    contrast: 1.07,
    brightness: 0.92,
    warmthShift: 0.09,
  },
};

export interface SynthesizeTryOnParams {
  personFrame: SessionPersonFrame;
  garments: TryOnSynthesisGarmentInput[];
  lightingPreset: LightingPresetId;
  privacyConsent: boolean;
  garmentCategory?: TryOnGarmentCategory;
  requiresFullBodyFraming?: boolean;
  mode?: TryOnSynthesisMode;
  visionHints?: TryOnVisionSynthesisHints;
  qualityMode?: TryOnQualityMode;
  onStageChange?: (stageIndex: number) => void;
  onProgress?: (update: TryOnSynthesisProgress) => void;
  signal?: AbortSignal;
}

export interface BffTryOnSynthesizeResponse {
  success?: boolean;
  jobId?: string | null;
  sessionId?: string | null;
  status: string;
  activeTier?: TryOnProviderTier | null;
  provider?: TryOnProviderId | null;
  providerUsed?: TryOnProviderId | null;
  providerBadge?: string | null;
  providerDisplayBadge?: string | null;
  cacheHit?: boolean;
  cacheKey?: string;
  progressPct?: number;
  stageLabel?: string | null;
  stepMessage?: string | null;
  stepCurrent?: number;
  stepTotal?: number;
  retentionSeconds?: number;
  privacyTtlSeconds?: number;
  expiresAt?: string | null;
  expiresInSeconds?: number;
  quotaRemaining?: number;
  quotaRefunded?: boolean;
  sanitizedMinioPresignedUrl?: string | null;
  resultUrl?: string | null;
  resultImageUrl?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
}

export type BffTryOnJobStatusResponse = BffTryOnSynthesizeResponse;

export const LIGHTING_PRESET_CSS_FILTER: Record<LightingPresetId, string> = {
  morning: 'brightness(1.06) contrast(1.02) saturate(1.06) sepia(0.05)',
  atelier: 'brightness(1) contrast(1.02) saturate(1.01)',
  evening: 'brightness(0.92) contrast(1.08) saturate(1.08) sepia(0.14)',
};

export type TryOnCapabilitiesState = TryOnCapabilitiesDTO;

export interface TryOnDragGarmentPayload {
  productId: string;
  variantId?: string;
  skuId?: string;
  slug?: string;
  name: string;
  imageUrl: string;
  garmentRgbaDataUrl?: string;
  garmentStudioDataUrl?: string;
  sleeveStyle?: GarmentSleeveStyle;
  garmentBounds?: NormalizedGarmentBounds;
  colorName?: string;
  colorHex?: string;
  priceVnd?: number;
  slot?: TryOnGarmentSlot;
  garmentCategory?: TryOnGarmentCategory;
}

export const TRYON_FRAME_WIDTH = 768 as const;
export const TRYON_FRAME_HEIGHT = 1024 as const;
export const TRYON_SESSION_TTL_MS = 15 * 60 * 1000;
export const TRYON_STREAM_MAX_SECONDS_LOCAL = 40 as const;
