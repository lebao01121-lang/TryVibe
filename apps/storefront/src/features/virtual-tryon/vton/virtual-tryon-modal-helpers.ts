import {
  FitType,
  Gender,
  OutfitSlot,
  ProductStatus,
  SizeCode,
  StockStatusSummary,
  StretchLevel,
  TryOnGarmentCategory,
  TryOnProviderTier,
  TryOnSource,
  mapGarmentToOutfitSlot,
  resolveYaMeTryOnCategory,
  type CartItemDto,
  type ProductSpuDto,
  type TryOnCapabilitiesDTO,
  type TryOnPoseLandmarks,
  type TryOnVisionInspectResponse,
  type TryOnVisionSynthesisHints,
} from '@atelier/contracts';
import type { BodyProfileFitPreference } from '@/components/AnatomicalFitVisualizer';
import { getPrimaryVariantImage } from '@/lib/catalog-data';
import type { TryOnGarmentRef } from '@/lib/storefront-actions';
import {
  inferSlotFromGarmentText,
  isCustomGarmentProductId,
} from '../lib/outfitCollage';
import type {
  GarmentSleeveStyle,
  MotionReelClothType,
  MotionReelPreset,
  TryOnDragGarmentPayload,
  TryOnGarmentSlot,
  TryOnSynthesisGarmentInput,
  TryOnSynthesisResult,
} from './index';
import {
  BFF_OFFLINE_BADGE,
  BFF_OFFLINE_GUIDANCE,
  GENERATIVE_VTON_BADGE,
  LOCAL_WORKER_OFFLINE_BADGE,
  LOCAL_WORKER_OFFLINE_GUIDANCE,
  classifyTryOnSynthesisError,
  resolveProviderBadge,
  type ClassifiedTryOnSynthesisError,
  type TryOnBffReachability,
} from './tryOnSynthesisClient';
import type { NormalizedPoseLandmark } from './types';

export type TryOnEngineMode = 'ar_mirror' | 'server_vton' | 'live_webrtc';
export type InputTabId = 'camera' | 'upload';
export type WardrobeSourceTab = 'cart' | 'studio' | 'catalog';

export interface TryOnQuotaSnapshot {
  remainingQuota: number;
  dailyLimit: number;
  usedToday?: number;
  ipRemaining?: number;
  ipLimit?: number;
  backend?: string;
}

export interface ServerPosePoint {
  x: number;
  y: number;
  visibility?: number;
}

export interface IndexedPoseLandmark {
  index: number;
  x: number;
  y: number;
  z: number;
  visibility: number;
}

export interface ExtendedServerPoseLandmarks extends TryOnPoseLandmarks {
  mouthLeft?: ServerPosePoint;
  mouthRight?: ServerPosePoint;
  leftElbow?: ServerPosePoint;
  rightElbow?: ServerPosePoint;
  leftWrist?: ServerPosePoint;
  rightWrist?: ServerPosePoint;
  leftKnee?: ServerPosePoint;
  rightKnee?: ServerPosePoint;
  leftAnkle?: ServerPosePoint;
  rightAnkle?: ServerPosePoint;
  landmarks?: IndexedPoseLandmark[];
}

export interface ServerVtonPortraitDraft {
  label: string;
  previewDataUrl: string;
  bytes: Uint8Array;
  contentType: 'image/jpeg' | 'image/png' | 'image/webp';
  sha256Hash: string;
  source: TryOnSource;
  poseLandmarks?: ExtendedServerPoseLandmarks | null;
  rawPoseLandmarks?: NormalizedPoseLandmark[] | null;
  uploadedTempImageId?: string;
  uploadedObjectKey?: string;
  uploadedPurgeAtMs?: number;
}

export interface ServerVtonSessionResult {
  sessionId: string;
  resultUrl: string;
  providerUsed: string;
  providerDisplayBadge: string;
  cacheHit: boolean;
  expiresAtIso: string | null;
  purgeAtMs: number;
  remainingQuota: number | null;
  durationMs: number | null;
  usedSynthesizeFallback: boolean;
}

export interface ServerVtonErrorBanner {
  code: string;
  message: string;
  quotaRefunded: boolean;
  remainingQuota: number | null;
}

export type SynthesisErrorState = ClassifiedTryOnSynthesisError;

export const MAX_SERVER_VTON_BYTES = 10 * 1024 * 1024;
export const SERVER_VTON_POLL_INTERVAL_MS = 1200;
export const SERVER_VTON_DEFAULT_TTL_SEC = 900;

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, Math.min(bytes.length, i + chunkSize));
    binary += String.fromCharCode(...chunk);
  }
  return typeof btoa === 'function' ? btoa(binary) : '';
}

export function dataUrlToUint8Array(dataUrl: string): Uint8Array | null {
  const commaIdx = dataUrl.indexOf(',');
  if (commaIdx < 0) return null;
  try {
    const raw = atob(dataUrl.slice(commaIdx + 1));
    const bytes = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) {
      bytes[i] = raw.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

export function serializeFullPoseLandmarks(
  landmarks?: NormalizedPoseLandmark[] | null,
): IndexedPoseLandmark[] | undefined {
  if (!landmarks || landmarks.length === 0) return undefined;
  const clamp01 = (v: number) =>
    Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0.5;
  return landmarks.map((pt, index) => ({
    index,
    x: clamp01(pt.x),
    y: clamp01(pt.y),
    z: Number.isFinite(pt.z) ? pt.z : 0,
    visibility: clamp01(pt.visibility ?? 0),
  }));
}

export function toServerPoseLandmarks(
  landmarks?: NormalizedPoseLandmark[],
): ExtendedServerPoseLandmarks | null {
  if (!landmarks || landmarks.length < 25) return null;
  const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
  const mapPoint = (idx: number): ServerPosePoint | undefined => {
    const pt = landmarks[idx];
    if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) {
      return undefined;
    }
    return {
      x: clamp01(pt.x),
      y: clamp01(pt.y),
      visibility: clamp01(pt.visibility ?? 0.9),
    };
  };
  const nose = mapPoint(0);
  const mouthLeft = mapPoint(9);
  const mouthRight = mapPoint(10);
  const leftShoulder = mapPoint(11);
  const rightShoulder = mapPoint(12);
  const leftElbow = mapPoint(13);
  const rightElbow = mapPoint(14);
  const leftWrist = mapPoint(15);
  const rightWrist = mapPoint(16);
  const leftHip = mapPoint(23);
  const rightHip = mapPoint(24);
  const leftKnee = mapPoint(25);
  const rightKnee = mapPoint(26);
  const leftAnkle = mapPoint(27);
  const rightAnkle = mapPoint(28);
  if (!nose && !leftShoulder && !rightShoulder) return null;

  let chinY: number | undefined;
  if (nose && mouthLeft && mouthRight) {
    const mouthY = (mouthLeft.y + mouthRight.y) * 0.5;
    const rawChin = mouthY + Math.max(0.015, (mouthY - nose.y) * 1.1);
    const shMidY =
      leftShoulder && rightShoulder
        ? (leftShoulder.y + rightShoulder.y) * 0.5
        : 1;
    chinY = clamp01(Math.min(rawChin, shMidY - 0.01));
  }

  const indexedLandmarks = serializeFullPoseLandmarks(landmarks);

  return {
    ...(nose ? { nose } : {}),
    ...(mouthLeft ? { mouthLeft } : {}),
    ...(mouthRight ? { mouthRight } : {}),
    ...(leftShoulder ? { leftShoulder } : {}),
    ...(rightShoulder ? { rightShoulder } : {}),
    ...(leftElbow ? { leftElbow } : {}),
    ...(rightElbow ? { rightElbow } : {}),
    ...(leftWrist ? { leftWrist } : {}),
    ...(rightWrist ? { rightWrist } : {}),
    ...(leftHip ? { leftHip } : {}),
    ...(rightHip ? { rightHip } : {}),
    ...(leftKnee ? { leftKnee } : {}),
    ...(rightKnee ? { rightKnee } : {}),
    ...(leftAnkle ? { leftAnkle } : {}),
    ...(rightAnkle ? { rightAnkle } : {}),
    ...(typeof chinY === 'number' ? { chinY } : {}),
    ...(indexedLandmarks ? { landmarks: indexedLandmarks } : {}),
  };
}

export function parseExpiryToMs(iso: string | null | undefined): number {
  if (iso) {
    const parsed = Date.parse(iso);
    if (Number.isFinite(parsed) && parsed > Date.now()) {
      return parsed;
    }
  }
  return Date.now() + SERVER_VTON_DEFAULT_TTL_SEC * 1000;
}

export function formatMmSsCountdown(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function readStringField(
  obj: Record<string, unknown>,
  ...keys: string[]
): string | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string' && val.trim().length > 0) {
      return val.trim();
    }
  }
  return null;
}

export function readNumberField(
  obj: Record<string, unknown>,
  ...keys: string[]
): number | null {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'number' && Number.isFinite(val)) {
      return val;
    }
    if (typeof val === 'string' && val.trim().length > 0) {
      const parsed = Number(val);
      if (Number.isFinite(parsed)) {
        return parsed;
      }
    }
  }
  return null;
}

export interface SlotSelection {
  productId: string;
  variantIdx: number;
}

export type ActiveSlots = Partial<Record<TryOnGarmentSlot, SlotSelection>>;

export interface ActiveGarmentSpec {
  slot: TryOnGarmentSlot;
  product: ProductSpuDto;
  productId: string;
  variantId: string;
  variantIdx: number;
  skuId: string;
  slug: string;
  name: string;
  colorName: string;
  colorHex: string;
  garmentImageUrl: string;
  priceVnd: number;
}

export const CANONICAL_SIZES = ['S', 'M', 'L', 'XL', 'XXL'] as const;
export const MAX_SAVED_LOOKS = 3;

export const SLOT_ORDER: readonly TryOnGarmentSlot[] = [
  'upper',
  'lower',
  'onePiece',
  'outerwear',
];

export const SLOT_LABELS: Record<TryOnGarmentSlot, string> = {
  upper: 'Áo Nam',
  lower: 'Quần Nam',
  onePiece: 'Set phối Nam',
  outerwear: 'Áo khoác Nam',
};

export const FIT_BADGE_LABELS: Record<string, string> = {
  F1_ATHLETIC: 'F1 · ATHLETIC',
  F2_SLIM: 'F2 · SLIM',
  F3_REGULAR: 'F3 · REGULAR',
  F4_LOOSE: 'F4 · LOOSE',
  F5_BOXY_BAGGY: 'F5 · BOXY',
  SLIM: 'F2 · SLIM',
  REGULAR: 'F3 · REGULAR',
  RELAXED: 'F4 · LOOSE',
  OVERSIZE: 'F5 · BOXY',
};

export const BODY_FIT_PREF_VN: Record<BodyProfileFitPreference, string> = {
  SNUG: 'Ôm vừa',
  TRUE_TO_SIZE: 'Chuẩn phom',
  RELAXED: 'Thoải mái',
};

export const INPUT_TABS: ReadonlyArray<{
  id: InputTabId;
  label: string;
  shortLabel: string;
  testId: string;
}> = [
  {
    id: 'camera',
    label: 'Gương Camera Thông Minh',
    shortLabel: 'Gương Camera',
    testId: 'tryon-tab-camera',
  },
  {
    id: 'upload',
    label: 'Tải Ảnh Của Bạn',
    shortLabel: 'Tải Ảnh',
    testId: 'tryon-tab-upload',
  },
];

export const CATEGORY_FILTER_OPTIONS: ReadonlyArray<{
  id: 'ALL' | TryOnGarmentSlot;
  label: string;
}> = [
  { id: 'ALL', label: 'Tất cả' },
  { id: 'upper', label: 'Áo Nam' },
  { id: 'lower', label: 'Quần Nam' },
  { id: 'onePiece', label: 'Set phối' },
  { id: 'outerwear', label: 'Áo khoác' },
];

export const MOTION_REEL_PRESETS: ReadonlyArray<{
  id: MotionReelPreset;
  label: string;
  testId: string;
}> = [
  {
    id: 'editorial_sway',
    label: 'Catwalk Nhẹ',
    testId: 'tryon-motion-preset-editorial-sway',
  },
  {
    id: 'runway_zoom',
    label: 'Zoom Runway',
    testId: 'tryon-motion-preset-runway-zoom',
  },
  {
    id: 'gentle_breeze',
    label: 'Gió Nhẹ Mềm Vải',
    testId: 'tryon-motion-preset-gentle-breeze',
  },
  {
    id: 'depth_orbit',
    label: 'Xoay 3D 15°',
    testId: 'tryon-motion-preset-depth-orbit',
  },
];

export function resolveMotionReelClothType(
  focusedSpec: ActiveGarmentSpec | null | undefined,
  activeSpecs: ReadonlyArray<ActiveGarmentSpec>,
): MotionReelClothType {
  const target = focusedSpec ?? activeSpecs[0];
  if (!target) return 'upper';
  const authoritative = target.product.tryonGarmentCategory;
  if (authoritative === TryOnGarmentCategory.OVERALL) return 'overall';
  if (authoritative === TryOnGarmentCategory.LOWER) return 'lower';
  if (authoritative === TryOnGarmentCategory.UPPER) {
    return target.slot === 'outerwear' ? 'outerwear' : 'upper';
  }
  if (target.slot === 'onePiece') return 'overall';
  if (target.slot === 'outerwear') return 'outerwear';
  if (target.slot === 'lower') return 'lower';
  return 'upper';
}

let deterministicIdSeq = 0;

export function nextDeterministicClientId(prefix: string): string {
  deterministicIdSeq += 1;
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now()}-${deterministicIdSeq.toString(36)}`;
}

type TryOnProductCandidate = ProductSpuDto & { outfitSlot?: OutfitSlot | null };

const NON_TRYON_OUTFIT_SLOTS: ReadonlySet<OutfitSlot> = new Set([
  OutfitSlot.ACCESSORY,
  OutfitSlot.FOOTWEAR,
  OutfitSlot.HEADWEAR,
  OutfitSlot.SOCKS,
  OutfitSlot.COMPANION,
]);

export function isAccessoryProduct(product: TryOnProductCandidate): boolean {
  if (
    product.tryonGarmentCategory === TryOnGarmentCategory.NONE ||
    (product.outfitSlot && NON_TRYON_OUTFIT_SLOTS.has(product.outfitSlot))
  ) {
    return true;
  }
  if (
    product.tryonGarmentCategory === TryOnGarmentCategory.UPPER ||
    product.tryonGarmentCategory === TryOnGarmentCategory.LOWER ||
    product.tryonGarmentCategory === TryOnGarmentCategory.OVERALL
  ) {
    return false;
  }
  const text = `${product.categorySlug ?? ''} ${product.categoryName ?? ''} ${product.slug} ${product.name}`;
  return resolveYaMeTryOnCategory(text) === TryOnGarmentCategory.NONE;
}

export function inferGarmentSlot(
  product: TryOnProductCandidate,
): TryOnGarmentSlot {
  if (
    product.outfitSlot === OutfitSlot.ONE_PIECE ||
    product.tryonGarmentCategory === TryOnGarmentCategory.OVERALL
  ) {
    return 'onePiece';
  }
  if (
    product.outfitSlot === OutfitSlot.BOTTOM ||
    product.tryonGarmentCategory === TryOnGarmentCategory.LOWER
  ) {
    return 'lower';
  }
  if (product.outfitSlot === OutfitSlot.OUTERWEAR) {
    return 'outerwear';
  }
  if (product.outfitSlot === OutfitSlot.TOP) {
    return 'upper';
  }
  const text = `${product.categorySlug ?? ''} ${product.categoryName ?? ''} ${product.slug} ${product.name}`;
  const inferred = inferSlotFromGarmentText(text);
  if (product.tryonGarmentCategory === TryOnGarmentCategory.UPPER) {
    return inferred.slot === 'outerwear' ? 'outerwear' : 'upper';
  }
  return inferred.slot;
}

export function mapSlotToOutfitSlot(slot: TryOnGarmentSlot): OutfitSlot {
  if (slot === 'lower') return OutfitSlot.BOTTOM;
  if (slot === 'onePiece') return OutfitSlot.ONE_PIECE;
  if (slot === 'outerwear') return OutfitSlot.OUTERWEAR;
  return OutfitSlot.TOP;
}

export function resolveProductFromRef(
  ref: TryOnGarmentRef | ProductSpuDto | null | undefined,
  products: ProductSpuDto[],
): ProductSpuDto | null {
  if (!ref) return null;
  if ('id' in ref && 'variants' in ref) {
    return products.find((p) => p.id === ref.id) ?? ref;
  }
  return (
    products.find((p) => p.id === ref.productId) ??
    (ref.slug ? products.find((p) => p.slug === ref.slug) : undefined) ??
    null
  );
}

export function resolveVariantIdxFromRef(
  ref: TryOnGarmentRef | ProductSpuDto | null | undefined,
  product: ProductSpuDto | null,
): number {
  if (!ref || !product) return 0;
  if ('variantId' in ref && ref.variantId) {
    const found = product.variants.findIndex((v) => v.id === ref.variantId);
    if (found >= 0) return found;
  }
  return 0;
}

export function serializeGarmentRef(
  ref: TryOnGarmentRef | ProductSpuDto | null | undefined,
): string {
  if (!ref) return '';
  if ('id' in ref && 'variants' in ref) {
    return `spu:${ref.id}:${ref.slug}`;
  }
  return `ref:${ref.productId ?? ''}:${ref.slug ?? ''}:${ref.variantId ?? ''}:${ref.skuId ?? ''}`;
}

export function isSameActiveSlots(a: ActiveSlots, b: ActiveSlots): boolean {
  for (const slot of SLOT_ORDER) {
    const selA = a[slot];
    const selB = b[slot];
    if (!selA && !selB) continue;
    if (!selA || !selB) return false;
    if (
      selA.productId !== selB.productId ||
      selA.variantIdx !== selB.variantIdx
    ) {
      return false;
    }
  }
  return true;
}

export function synthesizeProductFromCartItem(item: CartItemDto): ProductSpuDto {
  const slot =
    item.slot ?? mapGarmentToOutfitSlot(`${item.productName} ${item.slug}`);
  const tryonCat =
    slot === OutfitSlot.ONE_PIECE
      ? TryOnGarmentCategory.OVERALL
      : slot === OutfitSlot.BOTTOM
        ? TryOnGarmentCategory.LOWER
        : TryOnGarmentCategory.UPPER;

  const img = item.imageUrl || null;
  const now = new Date().toISOString();

  return {
    id: item.productId,
    categoryId: 'cat-cart',
    categorySlug:
      slot === OutfitSlot.OUTERWEAR
        ? 'ao-khoac'
        : slot === OutfitSlot.BOTTOM
          ? 'quan-nam'
          : slot === OutfitSlot.ONE_PIECE
            ? 'set-phoi-nam'
            : 'ao-nam',
    categoryName: 'Trong giỏ hàng',
    slug: item.slug,
    name: item.productName,
    subtitle: `${item.colorName} · Size ${item.sizeCode}`,
    brandName: 'TryVibe Fashion Store',
    description: item.productName,
    fabricComposition: 'Chất liệu Nam chuẩn hiệu',
    fitType: FitType.F3_REGULAR,
    stretchLevel: StretchLevel.LIGHT,
    fabricWeight: '210gsm',
    gender: Gender.MEN,
    isTryonEnabled: true,
    tryonGarmentCategory: tryonCat,
    tryonFlatAssetUrl: img,
    fitCalibrationNote: null,
    minPriceVnd: item.unitPriceVnd,
    stockStatusSummary: item.inStock
      ? StockStatusSummary.IN_STOCK
      : StockStatusSummary.OUT_OF_STOCK,
    status: ProductStatus.PUBLISHED,
    sizeChartId: null,
    sizeChart: null,
    occasionSlugs: [],
    seasonSlugs: [],
    variants: [
      {
        id: item.variantId,
        productId: item.productId,
        colorName: item.colorName,
        colorHex: item.colorHex || '#D4D4D8',
        lookbookMainUrl: img,
        rackFrontAssetId: null,
        rackBackAssetId: null,
        rackFrontUrl: img,
        rackBackUrl: null,
        studioLayerAssetId: null,
        studioLayerUrl: img,
        tryonFlatPreviewUrl: img,
        layerSpecJsonb: null,
        skus: [
          {
            id: item.skuId,
            variantId: item.variantId,
            skuCode: `${item.slug}-${item.sizeCode}`,
            sizeCode: (CANONICAL_SIZES.includes(
              item.sizeCode as (typeof CANONICAL_SIZES)[number],
            )
              ? item.sizeCode
              : SizeCode.L) as SizeCode,
            basePriceVnd: item.unitPriceVnd,
            salePriceVnd: item.unitPriceVnd,
            weightGrams: 340,
            inStock: item.inStock,
            isReturnable: true,
          },
        ],
      },
    ],
    createdAt: now,
    updatedAt: now,
  };
}

export function synthesizeCustomGarmentProduct(
  payload: TryOnDragGarmentPayload,
): ProductSpuDto {
  const slot: TryOnGarmentSlot = payload.slot ?? 'upper';
  const tryonCat =
    payload.garmentCategory ??
    (slot === 'onePiece'
      ? TryOnGarmentCategory.OVERALL
      : slot === 'lower'
        ? TryOnGarmentCategory.LOWER
        : TryOnGarmentCategory.UPPER);
  const img = payload.imageUrl || null;
  const now = new Date().toISOString();
  const variantId = payload.variantId ?? `${payload.productId}-v1`;
  const slug =
    payload.slug ??
    payload.productId.toLowerCase().replace(/[^a-z0-9-]/g, '-');

  return {
    id: payload.productId,
    categoryId: 'cat-custom-tryon',
    categorySlug:
      slot === 'outerwear'
        ? 'ao-khoac'
        : slot === 'lower'
          ? 'quan-nam'
          : slot === 'onePiece'
            ? 'set-phoi-nam'
            : 'ao-nam',
    categoryName: 'Ảnh trang phục tùy chọn',
    slug,
    name: payload.name,
    subtitle: 'Ảnh trang phục bên ngoài · Đã chuẩn hóa Studio',
    brandName: 'TryVibe Custom Mirror',
    description: payload.name,
    fabricComposition: 'Ảnh tham chiếu trực tiếp',
    fitType: FitType.F3_REGULAR,
    stretchLevel: StretchLevel.LIGHT,
    fabricWeight: '200gsm',
    gender: Gender.MEN,
    isTryonEnabled: true,
    tryonGarmentCategory: tryonCat,
    tryonFlatAssetUrl: img,
    fitCalibrationNote: null,
    minPriceVnd: payload.priceVnd ?? 0,
    stockStatusSummary: StockStatusSummary.IN_STOCK,
    status: ProductStatus.PUBLISHED,
    sizeChartId: null,
    sizeChart: null,
    occasionSlugs: [],
    seasonSlugs: [],
    variants: [
      {
        id: variantId,
        productId: payload.productId,
        colorName: payload.colorName ?? 'Ảnh tùy chọn',
        colorHex: payload.colorHex ?? '#D4D4D8',
        lookbookMainUrl: payload.garmentStudioDataUrl ?? img,
        rackFrontAssetId: null,
        rackBackAssetId: null,
        rackFrontUrl: payload.garmentRgbaDataUrl ?? img,
        rackBackUrl: null,
        studioLayerAssetId: null,
        studioLayerUrl: payload.garmentStudioDataUrl ?? img,
        tryonFlatPreviewUrl: payload.garmentRgbaDataUrl ?? img,
        layerSpecJsonb: null,
        skus: CANONICAL_SIZES.map((code) => ({
          id: `${variantId}-${code}`,
          variantId,
          skuCode: `${slug}-${code}`,
          sizeCode: code as SizeCode,
          basePriceVnd: payload.priceVnd ?? 0,
          salePriceVnd: payload.priceVnd ?? 0,
          weightGrams: 300,
          inStock: true,
          isReturnable: true,
        })),
      },
    ],
    createdAt: now,
    updatedAt: now,
  };
}

export function hasDistinctExternalStaticVtonEngine(
  capabilities: TryOnCapabilitiesDTO | null,
): boolean {
  if (!capabilities) return false;
  const providers = capabilities.activeProviders ?? [];
  const hasExternalCloudStatic = providers.some((providerName) => {
    const normalized = providerName.trim().toLowerCase();
    return (
      normalized === 'fashn_vton' ||
      normalized === 'fal_catvton' ||
      normalized === 'hf_zerogpu' ||
      normalized === 'fashn' ||
      normalized === 'hf_gradio'
    );
  });
  return hasExternalCloudStatic && Boolean(capabilities.localWorkerOnline);
}

export function buildActiveGarmentSpec(
  slot: TryOnGarmentSlot,
  product: ProductSpuDto,
  variantIdx: number,
  selectedSizeCode: string,
): ActiveGarmentSpec {
  const safeIdx =
    variantIdx >= 0 && variantIdx < product.variants.length ? variantIdx : 0;
  const variant = product.variants[safeIdx] ?? product.variants[0];
  const { flatUrl, lookbookUrl } = getPrimaryVariantImage(product, safeIdx);

  const garmentImageUrl =
    variant?.studioLayerUrl ||
    variant?.rackFrontUrl ||
    variant?.tryonFlatPreviewUrl ||
    flatUrl ||
    lookbookUrl;

  const sku =
    variant?.skus.find((s) => s.sizeCode === selectedSizeCode && s.inStock) ??
    variant?.skus.find((s) => s.sizeCode === selectedSizeCode) ??
    variant?.skus.find((s) => s.inStock) ??
    variant?.skus[0];

  return {
    slot,
    product,
    productId: product.id,
    variantId: variant?.id ?? `${product.id}-default`,
    variantIdx: safeIdx,
    skuId: sku?.id ?? `${product.id}-sku`,
    slug: product.slug,
    name: product.name,
    colorName: variant?.colorName ?? 'Nguyên bản',
    colorHex: variant?.colorHex ?? '#D4D4D8',
    garmentImageUrl,
    priceVnd: sku?.salePriceVnd ?? sku?.basePriceVnd ?? product.minPriceVnd,
  };
}

export function formatProviderBadge(result: TryOnSynthesisResult | null): string {
  if (!result) return GENERATIVE_VTON_BADGE;
  return resolveProviderBadge(
    result.provider,
    result.providerBadge,
    result.cacheHit,
  );
}

export interface CapabilitiesBadgeInfo {
  isHealthy: boolean;
  label: string;
  workerStatusDetail: string;
}

export function resolveCapabilitiesBadgeInfo(
  capabilities: TryOnCapabilitiesDTO | null,
  bffReachability: TryOnBffReachability,
): CapabilitiesBadgeInfo {
  if (bffReachability === 'offline') {
    return {
      isHealthy: false,
      label: BFF_OFFLINE_BADGE,
      workerStatusDetail: BFF_OFFLINE_GUIDANCE,
    };
  }

  if (capabilities?.streamVtonAvailable === true) {
    return {
      isHealthy: true,
      label: 'Gương Video Trực Tiếp · Sẵn sàng',
      workerStatusDetail: 'Gương Video Trực Tiếp & Thử Ảnh Chuẩn HD đã sẵn sàng.',
    };
  }

  if (capabilities?.localWorkerOnline === true) {
    if (capabilities.weightsReady === false) {
      return {
        isHealthy: false,
        label: 'Phòng thử AI đang khởi tạo',
        workerStatusDetail: 'Hệ thống thử đồ AI đang khởi tạo, vui lòng thử lại sau giây lát.',
      };
    }
    if (capabilities.deviceBackend === 'mps') {
      return {
        isHealthy: true,
        label: 'CatVTON HD · Apple Silicon MPS (0₫)',
        workerStatusDetail:
          'Phòng Thử Đồ AI CatVTON cục bộ trên Apple Silicon MPS (0₫) · Bảo mật riêng tư tự xóa sau 15 phút.',
      };
    }
    if (capabilities.deviceBackend === 'cuda') {
      return {
        isHealthy: true,
        label: 'CatVTON HD · GPU Cục Bộ (0₫)',
        workerStatusDetail:
          'Phòng Thử Đồ AI CatVTON cục bộ trên GPU (0₫) · Bảo mật riêng tư tự xóa sau 15 phút.',
      };
    }
    return {
      isHealthy: true,
      label: 'Thử Ảnh Chuẩn HD · Cục Bộ 0₫',
      workerStatusDetail: 'Phòng Thử Đồ AI chuẩn HD đã sẵn sàng · Bảo mật riêng tư tự xóa sau 15 phút.',
    };
  }

  if (capabilities?.localWorkerOnline === false) {
    return {
      isHealthy: false,
      label: LOCAL_WORKER_OFFLINE_BADGE,
      workerStatusDetail: LOCAL_WORKER_OFFLINE_GUIDANCE,
    };
  }

  if (
    capabilities?.hdImageVtonAvailable === true &&
    capabilities.activeTier !== TryOnProviderTier.UNCONFIGURED
  ) {
    return {
      isHealthy: true,
      label: 'Thử Ảnh Chuẩn HD · Sẵn sàng',
      workerStatusDetail: 'Phòng Thử Đồ AI chuẩn HD đã sẵn sàng.',
    };
  }

  return {
    isHealthy: false,
    label: LOCAL_WORKER_OFFLINE_BADGE,
    workerStatusDetail: LOCAL_WORKER_OFFLINE_GUIDANCE,
  };
}

export function classifySynthesisError(err: unknown): SynthesisErrorState {
  return classifyTryOnSynthesisError(err);
}

export function resolveGarmentCategoryForSpec(
  spec: ActiveGarmentSpec,
): TryOnGarmentCategory {
  const authoritative = spec.product.tryonGarmentCategory;
  if (
    authoritative === TryOnGarmentCategory.OVERALL ||
    authoritative === TryOnGarmentCategory.LOWER ||
    authoritative === TryOnGarmentCategory.UPPER
  ) {
    return authoritative;
  }
  if (spec.slot === 'onePiece') return TryOnGarmentCategory.OVERALL;
  if (spec.slot === 'lower') return TryOnGarmentCategory.LOWER;
  return TryOnGarmentCategory.UPPER;
}

export function buildSynthesisVisionHints(
  portraitVision: TryOnVisionInspectResponse | null | undefined,
  garmentVision: TryOnVisionInspectResponse | null | undefined,
  garments: ReadonlyArray<TryOnSynthesisGarmentInput>,
): TryOnVisionSynthesisHints | undefined {
  const check = portraitVision?.portraitCheck;
  const activeUpperLike =
    garments.find((g) => g.slot === 'upper') ??
    garments.find((g) => g.slot === 'onePiece') ??
    garments.find((g) => g.slot === 'outerwear') ??
    garments[0];
  const hasCustomGarment = garments.some((g) =>
    isCustomGarmentProductId(g.productId),
  );
  const sleeveStyleHint: GarmentSleeveStyle | undefined =
    activeUpperLike?.sleeveStyle ??
    (hasCustomGarment
      ? garmentVision?.garmentAnalysis?.sleeveStyle
      : undefined);

  const hasBareSkinHint = check?.bareSkinTorsoDetected === true;
  const hasSevereBacklitHint = check?.severeBacklitDetected === true;

  if (!hasBareSkinHint && !hasSevereBacklitHint && !sleeveStyleHint) {
    return undefined;
  }

  return {
    ...(typeof check?.bareSkinTorsoDetected === 'boolean'
      ? { bareSkinTorsoDetected: check.bareSkinTorsoDetected }
      : {}),
    ...(typeof check?.severeBacklitDetected === 'boolean'
      ? { severeBacklitDetected: check.severeBacklitDetected }
      : {}),
    ...(sleeveStyleHint ? { sleeveStyleHint } : {}),
  };
}

export function waitWithSignalTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<T | null> {
  if (signal?.aborted) {
    return Promise.resolve(null);
  }
  return new Promise<T | null>((resolve) => {
    let settled = false;
    const finish = (val: T | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      resolve(val);
    };
    const onAbort = () => finish(null);
    const timer = setTimeout(() => finish(null), timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (res) => finish(res),
      () => finish(null),
    );
  });
}
