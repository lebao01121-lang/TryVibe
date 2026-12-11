'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { io, type Socket } from 'socket.io-client';
import {
  FitType,
  Gender,
  HTTP_HEADERS,
  OutfitSlot,
  ProductStatus,
  SizeCode,
  StockStatusSummary,
  StretchLevel,
  TryOnGarmentCategory,
  TryOnMode,
  TryOnProviderTier,
  TryOnSource,
  requiresFullBodyFraming,
  type CartDto,
  type CartItemDto,
  type CatalogSuggestionItem,
  type ParsedGarmentLayer,
  type ProductSpuDto,
  type StorefrontBrandLineDetailDto,
  type TryOnCapabilitiesDTO,
  type TryOnLineContext,
  type TryOnMultiLayerScanResponse,
  type TryOnPoseLandmarks,
  type TryOnUploadUrlResponse,
  type TryOnVisionInspectResponse,
  type TryOnVisionSynthesisHints,
} from '@atelier/contracts';
import {
  AnimatedTelemetryNumber,
  LiveStreamProgressBar,
  applyCameraActiveState,
  useCameraGpuGuard,
  useMotionState,
  useScrollLock,
} from '@atelier/motion-kit';
import {
  AnatomicalFitVisualizer,
  BODY_FIT_PREFERENCE_OPTIONS,
  BODY_PROFILE_UPDATED_EVENT,
  isCanonicalSizeCode,
  loadSharedBodyProfile,
  mapProfileFitToApiFit,
  saveSharedBodyProfile,
  type BodyProfileFitPreference,
  type CanonicalSizeCode,
  type ExtendedSizeRecommendResponse,
  type SharedBodyProfileV1,
} from '@/components/AnatomicalFitVisualizer';
import { PaginationBar } from '@/components/PaginationBar';
import { usePagination } from '@/hooks/usePagination';
import { showAtelierToast } from '@/components/AtelierToastProvider';
import {
  saveStudioSizeProfile,
  type StudioSizeProfile,
} from '@/features/outfit-studio/SizeGuideModal';
import { apiFetch, clearStoredSession, getStoredSession } from '@/lib/api-client';
import {
  getCurrentReturnPath,
  requireStorefrontAuthForService,
} from '@/lib/auth-gate';
import { FORMAT_VND, getPrimaryVariantImage } from '@/lib/catalog-data';
import { getOrCreateGuestSessionId } from '@/lib/guest-session';
import {
  emitCartUpdated,
  loadActiveStudioOutfitSnapshot,
  type ActiveStudioOutfitSnapshot,
  type TryOnGarmentRef,
} from '@/lib/storefront-actions';
import { BeforeAfterSlider } from './BeforeAfterSlider';
import { CameraGarmentScannerOverlay } from './CameraGarmentScannerOverlay';
import { CompactCompareBar, type SavedTryOnLook } from './CompactCompareBar';
import { LiveVideoMirrorSlot } from './LiveVideoMirrorSlot';
import {
  cleanAndNormalizeCustomGarmentImage,
  extractDroppedOrPastedImageSource,
  isCustomGarmentProductId,
} from './lib/outfitCollage';
import { MirrorGarmentDropZone } from './MirrorGarmentDropZone';
import { OpticalBlurVeil } from './OpticalBlurVeil';
import { PhotoUploadGate } from './PhotoUploadGate';
import { SmartMirrorCamera } from './SmartMirrorCamera';
import styles from './tryon-modal.module.css';
import {
  LIGHTING_PRESET_CSS_FILTER,
  attachTryVibeGarmentDragData,
  computeTryOnCacheKey,
  inspectTryOnVision,
  mapMultiLayerScanToGarmentPayloads,
  parseTryVibeGarmentDragData,
  pipMirrorStore,
  prepareVisionDataUrlFromCustomInput,
  prepareVisionDataUrlFromImageSource,
  requestOfflineMotionReel,
  scanMultiLayerGarmentSet,
  sessionPersonStore,
  synthesizeTryOn,
  type GarmentSleeveStyle,
  type LightingPresetId,
  type MotionReelClothType,
  type MotionReelPreset,
  type MotionReelResponse,
  type NormalizedGarmentBounds,
  type SessionPersonFrame,
  type SessionPersonStoreChangeReason,
  type TryOnDragGarmentPayload,
  type TryOnGarmentSlot,
  type TryOnSynthesisGarmentInput,
  type TryOnSynthesisResult,
} from './vton';
import {
  BFF_OFFLINE_BADGE,
  BFF_OFFLINE_GUIDANCE,
  GENERATIVE_VTON_BADGE,
  INSTANT_CACHE_BADGE,
  LOCAL_WORKER_OFFLINE_BADGE,
  LOCAL_WORKER_OFFLINE_GUIDANCE,
  TryOnSynthesisError,
  classifyTryOnSynthesisError,
  fetchTryOnCapabilities,
  getCachedTryOnCapabilities,
  getTryOnBffReachability,
  isAbortError,
  isNetworkUnreachableError,
  markTryOnBffReachability,
  resolveProviderBadge,
  resolveTryOnErrorStatusBadge,
  resolveTryOnJobMaxWaitMs,
  shouldRenderTryOnErrorGuidance,
  type ClassifiedTryOnSynthesisError,
  type StorefrontTryOnCapabilities,
  type TryOnBffReachability,
} from './vton/tryOnSynthesisClient';
import type {
  NormalizedPoseLandmark,
  TryOnSynthesisMode,
  TryOnSynthesisProgress,
} from './vton/types';

export type { TryOnGarmentRef };

export interface VirtualTryOnModalProps {
  open: boolean;
  onClose?: () => void;
  onMinimizeToPip?: () => void;
  initialMode?: TryOnMode;
  initialUpper?: TryOnGarmentRef | ProductSpuDto | null;
  initialLower?: TryOnGarmentRef | ProductSpuDto | null;
  initialOnePiece?: TryOnGarmentRef | ProductSpuDto | null;
  initialOuterwear?: TryOnGarmentRef | ProductSpuDto | null;
  lineContext?: TryOnLineContext | null;
  products: ProductSpuDto[];
  onAddedToBag?: (cart?: CartDto) => void;
  embedded?: boolean;
}

type TryOnEngineMode = 'ar_mirror' | 'server_vton' | 'live_webrtc';
type InputTabId = 'camera' | 'upload';
type WardrobeSourceTab = 'cart' | 'studio' | 'catalog';

interface TryOnQuotaSnapshot {
  remainingQuota: number;
  dailyLimit: number;
  usedToday?: number;
  ipRemaining?: number;
  ipLimit?: number;
  backend?: string;
}

interface ServerPosePoint {
  x: number;
  y: number;
  visibility?: number;
}

interface IndexedPoseLandmark {
  index: number;
  x: number;
  y: number;
  z: number;
  visibility: number;
}

interface ExtendedServerPoseLandmarks extends TryOnPoseLandmarks {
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

interface ServerVtonPortraitDraft {
  label: string;
  previewDataUrl: string;
  bytes: Uint8Array;
  contentType: 'image/jpeg' | 'image/png' | 'image/webp';
  sha256Hash: string;
  fileHeaderBase64: string;
  source: TryOnSource;
  poseLandmarks?: ExtendedServerPoseLandmarks | null;
  rawPoseLandmarks?: NormalizedPoseLandmark[] | null;
  uploadedTempImageId?: string;
  uploadedObjectKey?: string;
  uploadedPurgeAtMs?: number;
}

interface ServerVtonSessionResult {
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

interface ServerVtonErrorBanner {
  code: string;
  message: string;
  quotaRefunded: boolean;
  remainingQuota: number | null;
}

type SynthesisErrorState = ClassifiedTryOnSynthesisError;

const MAX_SERVER_VTON_BYTES = 10 * 1024 * 1024;
const SERVER_VTON_POLL_INTERVAL_MS = 1200;
const SERVER_VTON_DEFAULT_TTL_SEC = 900;

function detectImageMimeFromBytes(
  bytes: Uint8Array,
): 'image/jpeg' | 'image/png' | 'image/webp' | null {
  if (bytes.length < 12) return null;
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, Math.min(bytes.length, i + chunkSize));
    binary += String.fromCharCode(...chunk);
  }
  return typeof btoa === 'function' ? btoa(binary) : '';
}

function dataUrlToUint8Array(dataUrl: string): Uint8Array | null {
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

async function computeSha256HexFromBytes(bytes: Uint8Array): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    const copied = new Uint8Array(bytes.byteLength);
    copied.set(bytes);
    const digest = await crypto.subtle.digest('SHA-256', copied.buffer);
    return Array.from(new Uint8Array(digest), (b) =>
      b.toString(16).padStart(2, '0'),
    ).join('');
  }
  let h1 = 0x811c9dc5;
  let h2 = 0xdeadbeef;
  const step = Math.max(1, Math.floor(bytes.length / 4096));
  for (let i = 0; i < bytes.length; i += step) {
    const ch = bytes[i] ?? 0;
    h1 = Math.imul(h1 ^ ch, 0x01000193);
    h2 = Math.imul(h2 ^ ch, 2654435761);
  }
  const chunk = `${(h1 >>> 0).toString(16).padStart(8, '0')}${(h2 >>> 0)
    .toString(16)
    .padStart(8, '0')}`;
  return (chunk + chunk + chunk + chunk).slice(0, 64);
}

function serializeFullPoseLandmarks(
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

function toServerPoseLandmarks(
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

function resolveServerRealtimeUrl(): string {
  if (typeof window === 'undefined') {
    return '/realtime';
  }
  const explicit = process.env.NEXT_PUBLIC_REALTIME_URL?.trim();
  if (explicit) {
    return `${explicit.replace(/\/+$/, '')}/realtime`;
  }
  const { protocol, hostname, port } = window.location;
  if (port === '3000' && (hostname === '127.0.0.1' || hostname === 'localhost')) {
    return `${protocol}//${hostname}:4000/realtime`;
  }
  return '/realtime';
}

function parseExpiryToMs(iso: string | null | undefined): number {
  if (iso) {
    const parsed = Date.parse(iso);
    if (Number.isFinite(parsed) && parsed > Date.now()) {
      return parsed;
    }
  }
  return Date.now() + SERVER_VTON_DEFAULT_TTL_SEC * 1000;
}

function formatMmSsCountdown(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function readStringField(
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

function readNumberField(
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

interface SlotSelection {
  productId: string;
  variantIdx: number;
}

type ActiveSlots = Partial<Record<TryOnGarmentSlot, SlotSelection>>;

interface ActiveGarmentSpec {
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

const GUEST_STORAGE_KEY = 'atelier_guest_session_id';
const CANONICAL_SIZES = ['XS', 'S', 'M', 'L', 'XL'] as const;
const MAX_SAVED_LOOKS = 3;

const SLOT_ORDER: readonly TryOnGarmentSlot[] = [
  'upper',
  'lower',
  'onePiece',
  'outerwear',
];

const SLOT_LABELS: Record<TryOnGarmentSlot, string> = {
  upper: 'Áo',
  lower: 'Quần/Váy',
  onePiece: 'Đầm',
  outerwear: 'Áo khoác',
};

const FIT_BADGE_LABELS: Record<string, string> = {
  SLIM: 'SLIM',
  REGULAR: 'REGULAR',
  RELAXED: 'RELAXED',
  OVERSIZE: 'RELAXED',
};

const BODY_FIT_PREF_VN: Record<BodyProfileFitPreference, string> = {
  SNUG: 'Ôm vừa',
  TRUE_TO_SIZE: 'Chuẩn phom',
  RELAXED: 'Thoải mái',
};

const INPUT_TABS: ReadonlyArray<{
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

const CATEGORY_FILTER_OPTIONS: ReadonlyArray<{
  id: 'ALL' | TryOnGarmentSlot;
  label: string;
}> = [
  { id: 'ALL', label: 'Tất cả' },
  { id: 'upper', label: 'Áo' },
  { id: 'lower', label: 'Quần / Váy' },
  { id: 'onePiece', label: 'Đầm' },
  { id: 'outerwear', label: 'Áo khoác' },
];

const MOTION_REEL_PRESETS: ReadonlyArray<{
  id: MotionReelPreset;
  label: string;
  testId: string;
}> = [
  {
    id: 'editorial_sway',
    label: 'Lụa bay nhẹ',
    testId: 'tryon-motion-preset-editorial-sway',
  },
  {
    id: 'runway_zoom',
    label: 'Runway 2.5D',
    testId: 'tryon-motion-preset-runway-zoom',
  },
  {
    id: 'gentle_breeze',
    label: 'Gió nhẹ',
    testId: 'tryon-motion-preset-gentle-breeze',
  },
];

function resolveMotionReelClothType(
  focusedSpec: ActiveGarmentSpec | null | undefined,
  activeSpecs: ReadonlyArray<ActiveGarmentSpec>,
): MotionReelClothType {
  const target = focusedSpec ?? activeSpecs[0];
  if (!target) return 'upper';
  const text =
    `${target.product.categorySlug ?? ''} ${target.product.categoryName ?? ''} ${target.slug} ${target.name}`.toLowerCase();
  if (text.includes('ao-dai') || text.includes('áo dài')) {
    return 'ao_dai';
  }
  if (
    target.slot === 'onePiece' ||
    target.product.tryonGarmentCategory === TryOnGarmentCategory.OVERALL
  ) {
    return 'overall';
  }
  if (target.slot === 'outerwear') {
    return 'outerwear';
  }
  if (
    target.slot === 'lower' ||
    target.product.tryonGarmentCategory === TryOnGarmentCategory.LOWER
  ) {
    return 'lower';
  }
  return 'upper';
}

function getGuestHeader(): Record<string, string> {
  if (typeof window === 'undefined') return {};
  try {
    let guestId = window.localStorage.getItem(GUEST_STORAGE_KEY);
    if (!guestId) {
      guestId =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
          ? `guest-${crypto.randomUUID()}`
          : `guest-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      window.localStorage.setItem(GUEST_STORAGE_KEY, guestId);
    }
    return { [HTTP_HEADERS.GUEST_SESSION_ID]: guestId };
  } catch {
    return {};
  }
}

function isAccessoryProduct(product: ProductSpuDto): boolean {
  const text =
    `${product.categorySlug ?? ''} ${product.categoryName ?? ''} ${product.slug} ${product.name}`.toLowerCase();
  return (
    text.includes('phu-kien') ||
    text.includes('phụ kiện') ||
    text.includes('clutch') ||
    text.includes('vi-cam-tay') ||
    text.includes('ví cầm tay') ||
    text.includes('khan-lua') ||
    text.includes('khăn') ||
    text.includes('that-lung') ||
    text.includes('thắt lưng') ||
    text.includes('tui-') ||
    text.includes('accessory')
  );
}

function inferGarmentSlot(product: ProductSpuDto): TryOnGarmentSlot {
  const text =
    `${product.categorySlug ?? ''} ${product.categoryName ?? ''} ${product.slug} ${product.name}`.toLowerCase();

  if (
    product.tryonGarmentCategory === TryOnGarmentCategory.OVERALL ||
    text.includes('dam-') ||
    text.includes('đầm') ||
    text.includes('vay-lien') ||
    text.includes('ao-dai') ||
    text.includes('áo dài')
  ) {
    return 'onePiece';
  }

  if (
    product.tryonGarmentCategory === TryOnGarmentCategory.LOWER ||
    text.includes('quan-') ||
    text.includes('quần') ||
    text.includes('chan-vay') ||
    text.includes('chân váy') ||
    text.includes('culottes')
  ) {
    return 'lower';
  }

  if (
    text.includes('ao-khoac') ||
    text.includes('áo khoác') ||
    text.includes('ao-blazer') ||
    text.includes('blazer') ||
    text.includes('trench') ||
    text.includes('tweed') ||
    text.includes('cardigan') ||
    text.includes('mang-to') ||
    text.includes('măng tô')
  ) {
    return 'outerwear';
  }

  return 'upper';
}

function mapSlotToOutfitSlot(slot: TryOnGarmentSlot): OutfitSlot {
  if (slot === 'lower') return OutfitSlot.BOTTOM;
  if (slot === 'onePiece') return OutfitSlot.ONE_PIECE;
  if (slot === 'outerwear') return OutfitSlot.OUTERWEAR;
  return OutfitSlot.TOP;
}

function resolveProductFromRef(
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

function resolveVariantIdxFromRef(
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

function serializeGarmentRef(
  ref: TryOnGarmentRef | ProductSpuDto | null | undefined,
): string {
  if (!ref) return '';
  if ('id' in ref && 'variants' in ref) {
    return `spu:${ref.id}:${ref.slug}`;
  }
  return `ref:${ref.productId ?? ''}:${ref.slug ?? ''}:${ref.variantId ?? ''}:${ref.skuId ?? ''}`;
}

function isSameActiveSlots(a: ActiveSlots, b: ActiveSlots): boolean {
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

function synthesizeProductFromCartItem(item: CartItemDto): ProductSpuDto {
  const slot = item.slot;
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
          ? 'quan-chan-vay'
          : slot === OutfitSlot.ONE_PIECE
            ? 'dam-du-tiec'
            : 'ao-so-mi',
    categoryName: 'Trong giỏ hàng',
    slug: item.slug,
    name: item.productName,
    subtitle: `${item.colorName} · Size ${item.sizeCode}`,
    brandName: 'TryVibe Atelier',
    description: item.productName,
    fabricComposition: 'Chất liệu Atelier cao cấp',
    fitType: FitType.REGULAR,
    stretchLevel: StretchLevel.LIGHT,
    fabricWeight: '210gsm',
    gender: Gender.WOMEN,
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
        colorHex: item.colorHex || '#EBD9B4',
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
              : SizeCode.M) as SizeCode,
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

function synthesizeCustomGarmentProduct(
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
          ? 'quan-chan-vay'
          : slot === 'onePiece'
            ? 'dam-du-tiec'
            : 'ao-so-mi',
    categoryName: 'Ảnh trang phục tùy chọn',
    slug,
    name: payload.name,
    subtitle: 'Ảnh trang phục bên ngoài · Đã chuẩn hóa Studio',
    brandName: 'TryVibe Custom Mirror',
    description: payload.name,
    fabricComposition: 'Ảnh tham chiếu trực tiếp',
    fitType: FitType.REGULAR,
    stretchLevel: StretchLevel.LIGHT,
    fabricWeight: '200gsm',
    gender: Gender.WOMEN,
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
        colorHex: payload.colorHex ?? '#EBCF8F',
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

function hasDistinctExternalStaticVtonEngine(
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

function buildActiveGarmentSpec(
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
    colorHex: variant?.colorHex ?? '#EBD9B4',
    garmentImageUrl,
    priceVnd: sku?.salePriceVnd ?? sku?.basePriceVnd ?? product.minPriceVnd,
  };
}

function formatProviderBadge(result: TryOnSynthesisResult | null): string {
  if (!result) return GENERATIVE_VTON_BADGE;
  return resolveProviderBadge(
    result.provider,
    result.providerBadge,
    result.cacheHit,
  );
}

interface CapabilitiesBadgeInfo {
  isHealthy: boolean;
  label: string;
  workerStatusDetail: string;
}

function resolveCapabilitiesBadgeInfo(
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
    return {
      isHealthy: true,
      label: 'Thử Ảnh Chuẩn HD · Sẵn sàng',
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

function classifySynthesisError(err: unknown): SynthesisErrorState {
  return classifyTryOnSynthesisError(err);
}

function resolveGarmentCategoryForSpec(
  spec: ActiveGarmentSpec,
): TryOnGarmentCategory {
  if (
    spec.slot === 'onePiece' ||
    spec.product.tryonGarmentCategory === TryOnGarmentCategory.OVERALL
  ) {
    return TryOnGarmentCategory.OVERALL;
  }
  if (
    spec.slot === 'lower' ||
    spec.product.tryonGarmentCategory === TryOnGarmentCategory.LOWER
  ) {
    return TryOnGarmentCategory.LOWER;
  }
  return TryOnGarmentCategory.UPPER;
}

function buildSynthesisVisionHints(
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

function waitWithSignalTimeout<T>(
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

export function VirtualTryOnModal({
  open,
  onClose,
  onMinimizeToPip,
  initialMode,
  initialUpper,
  initialLower,
  initialOnePiece,
  initialOuterwear,
  lineContext = null,
  products,
  onAddedToBag,
  embedded = false,
}: VirtualTryOnModalProps) {
  const isActive = open || Boolean(embedded);

  // Strict GPU & Scroll Protection while studio is active
  useMotionState();
  useCameraGpuGuard(isActive);
  useScrollLock(isActive);

  // Client portal mount guard
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    setMounted(true);
  }, []);

  // Embedded `/thu-do-ai` QuickBagDrawer z-index handshake (`#order.on` has z-85)
  const [quickBagDrawerOpen, setQuickBagDrawerOpen] = useState(false);
  useEffect(() => {
    if (!embedded || typeof document === 'undefined') {
      setQuickBagDrawerOpen(false);
      return undefined;
    }

    const syncDrawerState = () => {
      const drawer = document.getElementById('order');
      setQuickBagDrawerOpen(Boolean(drawer?.classList.contains('on')));
    };

    syncDrawerState();

    const observer = new MutationObserver(syncDrawerState);
    const drawer = document.getElementById('order');
    if (drawer) {
      observer.observe(drawer, {
        attributes: true,
        attributeFilter: ['class'],
      });
    } else {
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['class'],
      });
    }

    return () => {
      observer.disconnect();
    };
  }, [embedded]);

  // Ensure `document.body.dataset.cameraActive` cleans up cleanly on unmount/close
  useEffect(() => {
    if (typeof document === 'undefined' || !document.body) return undefined;
    if (isActive) {
      applyCameraActiveState(true);
      document.body.dataset.cameraActive = 'true';
    } else {
      applyCameraActiveState(false);
      delete document.body.dataset.cameraActive;
    }
    return () => {
      if (typeof document !== 'undefined' && document.body) {
        applyCameraActiveState(false);
        delete document.body.dataset.cameraActive;
      }
    };
  }, [isActive]);

  // Product Line Full-Line Try-On context state & auto-enrichment
  const [lineFilterDismissed, setLineFilterDismissed] = useState(false);
  const [lineFetchedProducts, setLineFetchedProducts] = useState<ProductSpuDto[]>([]);

  const lineContextKey = lineContext
    ? `${lineContext.productLineId}:${lineContext.productLineSlug ?? ''}:${lineContext.brandSlug ?? ''}:${(lineContext.lineProductIds ?? []).join(',')}`
    : '';

  useEffect(() => {
    if (!isActive || !lineContext) {
      setLineFilterDismissed(false);
      if (!lineContext) {
        setLineFetchedProducts([]);
      }
      return;
    }
    setLineFilterDismissed(false);
    setWardrobeSource('catalog');
    setSlotFilter('ALL');
  }, [isActive, lineContext, lineContextKey]);

  useEffect(() => {
    if (
      !isActive ||
      !lineContext ||
      !lineContext.brandSlug ||
      !lineContext.productLineSlug
    ) {
      return undefined;
    }

    const existingIds = new Set(products.map((p) => p.id));
    const expectedIds = (lineContext.lineProductIds ?? []).filter(
      (id) => id.trim().length > 0,
    );
    const allAlreadyLoaded =
      expectedIds.length > 0 && expectedIds.every((id) => existingIds.has(id));
    if (allAlreadyLoaded) {
      return undefined;
    }

    let cancelled = false;
    void apiFetch<StorefrontBrandLineDetailDto>(
      `/bff/v1/storefront/brands/${encodeURIComponent(lineContext.brandSlug)}/lines/${encodeURIComponent(lineContext.productLineSlug)}`,
      {
        skipAuthRefresh: true,
        timeoutMs: 4000,
      },
    ).then((res) => {
      if (cancelled || !res.ok || !res.data) return;
      const incoming = [
        ...(Array.isArray(res.data.tryonProducts) ? res.data.tryonProducts : []),
        ...(Array.isArray(res.data.products) ? res.data.products : []),
      ];
      if (incoming.length === 0) return;
      const deduped: ProductSpuDto[] = [];
      const seen = new Set<string>();
      for (const item of incoming) {
        if (!item?.id || seen.has(item.id)) continue;
        seen.add(item.id);
        deduped.push(item);
      }
      setLineFetchedProducts(deduped);
    });

    return () => {
      cancelled = true;
    };
  }, [isActive, lineContext, lineContextKey, products]);

  // Live catalog products + Product Line enrichment
  const allProducts = useMemo(() => {
    const merged: ProductSpuDto[] = [];
    const seen = new Set<string>();
    for (const p of lineFetchedProducts) {
      if (p?.id && !seen.has(p.id)) {
        seen.add(p.id);
        merged.push(p);
      }
    }
    for (const p of products) {
      if (p?.id && !seen.has(p.id)) {
        seen.add(p.id);
        merged.push(p);
      }
    }
    const wearable = merged.filter(
      (p) =>
        !isAccessoryProduct(p) &&
        p.tryonGarmentCategory !== TryOnGarmentCategory.NONE,
    );
    return wearable.length > 0 ? wearable : merged;
  }, [lineFetchedProducts, products]);

  const lineProductIdOrder = useMemo(() => {
    const ids: string[] = [];
    const seen = new Set<string>();
    for (const rawId of lineContext?.lineProductIds ?? []) {
      const clean = rawId.trim();
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        ids.push(clean);
      }
    }
    for (const prod of lineFetchedProducts) {
      if (prod.id && !seen.has(prod.id)) {
        seen.add(prod.id);
        ids.push(prod.id);
      }
    }
    return ids;
  }, [lineContext?.lineProductIds, lineFetchedProducts]);

  const lineIdRankMap = useMemo(
    () => new Map(lineProductIdOrder.map((id, idx) => [id, idx])),
    [lineProductIdOrder],
  );

  const lineScopedProducts = useMemo(() => {
    if (!lineContext) return [] as ProductSpuDto[];
    const matched = allProducts.filter(
      (p) =>
        lineIdRankMap.has(p.id) ||
        (Boolean(lineContext.productLineId) &&
          p.productLineId === lineContext.productLineId) ||
        (Boolean(lineContext.productLineSlug) &&
          p.productLineSlug === lineContext.productLineSlug),
    );
    return matched.sort((a, b) => {
      const ra = lineIdRankMap.get(a.id) ?? Number.MAX_SAFE_INTEGER;
      const rb = lineIdRankMap.get(b.id) ?? Number.MAX_SAFE_INTEGER;
      if (ra !== rb) return ra - rb;
      return Number(b.isTryonEnabled) - Number(a.isTryonEnabled);
    });
  }, [allProducts, lineContext, lineIdRankMap]);

  const isLineFilterActive = Boolean(
    lineContext && !lineFilterDismissed && lineScopedProducts.length > 0,
  );

  const orderedCatalogProducts = useMemo(() => {
    if (lineScopedProducts.length === 0) return allProducts;
    const scopedIds = new Set(lineScopedProducts.map((p) => p.id));
    return [
      ...lineScopedProducts,
      ...allProducts.filter((p) => !scopedIds.has(p.id)),
    ];
  }, [allProducts, lineScopedProducts]);

  const productById = useMemo(() => {
    const map = new Map<string, ProductSpuDto>();
    for (const p of allProducts) {
      map.set(p.id, p);
    }
    return map;
  }, [allProducts]);

  // Engine Mode Switch: Default to Generative Static HD (`ar_mirror` · 0đ RTX 3050 Ti)
  // unless expanding from an active Cloud WebRTC Live Video PiP session.
  const [engineMode, setEngineMode] = useState<TryOnEngineMode>(() => {
    const pipSnap = pipMirrorStore.getSnapshot();
    if (pipSnap.mode === 'live_webrtc') {
      return 'live_webrtc';
    }
    return 'ar_mirror';
  });
  const [modalScannerOpen, setModalScannerOpen] = useState(false);
  const [customGarmentMetaMap, setCustomGarmentMetaMap] = useState<
    Record<
      string,
      {
        garmentRgbaDataUrl?: string;
        garmentStudioDataUrl?: string;
        sleeveStyle?: GarmentSleeveStyle;
        garmentBounds?: NormalizedGarmentBounds;
      }
    >
  >({});
  const userPickedEngineRef = useRef(false);

  // Live Zero-Trust Generative VTON Capabilities (`GET /bff/v1/storefront/tryon/capabilities`)
  const [capabilities, setCapabilities] =
    useState<StorefrontTryOnCapabilities | null>(() =>
      getCachedTryOnCapabilities(),
    );
  const [bffReachability, setBffReachability] =
    useState<TryOnBffReachability>(() => getTryOnBffReachability());

  // Server VTON (:4009) State: Explicit 15-min Privacy Consent, Quota, Presigned Upload, Socket.io + Polling
  const [serverQuota, setServerQuota] = useState<TryOnQuotaSnapshot | null>(null);
  const [serverQuotaLoading, setServerQuotaLoading] = useState(false);
  const [privacyConsent, setPrivacyConsent] = useState(false);
  const serverPrivacyConsent = privacyConsent;
  const setServerPrivacyConsent = setPrivacyConsent;
  const [serverPortrait, setServerPortrait] =
    useState<ServerVtonPortraitDraft | null>(null);
  const [serverFileError, setServerFileError] = useState<string | null>(null);
  const [serverRunning, setServerRunning] = useState(false);
  const [serverProgress, setServerProgress] =
    useState<TryOnSynthesisProgress | null>(null);
  const [serverResult, setServerResult] =
    useState<ServerVtonSessionResult | null>(null);
  const [serverErrorBanner, setServerErrorBanner] =
    useState<ServerVtonErrorBanner | null>(null);
  const [serverPurgeSeconds, setServerPurgeSeconds] = useState<number>(
    SERVER_VTON_DEFAULT_TTL_SEC,
  );
  const [serverPurgedNotice, setServerPurgedNotice] = useState(false);
  const serverFileInputRef = useRef<HTMLInputElement | null>(null);
  const serverAbortRef = useRef<AbortController | null>(null);
  const serverSocketRef = useRef<Socket | null>(null);
  const serverPollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // Input Mode & Locked Session Person Frame ("Chụp 1 Lần — Mặc Thử Cả Tủ Đồ")
  const [inputTab, setInputTab] = useState<InputTabId>('camera');
  const [personFrame, setPersonFrame] = useState<SessionPersonFrame | null>(null);
  const personFrameRef = useRef<SessionPersonFrame | null>(null);
  personFrameRef.current = personFrame;
  const [remainingSeconds, setRemainingSeconds] = useState<number>(900);
  const [lightingPreset, setLightingPreset] =
    useState<LightingPresetId>('atelier');

  // Synthesis pipeline state
  const [synthesizing, setSynthesizing] = useState(false);
  const [scanStepIndex, setScanStepIndex] = useState(0);
  const [synthesisProgress, setSynthesisProgress] =
    useState<TryOnSynthesisProgress | null>(null);
  const [synthesisError, setSynthesisError] =
    useState<SynthesisErrorState | null>(null);
  const [synthesisResult, setSynthesisResult] =
    useState<TryOnSynthesisResult | null>(null);
  const [synthesisRetryNonce, setSynthesisRetryNonce] = useState(0);
  const [stageDragOver, setStageDragOver] = useState(false);
  const synthesisReqIdRef = useRef(0);
  const activeAbortControllerRef = useRef<AbortController | null>(null);

  // Qwen3.5-VL Multimodal Vision State (Portrait Preflight, Custom Garment Tag, Multi-Layer Set, AI Stylist Critique)
  const [portraitVisionLoading, setPortraitVisionLoading] = useState(false);
  const [portraitVisionResult, setPortraitVisionResult] =
    useState<TryOnVisionInspectResponse | null>(null);
  const [portraitVisionDismissed, setPortraitVisionDismissed] = useState(false);
  const portraitVisionAbortRef = useRef<AbortController | null>(null);
  const portraitVisionResultRef = useRef<TryOnVisionInspectResponse | null>(null);
  portraitVisionResultRef.current = portraitVisionResult;
  const portraitVisionPromiseRef = useRef<{
    key: string;
    promise: Promise<TryOnVisionInspectResponse | null>;
    settled: boolean;
  } | null>(null);

  const [garmentVisionLoading, setGarmentVisionLoading] = useState(false);
  const [garmentVisionResult, setGarmentVisionResult] =
    useState<TryOnVisionInspectResponse | null>(null);
  const [garmentVisionDismissed, setGarmentVisionDismissed] = useState(false);
  const garmentVisionAbortRef = useRef<AbortController | null>(null);
  const garmentVisionResultRef = useRef<TryOnVisionInspectResponse | null>(null);
  garmentVisionResultRef.current = garmentVisionResult;
  const garmentVisionPromiseRef = useRef<Promise<TryOnVisionInspectResponse | null> | null>(
    null,
  );
  const [multiLayerVisionNotice, setMultiLayerVisionNotice] = useState<{
    layerCount: number;
    labels: string[];
    aiProvider?: 'ollama_vision' | 'heuristic_fallback';
  } | null>(null);

  const [stylistVisionLoading, setStylistVisionLoading] = useState(false);
  const [stylistVisionResult, setStylistVisionResult] =
    useState<TryOnVisionInspectResponse | null>(null);
  const [stylistVisionOpen, setStylistVisionOpen] = useState(false);
  const stylistVisionAbortRef = useRef<AbortController | null>(null);

  // Stage 2A Offline 2.5D & Stage 2B Cloud Neural I2V Motion State (Zero-PII RAM-only)
  const [motionPreset, setMotionPreset] =
    useState<MotionReelPreset>('editorial_sway');
  const [motionEngineMode, setMotionEngineMode] = useState<
    'offline_2_5d' | 'cloud_i2v'
  >('offline_2_5d');
  const [motionReel, setMotionReel] = useState<MotionReelResponse | null>(null);
  const [motionReelLoading, setMotionReelLoading] = useState(false);
  const [motionReelError, setMotionReelError] = useState<string | null>(null);
  const [motionViewMode, setMotionViewMode] = useState<'still' | 'motion'>(
    'still',
  );
  const motionReelAbortRef = useRef<AbortController | null>(null);

  const clearMotionReelState = useCallback(() => {
    if (motionReelAbortRef.current) {
      motionReelAbortRef.current.abort();
      motionReelAbortRef.current = null;
    }
    setMotionReelLoading(false);
    setMotionReelError(null);
    setMotionReel(null);
    setMotionViewMode('still');
  }, []);

  // Wardrobe & Garment Selection State
  const [tryOnMode, setTryOnMode] = useState<TryOnMode>(
    initialMode ??
      (initialUpper && (initialLower || initialOuterwear)
        ? TryOnMode.MIX_MATCH_OUTFIT
        : TryOnMode.SINGLE),
  );
  const [activeSlots, setActiveSlots] = useState<ActiveSlots>({});
  const [focusedSlot, setFocusedSlot] = useState<TryOnGarmentSlot>('upper');
  const [wardrobeSource, setWardrobeSource] =
    useState<WardrobeSourceTab>('catalog');
  const [slotFilter, setSlotFilter] = useState<'ALL' | TryOnGarmentSlot>('ALL');
  const [customGarmentProducts, setCustomGarmentProducts] = useState<
    ProductSpuDto[]
  >([]);
  const customGarmentProductsRef = useRef(customGarmentProducts);
  customGarmentProductsRef.current = customGarmentProducts;
  const stageCustomGarmentInputRef = useRef<HTMLInputElement | null>(null);

  // Hydrated Cart & Active Studio Outfit Snapshots
  const [cartSnapshot, setCartSnapshot] = useState<CartDto | null>(null);
  const [studioSnapshot, setStudioSnapshot] =
    useState<ActiveStudioOutfitSnapshot | null>(null);

  // Honest Body Profile (`atelier_body_profile_v1`) & Live Size Recommendation
  const [bodyProfile, setBodyProfile] = useState<SharedBodyProfileV1 | null>(
    null,
  );
  const [sizeRecommendation, setSizeRecommendation] =
    useState<ExtendedSizeRecommendResponse | null>(null);
  const [sizeRecLoading, setSizeRecLoading] = useState(false);
  const [selectedSizeCode, setSelectedSizeCode] = useState<string>('M');
  const [showMeasureEditor, setShowMeasureEditor] = useState(false);
  const [showFitVisualizer, setShowFitVisualizer] = useState(false);
  const [editShowOptional3, setEditShowOptional3] = useState(false);
  const [editHeightCm, setEditHeightCm] = useState(163);
  const [editWeightKg, setEditWeightKg] = useState(52);
  const [editBustCm, setEditBustCm] = useState('');
  const [editWaistCm, setEditWaistCm] = useState('');
  const [editHipCm, setEditHipCm] = useState('');
  const [editFitPref, setEditFitPref] =
    useState<BodyProfileFitPreference>('TRUE_TO_SIZE');

  // Compact Left-Bottom Saved Looks Comparison Bar (Max 3 — synced RAM-only with pipMirrorStore, 15-min TTL)
  const [savedLooks, setSavedLooks] = useState<SavedTryOnLook[]>(() =>
    pipMirrorStore.getSnapshot().savedLooks,
  );
  const [viewingSavedLook, setViewingSavedLook] =
    useState<SavedTryOnLook | null>(null);

  useEffect(() => {
    setSavedLooks(pipMirrorStore.getSnapshot().savedLooks);
    return pipMirrorStore.subscribe((nextSnap) => {
      setSavedLooks(nextSnap.savedLooks);
      setViewingSavedLook((curr) =>
        curr && !nextSnap.savedLooks.some((item) => item.id === curr.id)
          ? null
          : curr,
      );
    });
  }, []);

  // Checkout Conversion CTA state
  const [addingToCart, setAddingToCart] = useState(false);
  const [cartNotice, setCartNotice] = useState<string | null>(null);

  const cleanupServerVtonTransport = useCallback(() => {
    if (serverPollTimerRef.current !== null) {
      clearInterval(serverPollTimerRef.current);
      serverPollTimerRef.current = null;
    }
    if (serverSocketRef.current) {
      try {
        serverSocketRef.current.removeAllListeners();
        serverSocketRef.current.disconnect();
      } catch {
        // Ignore disconnect errors
      }
      serverSocketRef.current = null;
    }
    if (serverAbortRef.current) {
      serverAbortRef.current.abort();
      serverAbortRef.current = null;
    }
  }, []);

  const fetchServerVtonQuota = useCallback(async (force = false) => {
    if (!force && getTryOnBffReachability() === 'offline') {
      setBffReachability('offline');
      setServerQuotaLoading(false);
      return;
    }
    setServerQuotaLoading(true);
    const res = await apiFetch<TryOnQuotaSnapshot>(
      '/bff/v1/storefront/tryon/quota',
      {
        headers: getGuestHeader(),
        skipAuthRefresh: true,
        timeoutMs: 4500,
      },
    );
    if (res.ok && res.data && typeof res.data.remainingQuota === 'number') {
      markTryOnBffReachability('online');
      setBffReachability('online');
      setServerQuota(res.data);
    } else if (
      isNetworkUnreachableError(
        res.status,
        res.error?.code,
        res.error?.message,
      )
    ) {
      markTryOnBffReachability('offline');
      setBffReachability('offline');
    }
    setServerQuotaLoading(false);
  }, []);

  // Hydrate Zero-Trust Generative VTON capabilities & daily free quota once on modal open
  // (Avoids re-fetching on engineMode switch or firing redundant `/quota` calls when BFF is down)
  useEffect(() => {
    if (!isActive) return;
    let cancelled = false;
    void fetchTryOnCapabilities(getGuestHeader()).then((caps) => {
      if (cancelled) return;
      const reachability = getTryOnBffReachability();
      setCapabilities(caps);
      setBffReachability(reachability);
      // Flip default UX to Live Video Mirror First whenever stream VTON is available
      if (
        !userPickedEngineRef.current &&
        caps.streamVtonAvailable === true
      ) {
        setEngineMode('live_webrtc');
      }
      if (reachability !== 'offline') {
        void fetchServerVtonQuota(true);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [isActive, fetchServerVtonQuota]);

  // Clear session frame, revoke session consent & abort any in-flight synthesis when studio closes
  // (Preserve sessionPersonStore when user minimized cleanly into FloatingTryOnPiP!)
  useEffect(() => {
    if (!isActive) {
      userPickedEngineRef.current = false;
      const pipActive = pipMirrorStore.getSnapshot().isMinimized;
      if (activeAbortControllerRef.current) {
        activeAbortControllerRef.current.abort();
        activeAbortControllerRef.current = null;
      }
      if (portraitVisionAbortRef.current) {
        portraitVisionAbortRef.current.abort();
        portraitVisionAbortRef.current = null;
      }
      if (garmentVisionAbortRef.current) {
        garmentVisionAbortRef.current.abort();
        garmentVisionAbortRef.current = null;
      }
      if (stylistVisionAbortRef.current) {
        stylistVisionAbortRef.current.abort();
        stylistVisionAbortRef.current = null;
      }
      clearMotionReelState();
      cleanupServerVtonTransport();
      if (!pipActive) {
        sessionPersonStore.clearFrame(true);
        setPrivacyConsent(false);
        setPersonFrame(null);
        setCustomGarmentProducts([]);
      }
      setPortraitVisionLoading(false);
      setPortraitVisionResult(null);
      setPortraitVisionDismissed(false);
      portraitVisionPromiseRef.current = null;
      setGarmentVisionLoading(false);
      setGarmentVisionResult(null);
      setGarmentVisionDismissed(false);
      garmentVisionPromiseRef.current = null;
      setMultiLayerVisionNotice(null);
      setStylistVisionLoading(false);
      setStylistVisionResult(null);
      setStylistVisionOpen(false);
      setSynthesizing(false);
      setSynthesisProgress(null);
      setSynthesisError(null);
      setSynthesisResult(null);
      setServerRunning(false);
      setServerProgress(null);
      setServerResult(null);
      setServerErrorBanner(null);
      setServerPortrait(null);
      setServerFileError(null);
      setServerPurgedNotice(false);
      setViewingSavedLook(null);
      setShowMeasureEditor(false);
      setShowFitVisualizer(false);
    } else {
      const liveFrame = sessionPersonStore.getFrame();
      const pipSnap = pipMirrorStore.getSnapshot();
      if (
        pipSnap.activeGarment &&
        isCustomGarmentProductId(pipSnap.activeGarment.productId) &&
        pipSnap.activeGarment.imageUrl
      ) {
        const customProd = synthesizeCustomGarmentProduct(pipSnap.activeGarment);
        setCustomGarmentProducts((prev) =>
          prev.some((p) => p.id === customProd.id)
            ? prev
            : [customProd, ...prev],
        );
      }
      if (liveFrame && liveFrame.source !== 'preset') {
        setPersonFrame((prev) => prev ?? liveFrame);
        setRemainingSeconds(sessionPersonStore.getRemainingSeconds());
        if (pipSnap.privacyConsent) {
          setPrivacyConsent(true);
        }
        if (liveFrame.source === 'upload') {
          setInputTab('upload');
        } else {
          setInputTab('camera');
        }
      }
    }
    return () => {
      cleanupServerVtonTransport();
    };
  }, [cleanupServerVtonTransport, clearMotionReelState, isActive]);

  // Live 15:00 -> 00:00 hard-purge countdown for Server VTON result
  useEffect(() => {
    if (!isActive || !serverResult) return undefined;
    const syncRemaining = () => {
      const secs = Math.max(
        0,
        Math.floor((serverResult.purgeAtMs - Date.now()) / 1000),
      );
      setServerPurgeSeconds(secs);
      if (secs <= 0) {
        setServerResult(null);
        setServerPortrait((prev) =>
          prev
            ? {
                ...prev,
                uploadedTempImageId: undefined,
                uploadedObjectKey: undefined,
                uploadedPurgeAtMs: undefined,
              }
            : null,
        );
        setServerPurgedNotice(true);
        showAtelierToast(
          'Ảnh thử đồ AI đã được tự động xóa hoàn toàn sau 15 phút bảo mật.',
          'gold',
        );
      }
    };
    syncRemaining();
    const timer = window.setInterval(syncRemaining, 1000);
    return () => window.clearInterval(timer);
  }, [isActive, serverResult]);

  // Subscribe to 15-minute auto-purge session store & countdown timer
  useEffect(() => {
    if (!isActive) return undefined;

    const currentLive = sessionPersonStore.getFrame();
    if (currentLive) {
      personFrameRef.current = currentLive;
    }

    const syncFromStore = (reason: SessionPersonStoreChangeReason) => {
      const live = sessionPersonStore.getFrame();
      if (!live) {
        const hadFrame = personFrameRef.current !== null;
        personFrameRef.current = null;
        setPersonFrame(null);
        setSynthesisResult(null);
        setRemainingSeconds(0);
        if (hadFrame && reason === 'expired') {
          showAtelierToast(
            'Ảnh phiên đã tự động xóa sau 15 phút để bảo vệ quyền riêng tư của bạn.',
            'gold',
          );
        }
      } else {
        personFrameRef.current = live;
        setRemainingSeconds(sessionPersonStore.getRemainingSeconds());
      }
    };

    const unsub = sessionPersonStore.subscribe(syncFromStore);
    const timer = window.setInterval(() => {
      const live = sessionPersonStore.getFrame();
      if (live) {
        setRemainingSeconds(sessionPersonStore.getRemainingSeconds());
      }
    }, 1000);

    return () => {
      unsub();
      window.clearInterval(timer);
    };
  }, [isActive]);

  // Hydrate shared body profile (`atelier_body_profile_v1`), studio outfit snapshot & cart on open
  useEffect(() => {
    if (!isActive) return undefined;

    const applyProfile = (saved: SharedBodyProfileV1 | null) => {
      setBodyProfile(saved);
      if (saved) {
        if (saved.recommendedSize) {
          setSelectedSizeCode(saved.recommendedSize);
        }
        setEditHeightCm(saved.heightCm);
        setEditWeightKg(saved.weightKg);
        setEditBustCm(saved.bustCm ? String(saved.bustCm) : '');
        setEditWaistCm(saved.waistCm ? String(saved.waistCm) : '');
        setEditHipCm(saved.hipCm ? String(saved.hipCm) : '');
        setEditFitPref(saved.fitPreference);
      } else {
        setSizeRecommendation(null);
        setShowFitVisualizer(false);
      }
    };

    applyProfile(loadSharedBodyProfile());

    const onProfileUpdated = (event: Event) => {
      const detail = (event as CustomEvent<SharedBodyProfileV1>).detail;
      applyProfile(detail ?? loadSharedBodyProfile());
    };
    window.addEventListener(BODY_PROFILE_UPDATED_EVENT, onProfileUpdated);

    setStudioSnapshot(loadActiveStudioOutfitSnapshot());

    let cancelled = false;
    void apiFetch<CartDto>('/bff/v1/cart', {
      headers: getGuestHeader(),
      timeoutMs: 3500,
    }).then((res) => {
      if (cancelled) return;
      if (res.ok && res.data) {
        setCartSnapshot(res.data);
      }
    });

    return () => {
      cancelled = true;
      window.removeEventListener(BODY_PROFILE_UPDATED_EVENT, onProfileUpdated);
    };
  }, [isActive]);

  // Stabilize initial garment refs so unmemoized parent object literals never reset slots or re-fire synthesis
  const initialRefsRef = useRef({
    initialUpper,
    initialLower,
    initialOnePiece,
    initialOuterwear,
  });
  initialRefsRef.current = {
    initialUpper,
    initialLower,
    initialOnePiece,
    initialOuterwear,
  };
  const initialUpperKey = serializeGarmentRef(initialUpper);
  const initialLowerKey = serializeGarmentRef(initialLower);
  const initialOnePieceKey = serializeGarmentRef(initialOnePiece);
  const initialOuterwearKey = serializeGarmentRef(initialOuterwear);

  // Synchronize initial garment selections on open / props update
  useEffect(() => {
    if (!isActive || allProducts.length === 0) return;

    const {
      initialUpper: curUpper,
      initialLower: curLower,
      initialOnePiece: curOnePiece,
      initialOuterwear: curOuterwear,
    } = initialRefsRef.current;

    const currentCustom = customGarmentProductsRef.current;
    const lookupPool =
      currentCustom.length > 0
        ? [...currentCustom, ...allProducts]
        : allProducts;

    const resolveOrSynthesizeCustom = (
      ref: TryOnGarmentRef | ProductSpuDto | null | undefined,
      fallbackSlot: TryOnGarmentSlot,
    ): ProductSpuDto | null => {
      const resolved = resolveProductFromRef(ref, lookupPool);
      if (resolved) return resolved;
      if (
        ref &&
        !('variants' in ref) &&
        ref.productId &&
        isCustomGarmentProductId(ref.productId) &&
        ref.imageUrl
      ) {
        const custom = synthesizeCustomGarmentProduct({
          productId: ref.productId,
          variantId: ref.variantId,
          slug: ref.slug,
          name: ref.productName ?? 'Ảnh trang phục tùy chọn',
          imageUrl: ref.imageUrl,
          slot: fallbackSlot,
        });
        setCustomGarmentProducts((prev) =>
          prev.some((p) => p.id === custom.id) ? prev : [custom, ...prev],
        );
        return custom;
      }
      return null;
    };

    const initUp = initialUpperKey
      ? resolveOrSynthesizeCustom(curUpper, 'upper')
      : null;
    const initLow = initialLowerKey
      ? resolveOrSynthesizeCustom(curLower, 'lower')
      : null;
    const initOne = initialOnePieceKey
      ? resolveOrSynthesizeCustom(curOnePiece, 'onePiece')
      : null;
    const initOut = initialOuterwearKey
      ? resolveOrSynthesizeCustom(curOuterwear, 'outerwear')
      : null;

    const nextSlots: ActiveSlots = {};
    if (initOne) {
      nextSlots.onePiece = {
        productId: initOne.id,
        variantIdx: resolveVariantIdxFromRef(curOnePiece, initOne),
      };
    } else {
      if (initUp) {
        const inferred = inferGarmentSlot(initUp);
        const targetSlot: TryOnGarmentSlot =
          inferred === 'onePiece'
            ? 'onePiece'
            : inferred === 'lower' && !initLow
              ? 'lower'
              : inferred === 'outerwear' && !initOut
                ? 'outerwear'
                : 'upper';
        nextSlots[targetSlot] = {
          productId: initUp.id,
          variantIdx: resolveVariantIdxFromRef(curUpper, initUp),
        };
      }
      if (initLow) {
        nextSlots.lower = {
          productId: initLow.id,
          variantIdx: resolveVariantIdxFromRef(curLower, initLow),
        };
      }
    }

    if (initOut) {
      nextSlots.outerwear = {
        productId: initOut.id,
        variantIdx: resolveVariantIdxFromRef(curOuterwear, initOut),
      };
    }

    const slotKeys = Object.keys(nextSlots) as TryOnGarmentSlot[];
    if (slotKeys.length === 0) {
      const preferredLineDefault =
        lineScopedProducts.find((p) => p.isTryonEnabled) ??
        lineScopedProducts[0] ??
        null;
      const defaultProduct =
        preferredLineDefault ??
        allProducts.find((p) => p.variants.length > 1) ??
        allProducts[0]!;
      const defaultSlot = inferGarmentSlot(defaultProduct);
      nextSlots[defaultSlot] = { productId: defaultProduct.id, variantIdx: 0 };
      setFocusedSlot(defaultSlot);
      setTryOnMode(initialMode ?? TryOnMode.SINGLE);
    } else {
      setFocusedSlot(slotKeys[0]!);
      if (initialMode) {
        setTryOnMode(initialMode);
      } else {
        setTryOnMode(
          slotKeys.length >= 2 ? TryOnMode.MIX_MATCH_OUTFIT : TryOnMode.SINGLE,
        );
      }
    }

    setActiveSlots((prev) =>
      isSameActiveSlots(prev, nextSlots) ? prev : nextSlots,
    );
    setCartNotice(null);
  }, [
    allProducts,
    initialLowerKey,
    initialMode,
    initialOnePieceKey,
    initialOuterwearKey,
    initialUpperKey,
    isActive,
    lineContextKey,
    lineScopedProducts,
  ]);

  // Escape key closes measurement/fit popover first, then studio
  useEffect(() => {
    if (!isActive || !onClose) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      if (showMeasureEditor || showFitVisualizer) {
        setShowMeasureEditor(false);
        setShowFitVisualizer(false);
        return;
      }
      onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [isActive, onClose, showFitVisualizer, showMeasureEditor]);

  // Build Wardrobe Source Collections: Cart, Studio, Catalog
  const cartProducts = useMemo<ProductSpuDto[]>(() => {
    const items = cartSnapshot?.items ?? [];
    const seen = new Set<string>();
    const list: ProductSpuDto[] = [];
    for (const item of items) {
      if (seen.has(item.productId)) continue;
      seen.add(item.productId);
      const matched =
        productById.get(item.productId) ??
        allProducts.find((p) => p.slug === item.slug);
      if (matched) {
        if (!isAccessoryProduct(matched)) list.push(matched);
      } else if (item.slot !== OutfitSlot.ACCESSORY) {
        list.push(synthesizeProductFromCartItem(item));
      }
    }
    return list;
  }, [allProducts, cartSnapshot, productById]);

  const studioProducts = useMemo<ProductSpuDto[]>(() => {
    const seen = new Set<string>();
    const list: ProductSpuDto[] = [];

    const addRef = (
      ref: TryOnGarmentRef | ProductSpuDto | null | undefined,
    ) => {
      const resolved = resolveProductFromRef(ref, allProducts);
      if (resolved && !seen.has(resolved.id) && !isAccessoryProduct(resolved)) {
        seen.add(resolved.id);
        list.push(resolved);
      }
    };

    if (initialOnePieceKey) addRef(initialRefsRef.current.initialOnePiece);
    if (initialUpperKey) addRef(initialRefsRef.current.initialUpper);
    if (initialLowerKey) addRef(initialRefsRef.current.initialLower);
    if (initialOuterwearKey) addRef(initialRefsRef.current.initialOuterwear);

    if (studioSnapshot?.slots) {
      for (const entry of Object.values(studioSnapshot.slots)) {
        if (!entry) continue;
        const resolved =
          productById.get(entry.productId) ??
          allProducts.find((p) => p.slug === entry.slug);
        if (
          resolved &&
          !seen.has(resolved.id) &&
          !isAccessoryProduct(resolved)
        ) {
          seen.add(resolved.id);
          list.push(resolved);
        }
      }
    }

    return list;
  }, [
    allProducts,
    initialLowerKey,
    initialOnePieceKey,
    initialOuterwearKey,
    initialUpperKey,
    productById,
    studioSnapshot,
  ]);

  const extendedProductById = useMemo(() => {
    const map = new Map<string, ProductSpuDto>(productById);
    for (const p of customGarmentProducts) {
      map.set(p.id, p);
    }
    for (const p of cartProducts) {
      if (!map.has(p.id)) map.set(p.id, p);
    }
    for (const p of studioProducts) {
      if (!map.has(p.id)) map.set(p.id, p);
    }
    return map;
  }, [cartProducts, customGarmentProducts, productById, studioProducts]);

  const displayedWardrobeProducts = useMemo(() => {
    const catalogPool = isLineFilterActive
      ? lineScopedProducts
      : orderedCatalogProducts;
    const base =
      wardrobeSource === 'cart'
        ? cartProducts
        : wardrobeSource === 'studio'
          ? studioProducts
          : [...customGarmentProducts, ...catalogPool];
    if (wardrobeSource !== 'catalog' || slotFilter === 'ALL') {
      return base;
    }
    return base.filter((p) => inferGarmentSlot(p) === slotFilter);
  }, [
    cartProducts,
    customGarmentProducts,
    isLineFilterActive,
    lineScopedProducts,
    orderedCatalogProducts,
    slotFilter,
    studioProducts,
    wardrobeSource,
  ]);

  const wardrobeScrollRef = useRef<HTMLDivElement | null>(null);
  const wardrobePagination = usePagination(displayedWardrobeProducts, {
    initialPageSize: 12,
    resetDeps: [
      wardrobeSource,
      slotFilter,
      isLineFilterActive,
      lineContext?.productLineId ?? '',
    ],
  });

  const activeGarmentSpecs = useMemo<ActiveGarmentSpec[]>(() => {
    const specs: ActiveGarmentSpec[] = [];
    for (const slot of SLOT_ORDER) {
      const sel = activeSlots[slot];
      if (!sel) continue;
      const product = extendedProductById.get(sel.productId);
      if (!product) continue;
      specs.push(
        buildActiveGarmentSpec(slot, product, sel.variantIdx, selectedSizeCode),
      );
    }
    return specs;
  }, [activeSlots, extendedProductById, selectedSizeCode]);

  const synthesisGarments = useMemo<TryOnSynthesisGarmentInput[]>(() => {
    const list: TryOnSynthesisGarmentInput[] = [];
    for (const slot of SLOT_ORDER) {
      const sel = activeSlots[slot];
      if (!sel) continue;
      const product = extendedProductById.get(sel.productId);
      if (!product) continue;
      const spec = buildActiveGarmentSpec(slot, product, sel.variantIdx, 'M');
      const variant = product.variants[spec.variantIdx] ?? product.variants[0];
      const customMeta = customGarmentMetaMap[spec.productId];
      const resolvedRgba =
        customMeta?.garmentRgbaDataUrl ||
        variant?.tryonFlatPreviewUrl ||
        product.tryonFlatAssetUrl ||
        undefined;
      const resolvedStudio =
        customMeta?.garmentStudioDataUrl ||
        variant?.studioLayerUrl ||
        spec.garmentImageUrl;

      list.push({
        productId: spec.productId,
        variantId: spec.variantId,
        slot: spec.slot,
        garmentCategory: resolveGarmentCategoryForSpec(spec),
        name: spec.name,
        garmentImageUrl: spec.garmentImageUrl,
        ...(resolvedRgba ? { garmentRgbaDataUrl: resolvedRgba } : {}),
        ...(resolvedStudio ? { garmentStudioDataUrl: resolvedStudio } : {}),
        ...(customMeta?.sleeveStyle
          ? { sleeveStyle: customMeta.sleeveStyle }
          : {}),
        ...(customMeta?.garmentBounds
          ? { garmentBounds: customMeta.garmentBounds }
          : {}),
        colorHex: spec.colorHex,
        colorName: spec.colorName,
      });
    }
    return list;
  }, [activeSlots, customGarmentMetaMap, extendedProductById]);

  const synthesisGarmentsKey = useMemo(
    () =>
      synthesisGarments
        .map(
          (g) =>
            `${g.slot}:${g.productId}:${g.variantId}:${g.garmentImageUrl}:${g.garmentCategory ?? ''}`,
        )
        .join('|'),
    [synthesisGarments],
  );
  const synthesisGarmentsRef = useRef(synthesisGarments);
  synthesisGarmentsRef.current = synthesisGarments;

  const activeGarmentCategory = useMemo<TryOnGarmentCategory>(() => {
    if (
      synthesisGarments.some(
        (g) => g.garmentCategory === TryOnGarmentCategory.OVERALL,
      )
    ) {
      return TryOnGarmentCategory.OVERALL;
    }
    if (
      synthesisGarments.some(
        (g) => g.garmentCategory === TryOnGarmentCategory.LOWER,
      )
    ) {
      return TryOnGarmentCategory.LOWER;
    }
    return TryOnGarmentCategory.UPPER;
  }, [synthesisGarments]);

  const needsFullBodyFraming = useMemo(
    () => requiresFullBodyFraming(activeGarmentCategory),
    [activeGarmentCategory],
  );

  const activeProductIds = useMemo(
    () => new Set(activeGarmentSpecs.map((spec) => spec.productId)),
    [activeGarmentSpecs],
  );

  const focusedSpec = useMemo(() => {
    return (
      activeGarmentSpecs.find((s) => s.slot === focusedSlot) ??
      activeGarmentSpecs[0] ??
      null
    );
  }, [activeGarmentSpecs, focusedSlot]);

  const totalOutfitPriceVnd = useMemo(
    () => activeGarmentSpecs.reduce((sum, spec) => sum + spec.priceVnd, 0),
    [activeGarmentSpecs],
  );

  const selectedGarmentsPip = useMemo(
    () =>
      activeGarmentSpecs.map((spec) => ({
        productId: spec.productId,
        name: spec.name,
        imageUrl: spec.garmentImageUrl,
        colorName: spec.colorName,
      })),
    [activeGarmentSpecs],
  );

  const activeGarmentSummaryText = useMemo(
    () =>
      activeGarmentSpecs
        .map((spec) => `${spec.name} · ${spec.colorName}`)
        .join(' + '),
    [activeGarmentSpecs],
  );

  // Fetch live crowd-calibrated size recommendation ONLY when user has saved `atelier_body_profile_v1`
  useEffect(() => {
    if (
      !isActive ||
      !bodyProfile ||
      !focusedSpec?.product ||
      isCustomGarmentProductId(focusedSpec.product.id)
    ) {
      return undefined;
    }
    let cancelled = false;
    setSizeRecLoading(true);

    const payload: Record<string, unknown> = {
      productId: focusedSpec.product.id,
      productSlug: focusedSpec.product.slug,
      slug: focusedSpec.product.slug,
      heightCm: bodyProfile.heightCm,
      weightKg: bodyProfile.weightKg,
      fitPreference: bodyProfile.fitPreference,
    };
    if (bodyProfile.bustCm && bodyProfile.bustCm >= 50) {
      payload.bustCm = bodyProfile.bustCm;
    }
    if (bodyProfile.waistCm && bodyProfile.waistCm >= 40) {
      payload.waistCm = bodyProfile.waistCm;
    }
    if (bodyProfile.hipCm && bodyProfile.hipCm >= 50) {
      payload.hipCm = bodyProfile.hipCm;
    }

    void apiFetch<ExtendedSizeRecommendResponse>(
      '/bff/v1/storefront/size-recommend',
      {
        method: 'POST',
        skipAuthRefresh: true,
        timeoutMs: 4500,
        body: JSON.stringify(payload),
      },
    ).then((res) => {
      if (cancelled) return;
      setSizeRecLoading(false);
      if (res.ok && res.data) {
        setSizeRecommendation(res.data);
        if (isCanonicalSizeCode(res.data.recommendedSize)) {
          setSelectedSizeCode(res.data.recommendedSize);
        }
      }
    });

    return () => {
      cancelled = true;
    };
  }, [bodyProfile, focusedSpec?.product, isActive]);

  const recommendedSizeLabel: CanonicalSizeCode | null =
    sizeRecommendation && isCanonicalSizeCode(sizeRecommendation.recommendedSize)
      ? sizeRecommendation.recommendedSize
      : bodyProfile?.recommendedSize ?? null;
  const recommendedFitLabel = bodyProfile
    ? BODY_FIT_PREF_VN[bodyProfile.fitPreference]
    : null;

  // Determine whether current tab shows Result View (<BeforeAfterSlider />) or Input Gate
  const isShowingResultStage = Boolean(
    personFrame &&
      ((inputTab === 'camera' && personFrame.source === 'camera') ||
        (inputTab === 'upload' && personFrame.source === 'upload')),
  );

  // Lock a newly captured / uploaded SessionPersonFrame
  const commitSessionPersonFrame = useCallback((frame: SessionPersonFrame) => {
    const stored = sessionPersonStore.setFrame(frame);
    setPersonFrame(stored);
    setRemainingSeconds(sessionPersonStore.getRemainingSeconds());
    setViewingSavedLook(null);
  }, []);

  // Switch between Camera Mirror and Photo Upload cleanly
  const handleSwitchInputTab = useCallback((nextTab: InputTabId) => {
    setInputTab(nextTab);
    setViewingSavedLook(null);
  }, []);

  const isOutfitMode =
    tryOnMode === TryOnMode.MIX_MATCH_OUTFIT && synthesisGarments.length >= 2;
  const synthesisMode: TryOnSynthesisMode = isOutfitMode ? 'OUTFIT' : 'SINGLE';

  // Cancel active Stage 2 synthesis cleanly without clearing the locked SessionPersonFrame
  const handleCancelSynthesis = useCallback(() => {
    const controller = activeAbortControllerRef.current;
    activeAbortControllerRef.current = null;
    synthesisReqIdRef.current += 1;
    if (controller) {
      controller.abort();
    }
    setSynthesizing(false);
    setSynthesisProgress(null);
    setSynthesisError(null);
    showAtelierToast(
      'Đã hủy tác vụ ướm thử AI — ảnh dáng của bạn vẫn được giữ nguyên.',
      'gold',
    );
  }, []);

  // Vision Feature 1: Auto Portrait Preflight (non-preset user portraits with explicit privacyConsent)
  // Key strictly on portrait hash ONLY (never on `needsFullBodyFraming` or `activeGarmentCategory`),
  // so switching to an OVERALL dress never re-triggers Ollama qwen3.5:4b right as CatVTON starts.
  // Full-body framing warnings are evaluated locally from the cached `isFullBodyVisible` field.
  // Declared BEFORE Stage 2 synthesis effect so `portraitVisionPromiseRef` is ready in the same commit!
  const needsFullBodyFramingRef = useRef(needsFullBodyFraming);
  needsFullBodyFramingRef.current = needsFullBodyFraming;
  const activeGarmentCategoryRef = useRef(activeGarmentCategory);
  activeGarmentCategoryRef.current = activeGarmentCategory;

  const serverPortraitHash = serverPortrait?.sha256Hash ?? null;
  const serverPortraitPreviewUrl = serverPortrait?.previewDataUrl ?? null;
  const personFrameHash = personFrame?.frameHash ?? null;
  const personFrameDataUrl = personFrame?.dataUrl ?? null;
  const personFrameSource = personFrame?.source ?? null;

  const activePortraitVisionTarget = useMemo(() => {
    if (!isActive || !privacyConsent) return null;
    if (engineMode === 'server_vton') {
      if (!serverPortraitPreviewUrl || !serverPortraitHash) return null;
      return {
        key: `server:${serverPortraitHash}`,
        imageSource: serverPortraitPreviewUrl,
      };
    }
    if (!personFrameDataUrl || !personFrameHash || personFrameSource === 'preset') {
      return null;
    }
    return {
      key: `frame:${personFrameHash}`,
      imageSource: personFrameDataUrl,
    };
  }, [
    engineMode,
    isActive,
    personFrameDataUrl,
    personFrameHash,
    personFrameSource,
    privacyConsent,
    serverPortraitHash,
    serverPortraitPreviewUrl,
  ]);
  const activePortraitVisionKeyRef = useRef<string | null>(null);
  activePortraitVisionKeyRef.current = activePortraitVisionTarget?.key ?? null;

  useEffect(() => {
    if (portraitVisionAbortRef.current) {
      portraitVisionAbortRef.current.abort();
      portraitVisionAbortRef.current = null;
    }

    if (!activePortraitVisionTarget) {
      portraitVisionPromiseRef.current = null;
      setPortraitVisionLoading(false);
      setPortraitVisionResult(null);
      setPortraitVisionDismissed(false);
      return undefined;
    }

    const controller = new AbortController();
    portraitVisionAbortRef.current = controller;
    setPortraitVisionDismissed(false);
    setPortraitVisionLoading(true);
    setPortraitVisionResult(null);

    const entry: {
      key: string;
      promise: Promise<TryOnVisionInspectResponse | null>;
      settled: boolean;
    } = {
      key: activePortraitVisionTarget.key,
      promise: Promise.resolve(null),
      settled: false,
    };

    const runPromise = (async (): Promise<TryOnVisionInspectResponse | null> => {
      try {
        const prepared = await prepareVisionDataUrlFromImageSource(
          activePortraitVisionTarget.imageSource,
          640,
        );
        if (controller.signal.aborted || !prepared) {
          return null;
        }
        const res = await inspectTryOnVision(
          {
            task: 'PORTRAIT_PREFLIGHT',
            imageDataUrl: prepared,
            privacyConsent: true,
            requiresFullBody: needsFullBodyFramingRef.current,
            targetCategory: activeGarmentCategoryRef.current,
          },
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return null;
        const resolved = res?.portraitCheck ? res : null;
        portraitVisionResultRef.current = resolved;
        setPortraitVisionResult(resolved);
        return resolved;
      } finally {
        entry.settled = true;
        if (portraitVisionAbortRef.current === controller) {
          portraitVisionAbortRef.current = null;
        }
        if (!controller.signal.aborted) {
          setPortraitVisionLoading(false);
        }
      }
    })();

    entry.promise = runPromise;
    portraitVisionPromiseRef.current = entry;

    return () => {
      controller.abort();
      if (portraitVisionAbortRef.current === controller) {
        portraitVisionAbortRef.current = null;
      }
    };
  }, [activePortraitVisionTarget]);

  // Trigger Zero-Trust Generative VTON synthesis ONLY after explicit 15-min privacyConsent === true
  // NOTE: Lighting preset changes and size changes (XS/S/M/L/XL) NEVER re-trigger redundant GPU synthesis.
  // Failed requests stop cleanly on error until the user changes garment/frame or clicks "Thử lại ngay".
  useEffect(() => {
    const currentGarments = synthesisGarmentsRef.current;
    if (
      !isActive ||
      engineMode !== 'ar_mirror' ||
      !isShowingResultStage ||
      !personFrame ||
      !privacyConsent ||
      currentGarments.length === 0 ||
      !synthesisGarmentsKey
    ) {
      return undefined;
    }

    const reqId = synthesisReqIdRef.current + 1;
    synthesisReqIdRef.current = reqId;
    const controller = new AbortController();
    activeAbortControllerRef.current = controller;
    let cancelled = false;
    const expectedStepTotal =
      synthesisMode === 'OUTFIT' ? Math.max(1, currentGarments.length) : 1;

    void (async () => {
      const cacheKey = await computeTryOnCacheKey(
        personFrame.frameHash,
        currentGarments,
        'atelier',
      );
      if (cancelled || synthesisReqIdRef.current !== reqId) return;

      const cachedHit = sessionPersonStore.getCachedResult(cacheKey);
      if (cachedHit) {
        // Instant < 150ms SHA-256 cache hit — NO optical blur veil flash!
        if (activeAbortControllerRef.current === controller) {
          activeAbortControllerRef.current = null;
        }
        setSynthesizing(false);
        setSynthesisProgress(null);
        setSynthesisError(null);
        setSynthesisResult({
          ...cachedHit,
          cacheKey,
          cacheHit: true,
          providerBadge: INSTANT_CACHE_BADGE,
        });
        return;
      }

      // Cache miss -> display 4-beat Anywear OpticalBlurVeil with live Socket.io progress
      setSynthesisError(null);
      setScanStepIndex(0);
      setSynthesisProgress({
        status: 'QUEUED',
        progressPct: 12,
        stageLabel: 'Đang chuẩn bị ảnh thử đồ AI chuẩn HD...',
        stepCurrent: 1,
        stepTotal: expectedStepTotal,
      });
      setSynthesizing(true);

      // Coordinate VRAM handoff & harvest PORTRAIT_PREFLIGHT / GARMENT_ANALYZE visionHints cleanly before CatVTON.
      // Actively abort any lingering Ollama vision preflight after brief wait so qwen3.5:4b (2.47 GB VRAM)
      // NEVER competes with CatVTON inside the 4 GB GPU budget.
      let freshPortraitVision: TryOnVisionInspectResponse | null =
        portraitVisionResultRef.current;
      const expectedPortraitKey = activePortraitVisionKeyRef.current;
      const activePortraitEntry = portraitVisionPromiseRef.current;
      if (
        expectedPortraitKey &&
        activePortraitEntry &&
        activePortraitEntry.key === expectedPortraitKey &&
        !activePortraitEntry.settled
      ) {
        const awaitedPortrait = await waitWithSignalTimeout(
          activePortraitEntry.promise,
          4_500,
          controller.signal,
        );
        if (awaitedPortrait) {
          freshPortraitVision = awaitedPortrait;
        }
        if (
          !cancelled &&
          synthesisReqIdRef.current === reqId &&
          !activePortraitEntry.settled
        ) {
          portraitVisionAbortRef.current?.abort();
          portraitVisionAbortRef.current = null;
          if (portraitVisionPromiseRef.current === activePortraitEntry) {
            portraitVisionPromiseRef.current = null;
          }
          setPortraitVisionLoading(false);
        }
      } else if (
        !cancelled &&
        synthesisReqIdRef.current === reqId &&
        portraitVisionAbortRef.current
      ) {
        portraitVisionAbortRef.current.abort();
        portraitVisionAbortRef.current = null;
        portraitVisionPromiseRef.current = null;
        setPortraitVisionLoading(false);
      }
      if (cancelled || synthesisReqIdRef.current !== reqId) return;

      let freshGarmentVision: TryOnVisionInspectResponse | null =
        garmentVisionResultRef.current;
      if (
        garmentVisionPromiseRef.current &&
        currentGarments.some((g) => isCustomGarmentProductId(g.productId))
      ) {
        const awaitedGarment = await waitWithSignalTimeout(
          garmentVisionPromiseRef.current,
          2_500,
          controller.signal,
        );
        if (awaitedGarment) {
          freshGarmentVision = awaitedGarment;
        }
      }
      if (
        !cancelled &&
        synthesisReqIdRef.current === reqId &&
        garmentVisionAbortRef.current
      ) {
        garmentVisionAbortRef.current.abort();
        garmentVisionAbortRef.current = null;
        garmentVisionPromiseRef.current = null;
        setGarmentVisionLoading(false);
      }
      if (cancelled || synthesisReqIdRef.current !== reqId) return;

      const latestGarments = synthesisGarmentsRef.current.length > 0
        ? synthesisGarmentsRef.current
        : currentGarments;
      const resolvedVisionHints = buildSynthesisVisionHints(
        freshPortraitVision ?? portraitVisionResultRef.current,
        freshGarmentVision ?? garmentVisionResultRef.current,
        latestGarments,
      );

      try {
        const result = await synthesizeTryOn({
          personFrame,
          garments: latestGarments,
          lightingPreset: 'atelier',
          privacyConsent: true,
          garmentCategory: activeGarmentCategory,
          requiresFullBodyFraming: needsFullBodyFraming,
          mode: synthesisMode,
          ...(resolvedVisionHints ? { visionHints: resolvedVisionHints } : {}),
          signal: controller.signal,
          onStageChange: (stageIdx) => {
            if (!cancelled && synthesisReqIdRef.current === reqId) {
              setScanStepIndex(stageIdx);
            }
          },
          onProgress: (update) => {
            if (!cancelled && synthesisReqIdRef.current === reqId) {
              setSynthesisProgress(update);
            }
          },
        });

        if (!cancelled && synthesisReqIdRef.current === reqId) {
          if (activeAbortControllerRef.current === controller) {
            activeAbortControllerRef.current = null;
          }
          setBffReachability('online');
          setSynthesisResult(result);
          setSynthesisProgress(null);
          setSynthesisError(null);
          setSynthesizing(false);
          void fetchServerVtonQuota(true);
          void fetchTryOnCapabilities(getGuestHeader(), { force: true }).then(
            (caps) => {
              if (!cancelled) {
                setCapabilities(caps);
                setBffReachability(getTryOnBffReachability());
              }
            },
          );
        }
      } catch (err) {
        if (activeAbortControllerRef.current === controller) {
          activeAbortControllerRef.current = null;
        }
        if (!cancelled && synthesisReqIdRef.current === reqId) {
          setSynthesizing(false);
          setSynthesisProgress(null);
          if (!isAbortError(err)) {
            // Strict P0-3: clear stale AI result so we NEVER display an old image or fake slider on error!
            setSynthesisResult(null);
            const classified = classifySynthesisError(err);
            setSynthesisError(classified);
            showAtelierToast(classified.message, 'warning');
            if (classified.isNetworkUnreachable) {
              markTryOnBffReachability('offline');
              setBffReachability('offline');
              // Do NOT fire doomed `/quota` or `/capabilities` requests when BFF is unreachable!
            } else {
              markTryOnBffReachability('online');
              setBffReachability('online');
              void fetchServerVtonQuota(true);
              if (classified.isLocalWorkerOffline) {
                void fetchTryOnCapabilities(getGuestHeader(), {
                  force: true,
                }).then((caps) => {
                  if (!cancelled) {
                    setCapabilities(caps);
                    setBffReachability(getTryOnBffReachability());
                  }
                });
              }
            }
          }
        }
      }
    })();

    return () => {
      cancelled = true;
      if (activeAbortControllerRef.current === controller) {
        activeAbortControllerRef.current = null;
      }
      controller.abort();
    };
  }, [
    activeGarmentCategory,
    engineMode,
    fetchServerVtonQuota,
    isActive,
    isShowingResultStage,
    needsFullBodyFraming,
    personFrame,
    privacyConsent,
    synthesisGarmentsKey,
    synthesisMode,
    synthesisRetryNonce,
  ]);

  // ============================================================================
  // Server VTON (:4009) Handlers: Magic Bytes Validation -> Presigned PUT ->
  // POST /sessions (with /synthesize CORS fallback) -> Socket.io + HTTP Polling
  // ============================================================================

  const handleServerVtonSelectFile = useCallback(async (file: File) => {
    setServerFileError(null);
    setServerErrorBanner(null);
    setServerPurgedNotice(false);

    if (file.size <= 0) {
      setServerFileError('Tệp ảnh rỗng — vui lòng chọn ảnh chân dung hợp lệ.');
      return;
    }
    if (file.size > MAX_SERVER_VTON_BYTES) {
      setServerFileError(
        'Ảnh vượt quá giới hạn 10MB — vui lòng chọn ảnh dung lượng nhẹ hơn.',
      );
      return;
    }

    try {
      const arrayBuf = await file.arrayBuffer();
      const bytes = new Uint8Array(arrayBuf);
      const detectedMime = detectImageMimeFromBytes(bytes);
      if (!detectedMime) {
        setServerFileError(
          'Magic Bytes không hợp lệ — hệ thống chỉ chấp nhận ảnh JPEG, PNG hoặc WebP thực.',
        );
        return;
      }

      const sha256Hash = await computeSha256HexFromBytes(bytes);
      const headerSample = bytes.subarray(0, Math.min(bytes.length, 64));
      const fileHeaderBase64 = `data:${detectedMime};base64,${bytesToBase64(headerSample)}`;
      const previewDataUrl = `data:${detectedMime};base64,${bytesToBase64(bytes)}`;

      setServerPortrait({
        label: file.name.slice(0, 42) || 'Ảnh chân dung của bạn',
        previewDataUrl,
        bytes,
        contentType: detectedMime,
        sha256Hash,
        fileHeaderBase64,
        source: TryOnSource.STATIC_UPLOAD,
        poseLandmarks: null,
      });
      setServerResult(null);
      setViewingSavedLook(null);
    } catch {
      setServerFileError('Không thể đọc dữ liệu tệp ảnh. Vui lòng thử ảnh khác.');
    }
  }, []);

  const handleServerVtonImportCurrentFrame = useCallback(async () => {
    if (!personFrame) return;
    setServerFileError(null);
    setServerErrorBanner(null);
    setServerPurgedNotice(false);

    const bytes = dataUrlToUint8Array(personFrame.dataUrl);
    if (!bytes) {
      setServerFileError('Không thể chuyển đổi khung ảnh hiện tại sang định dạng nhị phân.');
      return;
    }
    const detectedMime = detectImageMimeFromBytes(bytes) ?? 'image/jpeg';
    const sha256Hash = await computeSha256HexFromBytes(bytes);
    const headerSample = bytes.subarray(0, Math.min(bytes.length, 64));
    const fileHeaderBase64 = `data:${detectedMime};base64,${bytesToBase64(headerSample)}`;

    setServerPortrait({
      label: personFrame.label,
      previewDataUrl: personFrame.dataUrl,
      bytes,
      contentType: detectedMime,
      sha256Hash,
      fileHeaderBase64,
      source:
        personFrame.source === 'camera'
          ? TryOnSource.CAMERA_MEDIAPIPE
          : TryOnSource.STATIC_UPLOAD,
      poseLandmarks: toServerPoseLandmarks(personFrame.poseLandmarks),
      rawPoseLandmarks: personFrame.poseLandmarks,
    });
    setServerResult(null);
    setViewingSavedLook(null);
  }, [personFrame]);

  const handleCancelServerVton = useCallback(() => {
    const activeJobId = serverProgress?.jobId;
    cleanupServerVtonTransport();
    setServerRunning(false);
    setServerProgress(null);
    if (activeJobId) {
      void apiFetch<unknown>(
        `/bff/v1/tryon/jobs/${encodeURIComponent(activeJobId)}/cancel`,
        {
          method: 'POST',
          headers: getGuestHeader(),
          skipAuthRefresh: true,
          timeoutMs: 4000,
          body: JSON.stringify({ reason: 'USER_CANCELLED' }),
        },
      ).then(() => {
        void fetchServerVtonQuota();
      });
    }
    showAtelierToast('Đã hủy phiên thử đồ AI.', 'gold');
  }, [cleanupServerVtonTransport, fetchServerVtonQuota, serverProgress?.jobId]);

  const monitorServerVtonSession = useCallback(
    (opts: {
      sessionId: string;
      pollEndpoint: string;
      totalSteps: number;
      usedSynthesizeFallback: boolean;
      controller: AbortController;
    }) => {
      const {
        sessionId,
        pollEndpoint,
        totalSteps,
        usedSynthesizeFallback,
        controller,
      } = opts;

      let settled = false;
      let pollInFlight = false;
      let highestPct = 15;

      const finishCleanup = () => {
        if (serverPollTimerRef.current !== null) {
          clearInterval(serverPollTimerRef.current);
          serverPollTimerRef.current = null;
        }
        if (serverSocketRef.current) {
          try {
            serverSocketRef.current.removeAllListeners();
            serverSocketRef.current.disconnect();
          } catch {
            // Ignore cleanup errors
          }
          serverSocketRef.current = null;
        }
        if (serverAbortRef.current === controller) {
          serverAbortRef.current = null;
        }
      };

      const applyTelemetryUpdate = (
        raw: unknown,
        forcedEvent?: 'progress' | 'completed' | 'failed',
      ) => {
        if (settled || controller.signal.aborted) return;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
        const data = raw as Record<string, unknown>;

        const evtSessionId = readStringField(data, 'sessionId', 'jobId');
        if (evtSessionId && evtSessionId !== sessionId) return;

        const remainingQuota = readNumberField(
          data,
          'remainingQuota',
          'quotaRemaining',
        );
        if (remainingQuota !== null) {
          setServerQuota((prev) =>
            prev
              ? { ...prev, remainingQuota }
              : { remainingQuota, dailyLimit: Math.max(5, remainingQuota) },
          );
        }

        const rawStatus = (readStringField(data, 'status') ?? '').toUpperCase();
        const isCompleted =
          forcedEvent === 'completed' || rawStatus === 'COMPLETED';
        const isFailed =
          forcedEvent === 'failed' ||
          rawStatus === 'FAILED' ||
          rawStatus === 'CANCELLED';

        if (isFailed) {
          settled = true;
          finishCleanup();
          setServerRunning(false);
          setServerProgress(null);

          const errorCode =
            readStringField(data, 'errorCode', 'code') ?? 'VTON_PROVIDER_ERROR';
          const isPoseClose = errorCode.toUpperCase() === 'POSE_TOO_CLOSE';
          const quotaRefunded =
            typeof data.quotaRefunded === 'boolean'
              ? data.quotaRefunded
              : isPoseClose || rawStatus === 'FAILED';
          const rawMsg =
            readStringField(data, 'errorMessage', 'message', 'stepMessage') ??
            (isPoseClose
              ? 'Ảnh chụp quá gần khung hình — Đã tự động hoàn trả lại +1 lượt thử đồ AI.'
              : 'Hệ thống thử đồ AI đang bận, vui lòng thử lại sau giây lát — Đã hoàn trả +1 lượt thử.');

          setServerErrorBanner({
            code: errorCode.toUpperCase(),
            message: rawMsg,
            quotaRefunded,
            remainingQuota,
          });
          void fetchServerVtonQuota();
          return;
        }

        const resultUrl = readStringField(
          data,
          'sanitizedMinioPresignedUrl',
          'resultUrl',
          'resultImageUrl',
        );
        if (isCompleted && resultUrl) {
          settled = true;
          finishCleanup();
          const providerUsed =
            readStringField(data, 'providerUsed', 'provider') ??
            'SMART_POSE_WARP';
          const cacheHit =
            data.cacheHit === true || providerUsed.toUpperCase() === 'CACHE_HIT';
          const providerDisplayBadge =
            readStringField(data, 'providerDisplayBadge', 'providerBadge') ??
            (cacheHit
              ? '⚡ Kết quả tức thì · Không trừ lượt'
              : '✦ Thử Ảnh Chuẩn HD');
          const expiresAtIso = readStringField(data, 'purgeAt', 'expiresAt');
          const purgeAtMs = parseExpiryToMs(expiresAtIso);
          const durationMs = readNumberField(data, 'totalDurationMs', 'durationMs');

          setServerResult({
            sessionId,
            resultUrl,
            providerUsed,
            providerDisplayBadge,
            cacheHit,
            expiresAtIso,
            purgeAtMs,
            remainingQuota,
            durationMs,
            usedSynthesizeFallback,
          });
          setServerPurgeSeconds(
            Math.max(0, Math.floor((purgeAtMs - Date.now()) / 1000)),
          );
          setServerPurgedNotice(false);
          setServerErrorBanner(null);
          setServerRunning(false);
          setServerProgress(null);
          void fetchServerVtonQuota();
          return;
        }

        const pct = readNumberField(data, 'progressPct', 'progress');
        if (pct !== null) {
          highestPct = Math.max(highestPct, Math.min(98, Math.round(pct)));
        }
        const stepOrder = Math.max(
          1,
          Math.round(readNumberField(data, 'stepOrder', 'stepCurrent') ?? 1),
        );
        const reportedTotal = Math.max(
          1,
          Math.round(
            readNumberField(data, 'totalSteps', 'stepTotal') ?? totalSteps,
          ),
        );
        const stepMsg =
          readStringField(data, 'stepMessage', 'stageLabel', 'message') ??
          'Đang xử lý ảnh thử đồ chuẩn HD...';

        setServerProgress({
          jobId: sessionId,
          status: 'PROCESSING',
          progressPct: highestPct,
          stageLabel: stepMsg,
          stepCurrent: Math.min(stepOrder, reportedTotal),
          stepTotal: reportedTotal,
        });
      };

      // 1. Authenticated Socket.io realtime subscription (`tryon:subscribe`)
      if (typeof window !== 'undefined') {
        try {
          const session = getStoredSession();
          const guestSessionId = getOrCreateGuestSessionId();
          const socket = io(resolveServerRealtimeUrl(), {
            path: '/socket.io/',
            transports: ['websocket', 'polling'],
            withCredentials: true,
            auth: {
              ...(session?.accessToken ? { token: session.accessToken } : {}),
              guestSessionId,
            },
            reconnection: true,
            reconnectionAttempts: 2,
            reconnectionDelay: 800,
            timeout: 6000,
          });
          serverSocketRef.current = socket;

          socket.on('connect', () => {
            if (settled) return;
            socket.emit('tryon:subscribe', { sessionId, jobId: sessionId });
          });
          socket.on('tryon:progress', (payload: unknown) =>
            applyTelemetryUpdate(payload, 'progress'),
          );
          socket.on('tryon:completed', (payload: unknown) =>
            applyTelemetryUpdate(payload, 'completed'),
          );
          socket.on('tryon:failed', (payload: unknown) =>
            applyTelemetryUpdate(payload, 'failed'),
          );
          socket.on('connect_error', () => {
            // Silent fallback to HTTP polling
          });
        } catch {
          // Silent fallback to HTTP polling
        }
      }

      // 2. Parallel HTTP Polling fallback (`GET /bff/v1/storefront/tryon/sessions/:id`)
      const pollOnce = async () => {
        if (settled || pollInFlight || controller.signal.aborted) return;
        pollInFlight = true;
        try {
          const pollRes = await apiFetch<Record<string, unknown>>(pollEndpoint, {
            method: 'GET',
            headers: getGuestHeader(),
            skipAuthRefresh: true,
            timeoutMs: 6000,
            signal: controller.signal,
          });
          if (pollRes.ok && pollRes.data) {
            applyTelemetryUpdate(pollRes.data);
          }
        } catch {
          // Retry on next interval
        } finally {
          pollInFlight = false;
        }
      };

      serverPollTimerRef.current = setInterval(() => {
        void pollOnce();
      }, SERVER_VTON_POLL_INTERVAL_MS);
      void pollOnce();

      // Safety timeout guard
      const timeoutHandle = window.setTimeout(() => {
        if (settled) return;
        settled = true;
        finishCleanup();
        setServerRunning(false);
        setServerProgress(null);
        setServerErrorBanner({
          code: 'SERVER_VTON_TIMEOUT',
          message:
            'Hệ thống thử đồ AI đang bận, vui lòng thử lại sau giây lát. Lượt thử sẽ được hoàn lại tự động nếu phiên bị gián đoạn.',
          quotaRefunded: false,
          remainingQuota: serverQuota?.remainingQuota ?? null,
        });
        void fetchServerVtonQuota();
      }, resolveTryOnJobMaxWaitMs(totalSteps));

      controller.signal.addEventListener(
        'abort',
        () => {
          window.clearTimeout(timeoutHandle);
          settled = true;
          finishCleanup();
        },
        { once: true },
      );
    },
    [fetchServerVtonQuota, serverQuota?.remainingQuota],
  );

  const handleRunServerVton = useCallback(async () => {
    if (!serverPrivacyConsent) {
      setServerFileError(
        'Vui lòng tích chọn đồng ý bảo mật 15 phút (privacyConsent = true) trước khi tải ảnh lên.',
      );
      return;
    }
    if (!serverPortrait) {
      setServerFileError(
        'Vui lòng chọn ảnh chân dung (JPEG/PNG/WebP <= 10MB) hoặc dùng khung ảnh hiện tại.',
      );
      return;
    }
    if (activeGarmentSpecs.length === 0) {
      setServerFileError('Vui lòng chọn ít nhất 1 thiết kế trong Tủ đồ Atelier.');
      return;
    }

    cleanupServerVtonTransport();
    const controller = new AbortController();
    serverAbortRef.current = controller;

    setServerFileError(null);
    setServerErrorBanner(null);
    setServerPurgedNotice(false);
    setViewingSavedLook(null);
    setServerRunning(true);

    const upperSpec = activeGarmentSpecs.find((s) => s.slot === 'upper');
    const lowerSpec = activeGarmentSpecs.find((s) => s.slot === 'lower');
    const onePieceSpec = activeGarmentSpecs.find((s) => s.slot === 'onePiece');
    const outerwearSpec = activeGarmentSpecs.find(
      (s) => s.slot === 'outerwear',
    );
    const activePieceCount = [
      upperSpec,
      lowerSpec,
      onePieceSpec,
      outerwearSpec,
    ].filter(Boolean).length;
    const sessionMode: TryOnMode =
      tryOnMode === TryOnMode.MIX_MATCH_OUTFIT && activePieceCount >= 2
        ? TryOnMode.MIX_MATCH_OUTFIT
        : TryOnMode.SINGLE;
    const expectedSteps =
      sessionMode === TryOnMode.MIX_MATCH_OUTFIT
        ? Math.max(2, activePieceCount)
        : 1;

    setServerProgress({
      status: 'QUEUED',
      progressPct: 12,
      stageLabel: 'Đang khởi tạo không gian riêng tư bảo mật 15 phút...',
      stepCurrent: 1,
      stepTotal: expectedSteps,
    });

    // Coordinate Ollama VRAM handoff before launching server CatVTON synthesis
    const activePortraitEntry = portraitVisionPromiseRef.current;
    if (activePortraitEntry && !activePortraitEntry.settled) {
      await waitWithSignalTimeout(
        activePortraitEntry.promise,
        4_500,
        controller.signal,
      );
      if (!controller.signal.aborted && !activePortraitEntry.settled) {
        portraitVisionAbortRef.current?.abort();
        portraitVisionAbortRef.current = null;
        if (portraitVisionPromiseRef.current === activePortraitEntry) {
          portraitVisionPromiseRef.current = null;
        }
        setPortraitVisionLoading(false);
      }
    }
    if (controller.signal.aborted) return;
    if (garmentVisionAbortRef.current) {
      garmentVisionAbortRef.current.abort();
      garmentVisionAbortRef.current = null;
      garmentVisionPromiseRef.current = null;
      setGarmentVisionLoading(false);
    }

    const runSynthesizeFallback = async (fallbackReason: string) => {
      if (controller.signal.aborted) return;
      setServerProgress({
        status: 'QUEUED',
        progressPct: 18,
        stageLabel: `${fallbackReason} Đang xử lý ảnh thử đồ AI chuẩn HD...`,
        stepCurrent: 1,
        stepTotal: expectedSteps,
      });

      const fallbackPoseLandmarks =
        serializeFullPoseLandmarks(serverPortrait.rawPoseLandmarks) ??
        serverPortrait.poseLandmarks?.landmarks ??
        serverPortrait.poseLandmarks ??
        undefined;

      const fallbackVisionHints = buildSynthesisVisionHints(
        portraitVisionResultRef.current,
        garmentVisionResultRef.current,
        synthesisGarments,
      );

      const synthRes = await apiFetch<Record<string, unknown>>(
        '/bff/v1/tryon/synthesize',
        {
          method: 'POST',
          headers: getGuestHeader(),
          skipAuthRefresh: true,
          timeoutMs: 25_000,
          signal: controller.signal,
          body: JSON.stringify({
            personImageDataUrl: serverPortrait.previewDataUrl,
            personFrameHash: serverPortrait.sha256Hash,
            mode:
              sessionMode === TryOnMode.MIX_MATCH_OUTFIT ? 'OUTFIT' : 'SINGLE',
            lightingPreset,
            privacyConsent: true,
            garmentCategory: activeGarmentCategory,
            requiresFullBodyFraming: needsFullBodyFraming,
            ...(fallbackPoseLandmarks
              ? { poseLandmarks: fallbackPoseLandmarks }
              : {}),
            ...(fallbackVisionHints ? { visionHints: fallbackVisionHints } : {}),
            garments: synthesisGarments.map((g) => ({
              productId: g.productId,
              variantId: g.variantId,
              slot: g.slot,
              ...(g.garmentCategory ? { garmentCategory: g.garmentCategory } : {}),
              name: g.name,
              garmentImageUrl: g.garmentImageUrl,
              cleanGarmentUrl768x1024: g.garmentImageUrl,
              colorHex: g.colorHex,
              colorName: g.colorName,
            })),
          }),
        },
      );

      if (controller.signal.aborted) return;

      if (!synthRes.ok || !synthRes.data) {
        const networkUnreachable = isNetworkUnreachableError(
          synthRes.status,
          synthRes.error?.code,
          synthRes.error?.message,
        );
        setServerRunning(false);
        setServerProgress(null);
        if (networkUnreachable) {
          markTryOnBffReachability('offline');
          setBffReachability('offline');
        }
        setServerErrorBanner({
          code: networkUnreachable
            ? 'BFF_UNREACHABLE'
            : synthRes.error?.code ?? 'SERVER_VTON_ERROR',
          message: networkUnreachable
            ? BFF_OFFLINE_GUIDANCE
            : synthRes.error?.message ||
              'Hệ thống thử đồ AI đang bận, vui lòng thử lại sau giây lát.',
          quotaRefunded: false,
          remainingQuota: serverQuota?.remainingQuota ?? null,
        });
        if (!networkUnreachable) {
          void fetchServerVtonQuota(true);
        }
        return;
      }

      const data = synthRes.data;
      const rawStatus = (readStringField(data, 'status') ?? '').toUpperCase();
      const remainingQuota = readNumberField(
        data,
        'remainingQuota',
        'quotaRemaining',
      );
      if (remainingQuota !== null) {
        setServerQuota((prev) =>
          prev
            ? { ...prev, remainingQuota }
            : { remainingQuota, dailyLimit: Math.max(5, remainingQuota) },
        );
      }

      const immediateResultUrl = readStringField(
        data,
        'sanitizedMinioPresignedUrl',
        'resultUrl',
        'resultImageUrl',
      );
      if (
        (rawStatus === 'COMPLETED' || rawStatus === 'SYNTHESIZED') &&
        immediateResultUrl
      ) {
        const providerUsed =
          readStringField(data, 'providerUsed', 'provider') ??
          (data.cacheHit === true ? 'CACHE_HIT' : 'SMART_POSE_WARP');
        const cacheHit =
          data.cacheHit === true ||
          providerUsed.toUpperCase() === 'CACHE_HIT';
        const expiresAtIso = readStringField(data, 'purgeAt', 'expiresAt');
        const purgeAtMs = parseExpiryToMs(expiresAtIso);
        setServerResult({
          sessionId:
            readStringField(data, 'sessionId', 'jobId') ?? `synth-${Date.now()}`,
          resultUrl: immediateResultUrl,
          providerUsed,
          providerDisplayBadge:
            readStringField(data, 'providerDisplayBadge', 'providerBadge') ??
            (cacheHit
              ? '⚡ Kết quả tức thì · Không trừ lượt'
              : '✦ Thử Ảnh Chuẩn HD'),
          cacheHit,
          expiresAtIso,
          purgeAtMs,
          remainingQuota,
          durationMs: readNumberField(data, 'durationMs', 'totalDurationMs'),
          usedSynthesizeFallback: true,
        });
        setServerPurgeSeconds(
          Math.max(0, Math.floor((purgeAtMs - Date.now()) / 1000)),
        );
        setServerRunning(false);
        setServerProgress(null);
        void fetchServerVtonQuota();
        return;
      }

      const jobId = readStringField(data, 'jobId', 'sessionId');
      if (jobId) {
        monitorServerVtonSession({
          sessionId: jobId,
          pollEndpoint: `/bff/v1/tryon/jobs/${encodeURIComponent(jobId)}`,
          totalSteps: expectedSteps,
          usedSynthesizeFallback: true,
          controller,
        });
        return;
      }

      setServerRunning(false);
      setServerProgress(null);
      setServerErrorBanner({
        code: 'GENERATIVE_PROVIDER_UNAVAILABLE',
        message:
          'Hệ thống thử đồ AI đang bận, vui lòng thử lại sau giây lát (0 lượt bị trừ).',
        quotaRefunded: false,
        remainingQuota: serverQuota?.remainingQuota ?? null,
      });
    };

    try {
      let tempImageId = serverPortrait.uploadedTempImageId;
      let objectKey = serverPortrait.uploadedObjectKey;
      const reuseExistingUpload = Boolean(
        tempImageId &&
          objectKey &&
          serverPortrait.uploadedPurgeAtMs &&
          serverPortrait.uploadedPurgeAtMs - Date.now() > 60_000,
      );

      if (!reuseExistingUpload) {
        // Step 1: Request Presigned PUT URL from /bff/v1/storefront/tryon/upload-url
        const uploadUrlRes = await apiFetch<TryOnUploadUrlResponse>(
          '/bff/v1/storefront/tryon/upload-url',
          {
            method: 'POST',
            headers: getGuestHeader(),
            skipAuthRefresh: true,
            timeoutMs: 12_000,
            signal: controller.signal,
            body: JSON.stringify({
              contentType: serverPortrait.contentType,
              fileSizeBytes: serverPortrait.bytes.byteLength,
              sha256Hash: serverPortrait.sha256Hash,
              source: serverPortrait.source,
              poseScore: 0.94,
              privacyConsent: true,
              fileHeaderBase64: serverPortrait.fileHeaderBase64,
            }),
          },
        );

        if (controller.signal.aborted) return;

        if (!uploadUrlRes.ok || !uploadUrlRes.data) {
          const networkUnreachable = isNetworkUnreachableError(
            uploadUrlRes.status,
            uploadUrlRes.error?.code,
            uploadUrlRes.error?.message,
          );
          if (networkUnreachable) {
            markTryOnBffReachability('offline');
            setBffReachability('offline');
            setServerRunning(false);
            setServerProgress(null);
            setServerErrorBanner({
              code: 'BFF_UNREACHABLE',
              message: BFF_OFFLINE_GUIDANCE,
              quotaRefunded: false,
              remainingQuota: serverQuota?.remainingQuota ?? null,
            });
            return;
          }
          if (uploadUrlRes.status === 429 || uploadUrlRes.status === 400) {
            setServerRunning(false);
            setServerProgress(null);
            setServerErrorBanner({
              code: uploadUrlRes.error?.code ?? 'UPLOAD_URL_REJECTED',
              message:
                uploadUrlRes.error?.message ||
                'Không thể tạo liên kết tải ảnh (vui lòng kiểm tra định dạng ảnh hoặc hạn mức lượt thử trong ngày).',
              quotaRefunded: false,
              remainingQuota: serverQuota?.remainingQuota ?? null,
            });
            void fetchServerVtonQuota(true);
            return;
          }
          await runSynthesizeFallback('Chuyển kênh dự phòng.');
          return;
        }

        const {
          uploadUrl,
          objectKey: nextObjectKey,
          tempImageId: nextTempImageId,
          purgeAt,
          remainingQuota,
          dailyLimit,
        } = uploadUrlRes.data;

        setServerQuota((prev) => ({
          ...(prev ?? {}),
          remainingQuota,
          dailyLimit,
        }));

        // Step 2: Direct binary PUT to private MinIO bucket (`atelier-private-tryon`)
        setServerProgress({
          status: 'QUEUED',
          progressPct: 16,
          stageLabel:
            'Đang tải ảnh lên không gian riêng tư bảo mật 15 phút...',
          stepCurrent: 1,
          stepTotal: expectedSteps,
        });

        let directPutSucceeded = false;
        try {
          const uploadBytes = new Uint8Array(serverPortrait.bytes.byteLength);
          uploadBytes.set(serverPortrait.bytes);
          const putResponse = await fetch(uploadUrl, {
            method: 'PUT',
            headers: { 'Content-Type': serverPortrait.contentType },
            body: new Blob([uploadBytes.buffer], {
              type: serverPortrait.contentType,
            }),
            signal: controller.signal,
          });
          directPutSucceeded = putResponse.ok;
        } catch {
          directPutSucceeded = false;
        }

        if (controller.signal.aborted) return;

        if (!directPutSucceeded) {
          // Graceful fallback when browser CORS blocks direct MinIO PUT
          await runSynthesizeFallback(
            'Đang chuyển sang đường truyền xử lý trực tiếp.',
          );
          return;
        }

        tempImageId = nextTempImageId;
        objectKey = nextObjectKey;
        const uploadedPurgeAtMs = parseExpiryToMs(purgeAt);
        setServerPortrait((prev) =>
          prev
            ? {
                ...prev,
                uploadedTempImageId: nextTempImageId,
                uploadedObjectKey: nextObjectKey,
                uploadedPurgeAtMs,
              }
            : null,
        );
      }

      // Step 3: Create Server VTON Session (`POST /bff/v1/storefront/tryon/sessions`)
      setServerProgress({
        status: 'QUEUED',
        progressPct: 24,
        stageLabel: 'Đang chuẩn bị ảnh thử đồ AI chuẩn HD...',
        stepCurrent: 1,
        stepTotal: expectedSteps,
      });

      const sessionVisionHints = buildSynthesisVisionHints(
        portraitVisionResultRef.current,
        garmentVisionResultRef.current,
        synthesisGarments,
      );

      const sessionPayload: Record<string, unknown> = {
        tempImageId,
        objectKey,
        sha256Hash: serverPortrait.sha256Hash,
        mode: sessionMode,
        garmentCategory: activeGarmentCategory,
        requiresFullBodyFraming: needsFullBodyFraming,
        privacyConsent: true,
        ...(serverPortrait.poseLandmarks
          ? { poseLandmarks: serverPortrait.poseLandmarks }
          : {}),
        ...(sessionVisionHints ? { visionHints: sessionVisionHints } : {}),
        garments: synthesisGarments.map((g) => ({
          productId: g.productId,
          variantId: g.variantId,
          slot: g.slot,
          ...(g.garmentCategory ? { garmentCategory: g.garmentCategory } : {}),
          name: g.name,
          garmentImageUrl: g.garmentImageUrl,
          cleanGarmentUrl768x1024: g.garmentImageUrl,
          colorHex: g.colorHex,
          colorName: g.colorName,
        })),
      };

      if (onePieceSpec) {
        sessionPayload.onePieceProductId = onePieceSpec.productId;
        sessionPayload.onePieceVariantId = onePieceSpec.variantId;
      }
      if (upperSpec) {
        sessionPayload.upperProductId = upperSpec.productId;
        sessionPayload.upperVariantId = upperSpec.variantId;
      } else if (!onePieceSpec && !lowerSpec && outerwearSpec) {
        // Backwards compatibility when solo outerwear is submitted to legacy session handler
        sessionPayload.upperProductId = outerwearSpec.productId;
        sessionPayload.upperVariantId = outerwearSpec.variantId;
      }
      if (lowerSpec) {
        sessionPayload.lowerProductId = lowerSpec.productId;
        sessionPayload.lowerVariantId = lowerSpec.variantId;
      }
      if (outerwearSpec) {
        sessionPayload.outerwearProductId = outerwearSpec.productId;
        sessionPayload.outerwearVariantId = outerwearSpec.variantId;
      }

      const sessionRes = await apiFetch<Record<string, unknown>>(
        '/bff/v1/storefront/tryon/sessions',
        {
          method: 'POST',
          headers: getGuestHeader(),
          skipAuthRefresh: true,
          timeoutMs: 30_000,
          signal: controller.signal,
          body: JSON.stringify(sessionPayload),
        },
      );

      if (controller.signal.aborted) return;

      if (!sessionRes.ok || !sessionRes.data) {
        if (sessionRes.status === 404 && reuseExistingUpload) {
          // Cached tempImageId expired/purged on server — clear cached keys and retry fallback
          setServerPortrait((prev) =>
            prev
              ? {
                  ...prev,
                  uploadedTempImageId: undefined,
                  uploadedObjectKey: undefined,
                  uploadedPurgeAtMs: undefined,
                }
              : null,
          );
          await runSynthesizeFallback('Ảnh tạm đã hết hạn 15 phút.');
          return;
        }

        const errCode = (sessionRes.error?.code ?? 'SESSION_FAILED').toUpperCase();
        setServerRunning(false);
        setServerProgress(null);
        setServerErrorBanner({
          code: errCode,
          message:
            sessionRes.error?.message ||
            'Hệ thống thử đồ AI đang bận, vui lòng thử lại sau giây lát.',
          quotaRefunded: errCode === 'POSE_TOO_CLOSE',
          remainingQuota: serverQuota?.remainingQuota ?? null,
        });
        void fetchServerVtonQuota();
        return;
      }

      const sData = sessionRes.data;
      const remainingQuota = readNumberField(
        sData,
        'remainingQuota',
        'quotaRemaining',
      );
      if (remainingQuota !== null) {
        setServerQuota((prev) =>
          prev
            ? { ...prev, remainingQuota }
            : { remainingQuota, dailyLimit: Math.max(5, remainingQuota) },
        );
      }

      const sessionId =
        readStringField(sData, 'sessionId', 'jobId') ?? `sess-${Date.now()}`;
      const rawStatus = (readStringField(sData, 'status') ?? '').toUpperCase();
      const cacheHit =
        sData.cacheHit === true ||
        (readStringField(sData, 'providerUsed') ?? '').toUpperCase() ===
          'CACHE_HIT';
      const immediateResultUrl = readStringField(
        sData,
        'sanitizedMinioPresignedUrl',
        'resultUrl',
        'resultImageUrl',
      );

      // Immediate HTTP 200 CACHE_HIT (0đ, ZERO quota deduction!)
      if (rawStatus === 'COMPLETED' && immediateResultUrl) {
        const providerUsed =
          readStringField(sData, 'providerUsed') ??
          (cacheHit ? 'CACHE_HIT' : 'SMART_POSE_WARP');
        const expiresAtIso = readStringField(sData, 'purgeAt', 'expiresAt');
        const purgeAtMs = parseExpiryToMs(expiresAtIso);
        setServerResult({
          sessionId,
          resultUrl: immediateResultUrl,
          providerUsed,
          providerDisplayBadge:
            readStringField(sData, 'providerDisplayBadge', 'providerBadge') ??
            (cacheHit
              ? '⚡ Kết quả tức thì · Không trừ lượt'
              : '✦ Thử Ảnh Chuẩn HD'),
          cacheHit,
          expiresAtIso,
          purgeAtMs,
          remainingQuota,
          durationMs: readNumberField(sData, 'durationMs', 'totalDurationMs'),
          usedSynthesizeFallback: false,
        });
        setServerPurgeSeconds(
          Math.max(0, Math.floor((purgeAtMs - Date.now()) / 1000)),
        );
        setServerRunning(false);
        setServerProgress(null);
        void fetchServerVtonQuota();
        return;
      }

      // HTTP 202 QUEUED -> Authenticated Socket.io + HTTP Polling (`GET /bff/v1/storefront/tryon/sessions/:id`)
      monitorServerVtonSession({
        sessionId,
        pollEndpoint: `/bff/v1/storefront/tryon/sessions/${encodeURIComponent(sessionId)}`,
        totalSteps:
          Math.max(
            1,
            Math.round(readNumberField(sData, 'totalSteps') ?? expectedSteps),
          ),
        usedSynthesizeFallback: false,
        controller,
      });
    } catch (err) {
      if (isAbortError(err) || controller.signal.aborted) return;
      await runSynthesizeFallback('Kết nối tải trực tiếp tạm gián đoạn.');
    }
  }, [
    activeGarmentCategory,
    activeGarmentSpecs,
    cleanupServerVtonTransport,
    fetchServerVtonQuota,
    lightingPreset,
    monitorServerVtonSession,
    needsFullBodyFraming,
    serverPortrait,
    serverPrivacyConsent,
    serverQuota?.remainingQuota,
    synthesisGarments,
    tryOnMode,
  ]);

  // Mode & Wardrobe selection handlers (NEVER clear locked SessionPersonFrame!)
  const handleSwitchTryOnMode = useCallback(
    (nextMode: TryOnMode) => {
      setTryOnMode(nextMode);
      setViewingSavedLook(null);
      if (nextMode === TryOnMode.SINGLE) {
        const keep = focusedSpec ?? activeGarmentSpecs[0];
        if (keep) {
          setActiveSlots({
            [keep.slot]: {
              productId: keep.productId,
              variantIdx: keep.variantIdx,
            },
          });
          setFocusedSlot(keep.slot);
        }
        return;
      }

      setActiveSlots((prev) => {
        const next: ActiveSlots = { ...prev };
        const keys = Object.keys(next) as TryOnGarmentSlot[];
        if (keys.length >= 2) return next;

        const hasOnePiece = Boolean(next.onePiece);
        const hasUpper = Boolean(next.upper);
        const hasLower = Boolean(next.lower);
        const hasOuterwear = Boolean(next.outerwear);

        const findBySlot = (slot: TryOnGarmentSlot) =>
          allProducts.find((p) => inferGarmentSlot(p) === slot);

        if (hasOnePiece && !hasOuterwear) {
          const outer = findBySlot('outerwear');
          if (outer) next.outerwear = { productId: outer.id, variantIdx: 0 };
        } else if ((hasUpper || hasOuterwear) && !hasLower && !hasOnePiece) {
          const lower = findBySlot('lower');
          if (lower) next.lower = { productId: lower.id, variantIdx: 0 };
          if (!hasUpper && hasOuterwear) {
            const upper = findBySlot('upper');
            if (upper) next.upper = { productId: upper.id, variantIdx: 0 };
          }
        } else if (hasLower && !hasUpper && !hasOuterwear) {
          const upper = findBySlot('upper') ?? findBySlot('outerwear');
          if (upper) {
            next[inferGarmentSlot(upper)] = {
              productId: upper.id,
              variantIdx: 0,
            };
          }
        } else if (keys.length === 0) {
          const upper = findBySlot('upper') ?? allProducts[0];
          const lower = findBySlot('lower');
          if (upper) {
            next[inferGarmentSlot(upper)] = {
              productId: upper.id,
              variantIdx: 0,
            };
          }
          if (lower) next.lower = { productId: lower.id, variantIdx: 0 };
        }
        return next;
      });
    },
    [activeGarmentSpecs, allProducts, focusedSpec],
  );

  const handleWearProduct = useCallback(
    (product: ProductSpuDto) => {
      const slot = inferGarmentSlot(product);
      setCartNotice(null);
      setViewingSavedLook(null);
      if (!isCustomGarmentProductId(product.id)) {
        setGarmentVisionResult(null);
        garmentVisionResultRef.current = null;
        setMultiLayerVisionNotice(null);
      }

      if (tryOnMode === TryOnMode.SINGLE) {
        setActiveSlots({
          [slot]: { productId: product.id, variantIdx: 0 },
        });
        setFocusedSlot(slot);
        return;
      }

      setActiveSlots((prev) => {
        const next: ActiveSlots = { ...prev };
        if (slot === 'onePiece') {
          delete next.upper;
          delete next.lower;
          next.onePiece = { productId: product.id, variantIdx: 0 };
        } else if (slot === 'upper' || slot === 'lower') {
          delete next.onePiece;
          next[slot] = { productId: product.id, variantIdx: 0 };
        } else {
          next.outerwear = { productId: product.id, variantIdx: 0 };
        }
        return next;
      });
      setFocusedSlot(slot);
    },
    [tryOnMode],
  );

  const handleApplyEntireStudioOutfit = useCallback(() => {
    if (studioProducts.length === 0) return;
    const next: ActiveSlots = {};
    for (const product of studioProducts) {
      const slot = inferGarmentSlot(product);
      if (slot === 'onePiece') {
        delete next.upper;
        delete next.lower;
        next.onePiece = { productId: product.id, variantIdx: 0 };
      } else if (slot === 'upper' || slot === 'lower') {
        if (!next.onePiece) {
          next[slot] = { productId: product.id, variantIdx: 0 };
        }
      } else {
        next.outerwear = { productId: product.id, variantIdx: 0 };
      }
    }
    const keys = Object.keys(next) as TryOnGarmentSlot[];
    if (keys.length === 0) return;
    setActiveSlots(next);
    setFocusedSlot(keys[0]!);
    setViewingSavedLook(null);
    setTryOnMode(
      keys.length >= 2 ? TryOnMode.MIX_MATCH_OUTFIT : TryOnMode.SINGLE,
    );
  }, [studioProducts]);

  const handleRemoveSlot = useCallback(
    (slot: TryOnGarmentSlot) => {
      if (activeGarmentSpecs.length <= 1) return;
      setViewingSavedLook(null);
      setActiveSlots((prev) => {
        const next = { ...prev };
        delete next[slot];
        return next;
      });
      if (focusedSlot === slot) {
        const remaining = activeGarmentSpecs.find((s) => s.slot !== slot);
        if (remaining) setFocusedSlot(remaining.slot);
      }
    },
    [activeGarmentSpecs, focusedSlot],
  );

  const handleSelectColorSwatch = useCallback(
    (variantIdx: number) => {
      if (!focusedSpec) return;
      setViewingSavedLook(null);
      setActiveSlots((prev) => ({
        ...prev,
        [focusedSpec.slot]: {
          productId: focusedSpec.productId,
          variantIdx,
        },
      }));
    },
    [focusedSpec],
  );

  const handleSaveMeasurementsInline = useCallback(async () => {
    const parsedBust =
      editBustCm && Number(editBustCm) >= 50 ? Number(editBustCm) : undefined;
    const parsedWaist =
      editWaistCm && Number(editWaistCm) >= 40 ? Number(editWaistCm) : undefined;
    const parsedHip =
      editHipCm && Number(editHipCm) >= 50 ? Number(editHipCm) : undefined;

    setSizeRecLoading(true);
    let recSize: CanonicalSizeCode = 'M';
    let liveResult: ExtendedSizeRecommendResponse | null = null;

    if (focusedSpec?.product) {
      const payload: Record<string, unknown> = {
        productId: focusedSpec.product.id,
        productSlug: focusedSpec.product.slug,
        slug: focusedSpec.product.slug,
        heightCm: editHeightCm,
        weightKg: editWeightKg,
        fitPreference: editFitPref,
      };
      if (parsedBust) payload.bustCm = parsedBust;
      if (parsedWaist) payload.waistCm = parsedWaist;
      if (parsedHip) payload.hipCm = parsedHip;

      const res = await apiFetch<ExtendedSizeRecommendResponse>(
        '/bff/v1/storefront/size-recommend',
        {
          method: 'POST',
          skipAuthRefresh: true,
          timeoutMs: 6000,
          body: JSON.stringify(payload),
        },
      );
      if (res.ok && res.data) {
        liveResult = res.data;
        if (isCanonicalSizeCode(res.data.recommendedSize)) {
          recSize = res.data.recommendedSize;
        }
      }
    }

    const nextSharedProfile: SharedBodyProfileV1 = {
      heightCm: editHeightCm,
      weightKg: editWeightKg,
      ...(parsedBust ? { bustCm: parsedBust } : {}),
      ...(parsedWaist ? { waistCm: parsedWaist } : {}),
      ...(parsedHip ? { hipCm: parsedHip } : {}),
      fitPreference: editFitPref,
      recommendedSize: recSize,
      updatedAt: Date.now(),
    };

    saveSharedBodyProfile(nextSharedProfile);
    // Keep Outfit Studio profile mirrored ONLY on explicit user save
    const studioMirror: StudioSizeProfile = {
      heightCm: editHeightCm,
      weightKg: editWeightKg,
      bustCm: parsedBust ?? liveResult?.estimatedMeasurements?.bustCm ?? 84,
      waistCm: parsedWaist ?? liveResult?.estimatedMeasurements?.waistCm ?? 66,
      hipCm: parsedHip ?? liveResult?.estimatedMeasurements?.hipCm ?? 90,
      fitPreference: mapProfileFitToApiFit(editFitPref),
      recommendedSize: recSize,
      updatedAt: new Date(nextSharedProfile.updatedAt).toISOString(),
    };
    saveStudioSizeProfile(studioMirror);

    setBodyProfile(nextSharedProfile);
    if (liveResult) {
      setSizeRecommendation(liveResult);
    }
    setSelectedSizeCode(recSize);
    setSizeRecLoading(false);
    setShowMeasureEditor(false);
    setShowFitVisualizer(Boolean(liveResult));
    showAtelierToast(
      liveResult?.crowdAdjusted && liveResult.crowdAdjustmentReason
        ? `Size ${recSize} — ${liveResult.crowdAdjustmentReason}`
        : `Đã lưu số đo ${editHeightCm}cm · ${editWeightKg}kg — đồng bộ Size ${recSize} vào giỏ hàng.`,
      'gold',
    );
  }, [
    editBustCm,
    editFitPref,
    editHeightCm,
    editHipCm,
    editWaistCm,
    editWeightKg,
    focusedSpec?.product,
  ]);

  // Compact Compare Bar Actions — STRICT P0-3 INVARIANT:
  // NEVER fall back to `personFrame.dataUrl` or `serverPortrait.previewDataUrl`!
  const resolvedAfterUrl =
    viewingSavedLook?.resultDataUrl ??
    (engineMode === 'server_vton'
      ? serverResult?.resultUrl ?? null
      : synthesisResult?.resultDataUrl ?? null);

  const referenceBeforeUrl =
    engineMode === 'server_vton'
      ? serverPortrait?.previewDataUrl ?? null
      : personFrame?.dataUrl ?? null;

  const hasValidAiResult = Boolean(
    resolvedAfterUrl &&
      referenceBeforeUrl &&
      resolvedAfterUrl !== referenceBeforeUrl &&
      (engineMode === 'server_vton' ? !serverErrorBanner : !synthesisError),
  );

  const canSaveCurrent = Boolean(
    hasValidAiResult &&
      (engineMode === 'server_vton'
        ? Boolean(serverResult?.resultUrl && !serverRunning)
        : Boolean(
            isShowingResultStage &&
              synthesisResult?.resultDataUrl &&
              !synthesizing,
          )) &&
      savedLooks.length < MAX_SAVED_LOOKS,
  );

  const handleRetrySynthesis = useCallback(() => {
    if (synthesizing) return;
    setSynthesisError(null);
    setViewingSavedLook(null);
    setSynthesisRetryNonce((prev) => prev + 1);
  }, [synthesizing]);

  // Vision Feature 2: Smart Custom Garment Analyze (updates sleeveStyle for cleaner CatVTON mask)
  const runCustomGarmentVisionInspect = useCallback(
    async (params: {
      productId: string;
      imageSource: string;
      currentSleeveStyle?: GarmentSleeveStyle;
      targetCategory?: TryOnGarmentCategory;
      precomputedVision?: TryOnVisionInspectResponse | null;
    }) => {
      if (garmentVisionAbortRef.current) {
        garmentVisionAbortRef.current.abort();
      }

      if (params.precomputedVision?.garmentAnalysis) {
        garmentVisionResultRef.current = params.precomputedVision;
        setGarmentVisionDismissed(false);
        setGarmentVisionLoading(false);
        setGarmentVisionResult(params.precomputedVision);
        const detectedSleeve = params.precomputedVision.garmentAnalysis.sleeveStyle;
        if (
          detectedSleeve &&
          detectedSleeve !== (params.currentSleeveStyle ?? 'short_sleeve')
        ) {
          setCustomGarmentMetaMap((prev) => ({
            ...prev,
            [params.productId]: {
              ...(prev[params.productId] ?? {}),
              sleeveStyle: detectedSleeve,
            },
          }));
        }
        return;
      }

      const controller = new AbortController();
      garmentVisionAbortRef.current = controller;
      setGarmentVisionDismissed(false);
      setGarmentVisionLoading(true);
      setGarmentVisionResult(null);
      garmentVisionResultRef.current = null;

      let runPromise: Promise<TryOnVisionInspectResponse | null> | null = null;
      runPromise = (async (): Promise<TryOnVisionInspectResponse | null> => {
        try {
          const prepared = await prepareVisionDataUrlFromImageSource(
            params.imageSource,
            640,
          );
          if (controller.signal.aborted || !prepared) {
            return null;
          }
          const res = await inspectTryOnVision(
            {
              task: 'GARMENT_ANALYZE',
              imageDataUrl: prepared,
              ...(params.targetCategory
                ? { targetCategory: params.targetCategory }
                : {}),
            },
            { signal: controller.signal },
          );
          if (controller.signal.aborted) return null;
          if (res?.garmentAnalysis) {
            garmentVisionResultRef.current = res;
            setGarmentVisionResult(res);
            const detectedSleeve = res.garmentAnalysis.sleeveStyle;
            if (
              detectedSleeve &&
              detectedSleeve !== (params.currentSleeveStyle ?? 'short_sleeve')
            ) {
              setCustomGarmentMetaMap((prev) => ({
                ...prev,
                [params.productId]: {
                  ...(prev[params.productId] ?? {}),
                  sleeveStyle: detectedSleeve,
                },
              }));
            }
            return res;
          }
          return null;
        } finally {
          if (garmentVisionPromiseRef.current === runPromise) {
            garmentVisionPromiseRef.current = null;
          }
          if (!controller.signal.aborted) {
            setGarmentVisionLoading(false);
          }
        }
      })();

      garmentVisionPromiseRef.current = runPromise;
      await runPromise;
    },
    [],
  );

  // Vision Feature 3: AI Stylist Critique on Synthesized Try-On Result
  useEffect(() => {
    if (stylistVisionAbortRef.current) {
      stylistVisionAbortRef.current.abort();
      stylistVisionAbortRef.current = null;
    }
    setStylistVisionLoading(false);
    setStylistVisionResult(null);
    setStylistVisionOpen(false);
  }, [resolvedAfterUrl]);

  const activeMotionGarmentKey = useMemo(
    () =>
      activeGarmentSpecs
        .map((spec) => `${spec.slot}:${spec.productId}:${spec.variantId}`)
        .join('|'),
    [activeGarmentSpecs],
  );

  // Zero-PII RAM-only: purge 2.5D Motion Reel whenever garment, portrait, result, mode, or modal changes
  useEffect(() => {
    clearMotionReelState();
  }, [
    activeMotionGarmentKey,
    clearMotionReelState,
    engineMode,
    isActive,
    personFrame?.frameHash,
    resolvedAfterUrl,
    serverPortrait?.sha256Hash,
  ]);

  const cloudI2vReady = Boolean(capabilities?.cloudI2vReady);
  const activeMotionEngineMode: 'offline_2_5d' | 'cloud_i2v' = cloudI2vReady
    ? motionEngineMode
    : 'offline_2_5d';

  const handleGenerateMotionReel = useCallback(
    async (
      presetOverride?: MotionReelPreset,
      modeOverride?: 'offline_2_5d' | 'cloud_i2v',
    ) => {
      if (!hasValidAiResult || !resolvedAfterUrl) return;
      const targetPreset = presetOverride ?? motionPreset;
      const targetMode = modeOverride ?? activeMotionEngineMode;
      const isCloudI2v = targetMode === 'cloud_i2v';

      if (motionReelAbortRef.current) {
        motionReelAbortRef.current.abort();
      }
      const controller = new AbortController();
      motionReelAbortRef.current = controller;
      setMotionReelLoading(true);
      setMotionReelError(null);

      const motionPromptByPreset: Record<MotionReelPreset, string> = {
        editorial_sway: 'subtle runway turn and natural fabric sway',
        runway_zoom:
          'slow haute couture catwalk step forward with natural cloth drape',
        gentle_breeze:
          'gentle studio breeze rippling fabric naturally while standing poised',
      };

      try {
        const clothType = resolveMotionReelClothType(
          focusedSpec,
          activeGarmentSpecs,
        );
        const result = await requestOfflineMotionReel({
          imageDataUrl: resolvedAfterUrl,
          clothType,
          preset: targetPreset,
          durationSeconds: 3.0,
          fps: isCloudI2v ? 12 : 18,
          outputFormat: isCloudI2v ? 'mp4' : 'webp',
          mode: targetMode,
          ...(isCloudI2v
            ? { motionPrompt: motionPromptByPreset[targetPreset] }
            : {}),
          headers: getGuestHeader(),
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        setMotionReel(result);
        setMotionViewMode('motion');
        showAtelierToast(
          result.contentType.startsWith('video/') || result.mode === 'cloud_i2v'
            ? 'Đã tạo Video AI Thật trên Cloud GPU (0₫ · chỉ giữ tạm trên RAM).'
            : 'Đã tạo Ảnh Động 2.5D Lookbook offline (0₫ · chỉ giữ tạm trên RAM).',
          'gold',
        );
      } catch (err) {
        if (isAbortError(err) || controller.signal.aborted) return;
        const message =
          err instanceof TryOnSynthesisError || err instanceof Error
            ? err.message
            : isCloudI2v
              ? 'Cloud GPU tạo Video AI Thật tạm thời chưa sẵn sàng. Bạn có thể dùng chế độ 2.5D Offline (0₫) ngay bên cạnh.'
              : 'Dịch vụ tạo Ảnh Động 2.5D offline hiện tạm bận. Ảnh thử đồ tĩnh HD của bạn vẫn được giữ nguyên.';
        setMotionReelError(message);
      } finally {
        if (motionReelAbortRef.current === controller) {
          motionReelAbortRef.current = null;
        }
        if (!controller.signal.aborted) {
          setMotionReelLoading(false);
        }
      }
    },
    [
      activeGarmentSpecs,
      activeMotionEngineMode,
      focusedSpec,
      hasValidAiResult,
      motionPreset,
      resolvedAfterUrl,
    ],
  );

  const handleDownloadMotionReel = useCallback(() => {
    if (!motionReel?.motionDataUrl || typeof document === 'undefined') {
      return;
    }
    const isVideo =
      motionReel.contentType.startsWith('video/') ||
      motionReel.format === 'mp4';
    const downloadFileName = isVideo
      ? `tryvibe-catwalk-ai-${motionReel.preset}.mp4`
      : `tryvibe-lookbook-2.5d-${motionReel.preset}.webp`;

    const bytes = dataUrlToUint8Array(motionReel.motionDataUrl);
    if (!bytes || bytes.byteLength === 0) {
      const fallbackAnchor = document.createElement('a');
      fallbackAnchor.href = motionReel.motionDataUrl;
      fallbackAnchor.download = downloadFileName;
      document.body.appendChild(fallbackAnchor);
      fallbackAnchor.click();
      document.body.removeChild(fallbackAnchor);
      return;
    }
    const blobBuffer = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(blobBuffer).set(bytes);
    const blob = new Blob([blobBuffer], {
      type: motionReel.contentType || (isVideo ? 'video/mp4' : 'image/webp'),
    });
    const blobUrl = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = blobUrl;
    anchor.download = downloadFileName;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    window.setTimeout(() => {
      URL.revokeObjectURL(blobUrl);
    }, 1500);
  }, [motionReel]);

  const handleRequestStylistVisionReview = useCallback(async () => {
    if (stylistVisionLoading || !resolvedAfterUrl) return;
    if (stylistVisionResult?.stylistCritique) {
      setStylistVisionOpen((prev) => !prev);
      return;
    }

    if (stylistVisionAbortRef.current) {
      stylistVisionAbortRef.current.abort();
    }
    const controller = new AbortController();
    stylistVisionAbortRef.current = controller;
    setStylistVisionLoading(true);

    try {
      const prepared = await prepareVisionDataUrlFromImageSource(
        resolvedAfterUrl,
        640,
      );
      if (controller.signal.aborted) return;
      if (!prepared) {
        showAtelierToast(
          'Không thể đọc khung ảnh kết quả để nhận xét lúc này.',
          'warning',
        );
        return;
      }

      const primarySpec = focusedSpec ?? activeGarmentSpecs[0] ?? null;
      const summaryParts = [
        primarySpec?.name || activeGarmentSummaryText || 'Thiết kế TryVibe',
        primarySpec?.colorName ? `màu ${primarySpec.colorName}` : '',
        activeGarmentCategory,
      ].filter(Boolean);
      const garmentSummary = summaryParts.join(' · ').slice(0, 240);

      const res = await inspectTryOnVision(
        {
          task: 'RESULT_STYLIST',
          imageDataUrl: prepared,
          privacyConsent: true,
          garmentSummary,
          targetCategory: activeGarmentCategory,
        },
        { signal: controller.signal },
      );

      if (controller.signal.aborted) return;
      if (res?.stylistCritique) {
        setStylistVisionResult(res);
        setStylistVisionOpen(true);
      } else {
        showAtelierToast(
          'AI Stylist tạm thời bận — bạn vẫn có thể lưu ảnh hoặc đặt mua ngay.',
          'warning',
        );
      }
    } finally {
      if (!controller.signal.aborted) {
        setStylistVisionLoading(false);
      }
    }
  }, [
    activeGarmentCategory,
    activeGarmentSpecs,
    activeGarmentSummaryText,
    focusedSpec,
    resolvedAfterUrl,
    stylistVisionLoading,
    stylistVisionResult,
  ]);

  const handleGarmentPayloadDrop = useCallback(
    (
      payload: TryOnDragGarmentPayload,
      precomputedVision?: TryOnVisionInspectResponse | null,
    ) => {
      const matched =
        extendedProductById.get(payload.productId) ??
        (payload.slug
          ? allProducts.find((p) => p.slug === payload.slug)
          : undefined);
      if (matched) {
        handleWearProduct(matched);
        if (isCustomGarmentProductId(matched.id) && payload.imageUrl) {
          setMultiLayerVisionNotice(null);
          void runCustomGarmentVisionInspect({
            productId: matched.id,
            imageSource: payload.garmentStudioDataUrl ?? payload.imageUrl,
            currentSleeveStyle: payload.sleeveStyle,
            targetCategory: payload.garmentCategory,
            precomputedVision,
          });
        }
        showAtelierToast(`Đã chọn "${matched.name}" để ướm thử!`, 'gold');
        return;
      }

      if (payload.imageUrl) {
        setMultiLayerVisionNotice(null);
        const customProd = synthesizeCustomGarmentProduct(payload);
        if (
          payload.garmentRgbaDataUrl ||
          payload.garmentStudioDataUrl ||
          payload.sleeveStyle ||
          payload.garmentBounds
        ) {
          setCustomGarmentMetaMap((prev) => ({
            ...prev,
            [customProd.id]: {
              garmentRgbaDataUrl: payload.garmentRgbaDataUrl,
              garmentStudioDataUrl: payload.garmentStudioDataUrl,
              sleeveStyle: payload.sleeveStyle,
              garmentBounds: payload.garmentBounds,
            },
          }));
        }
        setCustomGarmentProducts((prev) => [
          customProd,
          ...prev.filter((p) => p.id !== customProd.id),
        ]);
        handleWearProduct(customProd);
        void runCustomGarmentVisionInspect({
          productId: customProd.id,
          imageSource: payload.garmentStudioDataUrl ?? payload.imageUrl,
          currentSleeveStyle: payload.sleeveStyle,
          targetCategory: payload.garmentCategory,
          precomputedVision,
        });
        showAtelierToast(
          `Đã đặt "${customProd.name}" vào gương thử đồ AI!`,
          'gold',
        );
        return;
      }

      showAtelierToast(
        `Đã nhận "${payload.name}" — chọn mẫu tương ứng trong Tủ đồ Atelier.`,
        'gold',
      );
    },
    [
      allProducts,
      extendedProductById,
      handleWearProduct,
      runCustomGarmentVisionInspect,
    ],
  );

  const handleMultiLayerGarmentPayloadsDrop = useCallback(
    (
      payloads: TryOnDragGarmentPayload[],
      scanRes?: TryOnMultiLayerScanResponse | null,
    ) => {
      if (payloads.length <= 1) {
        if (payloads[0]) {
          handleGarmentPayloadDrop(payloads[0]);
        }
        return;
      }

      const createdProducts: ProductSpuDto[] = [];
      const nextSlots: ActiveSlots = {};
      const metaPatch: Record<
        string,
        {
          garmentRgbaDataUrl?: string;
          garmentStudioDataUrl?: string;
          sleeveStyle?: GarmentSleeveStyle;
          garmentBounds?: NormalizedGarmentBounds;
        }
      > = {};

      for (const payload of payloads) {
        const slot: TryOnGarmentSlot = payload.slot ?? 'upper';
        const customProd = synthesizeCustomGarmentProduct({
          ...payload,
          slot,
        });
        createdProducts.push(customProd);
        nextSlots[slot] = { productId: customProd.id, variantIdx: 0 };
        metaPatch[customProd.id] = {
          garmentRgbaDataUrl: payload.garmentRgbaDataUrl,
          garmentStudioDataUrl: payload.garmentStudioDataUrl ?? payload.imageUrl,
          sleeveStyle: payload.sleeveStyle,
          garmentBounds: payload.garmentBounds,
        };
      }

      const slotKeys = Object.keys(nextSlots) as TryOnGarmentSlot[];
      if (slotKeys.length <= 1) {
        if (payloads[0]) {
          handleGarmentPayloadDrop(payloads[0]);
        }
        return;
      }

      setCustomGarmentMetaMap((prev) => ({
        ...prev,
        ...metaPatch,
      }));
      setCustomGarmentProducts((prev) => {
        const newIds = new Set(createdProducts.map((p) => p.id));
        return [...createdProducts, ...prev.filter((p) => !newIds.has(p.id))];
      });
      setTryOnMode(TryOnMode.MIX_MATCH_OUTFIT);
      setActiveSlots(nextSlots);
      setFocusedSlot(slotKeys[0]!);
      setViewingSavedLook(null);
      setCartNotice(null);
      setGarmentVisionDismissed(false);
      setGarmentVisionLoading(false);
      setGarmentVisionResult(null);
      garmentVisionResultRef.current = null;
      setMultiLayerVisionNotice({
        layerCount: slotKeys.length,
        labels: payloads.map(
          (p) => `${SLOT_LABELS[p.slot ?? 'upper']}: ${p.name}`,
        ),
        aiProvider: scanRes?.aiProvider,
      });

      showAtelierToast(
        `Qwen3.5 Vision đã tự động bóc tách ${slotKeys.length} lớp trang phục từ ảnh mẫu`,
        'gold',
      );
    },
    [handleGarmentPayloadDrop],
  );

  const applyModalCustomGarmentInput = useCallback(
    async (input: {
      file?: File;
      imageUrl?: string;
      suggestedName?: string;
    }) => {
      try {
        setGarmentVisionDismissed(false);
        setGarmentVisionLoading(true);

        const preparedDataUrl = await prepareVisionDataUrlFromCustomInput(
          input,
          768,
        );

        let fallbackVisionRes: TryOnVisionInspectResponse | null = null;
        if (preparedDataUrl) {
          const summaryHint = input.suggestedName?.trim().slice(0, 240);
          let scanRes = await scanMultiLayerGarmentSet({
            imageDataUrl: preparedDataUrl,
            ...(summaryHint ? { garmentSummary: summaryHint } : {}),
          });

          if (!scanRes) {
            fallbackVisionRes = await inspectTryOnVision({
              task: 'GARMENT_ANALYZE',
              imageDataUrl: preparedDataUrl,
              ...(summaryHint ? { garmentSummary: summaryHint } : {}),
            });
            const detectedLayers =
              fallbackVisionRes?.garmentAnalysis?.detectedLayers ?? [];
            if (detectedLayers.length > 1) {
              scanRes = await scanMultiLayerGarmentSet({
                imageDataUrl: preparedDataUrl,
                targetSlots: detectedLayers.map((l) => l.slot).slice(0, 3),
                ...(summaryHint ? { garmentSummary: summaryHint } : {}),
              });
            }
          }

          if (scanRes?.ok && scanRes.layers.length > 1) {
            const multiPayloads = mapMultiLayerScanToGarmentPayloads(
              scanRes,
              input.suggestedName,
            );
            if (multiPayloads.length > 1) {
              setGarmentVisionLoading(false);
              handleMultiLayerGarmentPayloadsDrop(multiPayloads, scanRes);
              return;
            }
          }
        }

        const customPayload = await cleanAndNormalizeCustomGarmentImage(
          {
            file: input.file,
            imageUrl: input.imageUrl,
            suggestedName: input.suggestedName,
            preferredSlot: focusedSlot,
          },
          getGuestHeader(),
        );
        handleGarmentPayloadDrop(customPayload, fallbackVisionRes);
      } catch (err) {
        setGarmentVisionLoading(false);
        showAtelierToast(
          err instanceof Error
            ? err.message
            : 'Không thể đọc ảnh trang phục vừa chọn.',
          'warning',
        );
      }
    },
    [focusedSlot, handleGarmentPayloadDrop, handleMultiLayerGarmentPayloadsDrop],
  );

  // Global Ctrl+V clipboard paste inside VirtualTryOnModal (Static HD / Server VTON) -> Multi-layer Vision scan + fallback
  useEffect(() => {
    if (
      !isActive ||
      typeof window === 'undefined' ||
      engineMode === 'live_webrtc' ||
      modalScannerOpen ||
      (engineMode === 'ar_mirror' && inputTab === 'upload' && !personFrame)
    ) {
      return undefined;
    }
    const onModalPaste = (event: ClipboardEvent) => {
      const activeEl = document.activeElement as HTMLElement | null;
      if (
        activeEl &&
        (activeEl.tagName === 'INPUT' ||
          activeEl.tagName === 'TEXTAREA' ||
          activeEl.isContentEditable)
      ) {
        return;
      }
      const extracted = extractDroppedOrPastedImageSource(event.clipboardData);
      if (!extracted) return;
      event.preventDefault();
      void applyModalCustomGarmentInput(extracted);
    };
    window.addEventListener('paste', onModalPaste);
    return () => window.removeEventListener('paste', onModalPaste);
  }, [
    applyModalCustomGarmentInput,
    engineMode,
    inputTab,
    isActive,
    modalScannerOpen,
    personFrame,
  ]);

  const handleSelectParsedSuggestion = useCallback(
    (suggestion: CatalogSuggestionItem, _layer: ParsedGarmentLayer) => {
      const matched =
        extendedProductById.get(suggestion.spuId) ??
        allProducts.find((p) => p.slug === suggestion.slug);
      if (matched) {
        handleWearProduct(matched);
        showAtelierToast(
          `Đã chọn gợi ý "${matched.name}" từ tách lớp AI!`,
          'gold',
        );
        return;
      }
      showAtelierToast(
        `Gợi ý "${suggestion.title}" đang đồng bộ từ kho TryVibe.`,
        'gold',
      );
    },
    [allProducts, extendedProductById, handleWearProduct],
  );

  const handleLiveSnapshotCaptured = useCallback(
    (snapshot: {
      dataUrl: string;
      title: string;
      garmentSummary: string;
      productId?: string;
      variantId?: string;
      colorName?: string;
      source?: 'live_video';
    }) => {
      const primary = focusedSpec ?? activeGarmentSpecs[0] ?? null;
      const { looks } = pipMirrorStore.pushSavedLook({
        id: `live-snap-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        title: snapshot.title,
        subtitle: `Live WebRTC · Size ${selectedSizeCode}`,
        priceVnd: totalOutfitPriceVnd || primary?.priceVnd || 0,
        resultDataUrl: snapshot.dataUrl,
        createdAt: Date.now(),
        garmentSummary: snapshot.garmentSummary,
        source: 'live_video',
        productId: snapshot.productId ?? primary?.productId,
        variantId: snapshot.variantId ?? primary?.variantId,
        skuId: primary?.skuId,
        slug: primary?.slug,
      });
      showAtelierToast(
        `Đã lưu Look Live Video vào khay đối chiếu (${looks.length}/${MAX_SAVED_LOOKS}) — Đối chiếu & thêm vào giỏ ngay!`,
        'gold',
      );
    },
    [activeGarmentSpecs, focusedSpec, selectedSizeCode, totalOutfitPriceVnd],
  );

  const handleMinimizeToPip = useCallback(() => {
    const primary = focusedSpec ?? activeGarmentSpecs[0] ?? null;
    const primaryMeta = primary ? customGarmentMetaMap[primary.productId] : undefined;
    const primaryVariant = primary
      ? primary.product.variants[primary.variantIdx] ?? primary.product.variants[0]
      : undefined;
    pipMirrorStore.minimizeFromModal({
      activeGarment: primary
        ? {
            productId: primary.productId,
            variantId: primary.variantId,
            skuId: primary.skuId,
            slug: primary.slug,
            name: primary.name,
            imageUrl: primary.garmentImageUrl,
            garmentRgbaDataUrl:
              primaryMeta?.garmentRgbaDataUrl ||
              primaryVariant?.tryonFlatPreviewUrl ||
              primary.product.tryonFlatAssetUrl ||
              undefined,
            garmentStudioDataUrl:
              primaryMeta?.garmentStudioDataUrl ||
              primaryVariant?.studioLayerUrl ||
              primary.garmentImageUrl,
            sleeveStyle: primaryMeta?.sleeveStyle,
            garmentBounds: primaryMeta?.garmentBounds,
            colorName: primary.colorName,
            colorHex: primary.colorHex,
            priceVnd: primary.priceVnd,
            slot: primary.slot,
            garmentCategory: resolveGarmentCategoryForSpec(primary),
          }
        : null,
      personFrame,
      privacyConsent,
      resultDataUrl: hasValidAiResult ? resolvedAfterUrl : null,
      providerBadge: hasValidAiResult ? formatProviderBadge(synthesisResult) : null,
      lightingPreset,
      capabilities,
      mode:
        engineMode === 'live_webrtc'
          ? 'live_webrtc'
          : 'offline_hd',
    });
    if (onMinimizeToPip) {
      onMinimizeToPip();
    } else if (onClose) {
      onClose();
    }
  }, [
    activeGarmentSpecs,
    capabilities,
    customGarmentMetaMap,
    engineMode,
    focusedSpec,
    hasValidAiResult,
    lightingPreset,
    onClose,
    onMinimizeToPip,
    personFrame,
    privacyConsent,
    resolvedAfterUrl,
    synthesisResult,
  ]);

  const handleSaveCurrentLook = useCallback(() => {
    const activeResultUrl =
      engineMode === 'server_vton'
        ? serverResult?.resultUrl
        : synthesisResult?.resultDataUrl;
    if (!activeResultUrl) return;
    if (savedLooks.length >= MAX_SAVED_LOOKS) {
      showAtelierToast(
        'Khay đối chiếu đã đủ 3/3 bộ — xóa bớt 1 bộ để lưu thêm.',
        'warning',
      );
      return;
    }

    const title =
      activeGarmentSpecs.length >= 2
        ? `Bộ phối ${activeGarmentSpecs.length} món`
        : focusedSpec?.name ?? 'Thiết kế Atelier';
    const subtitle = focusedSpec
      ? `${focusedSpec.colorName} · Size ${selectedSizeCode}`
      : `Size ${selectedSizeCode}`;

    const { looks } = pipMirrorStore.pushSavedLook({
      id: `look-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      title,
      subtitle,
      priceVnd: totalOutfitPriceVnd,
      resultDataUrl: activeResultUrl,
      createdAt: Date.now(),
      garmentSummary: activeGarmentSummaryText || title,
      source: 'static_tryon',
      productId: focusedSpec?.productId,
      variantId: focusedSpec?.variantId,
      skuId: focusedSpec?.skuId,
      slug: focusedSpec?.slug,
    });
    showAtelierToast(
      `Đã lưu "${title}" vào khay đối chiếu (${looks.length}/${MAX_SAVED_LOOKS}).`,
      'gold',
    );
  }, [
    activeGarmentSpecs.length,
    activeGarmentSummaryText,
    engineMode,
    focusedSpec,
    savedLooks.length,
    selectedSizeCode,
    serverResult?.resultUrl,
    synthesisResult?.resultDataUrl,
    totalOutfitPriceVnd,
  ]);

  const handleRemoveSavedLook = useCallback((id: string) => {
    pipMirrorStore.removeSavedLook(id);
    setViewingSavedLook((prev) => (prev?.id === id ? null : prev));
  }, []);

  const handleRetakeFullBody = useCallback(() => {
    if (activeAbortControllerRef.current) {
      activeAbortControllerRef.current.abort();
      activeAbortControllerRef.current = null;
    }
    clearMotionReelState();
    synthesisReqIdRef.current += 1;
    setSynthesizing(false);
    setSynthesisProgress(null);
    setSynthesisError(null);
    setViewingSavedLook(null);
    setSynthesisResult(null);
    sessionPersonStore.clearFrame(false);
    setPersonFrame(null);
    userPickedEngineRef.current = true;
    setEngineMode('ar_mirror');
    setInputTab('camera');
  }, [clearMotionReelState]);

  const isHalfBodyMismatchForFullGarment = Boolean(
    personFrame &&
      needsFullBodyFraming &&
      personFrame.isFullBodyCaptured === false,
  );

  const handleRetakePhoto = useCallback(() => {
    clearMotionReelState();
    if (engineMode === 'server_vton') {
      cleanupServerVtonTransport();
      setServerRunning(false);
      setServerProgress(null);
      setServerResult(null);
      setServerErrorBanner(null);
      setServerPortrait(null);
      setServerFileError(null);
      setServerPurgedNotice(false);
      setViewingSavedLook(null);
      return;
    }
    if (activeAbortControllerRef.current) {
      activeAbortControllerRef.current.abort();
      activeAbortControllerRef.current = null;
    }
    synthesisReqIdRef.current += 1;
    setSynthesizing(false);
    setSynthesisProgress(null);
    setSynthesisError(null);
    setViewingSavedLook(null);
    setSynthesisResult(null);
    sessionPersonStore.clearFrame(false);
    setPersonFrame(null);
  }, [cleanupServerVtonTransport, clearMotionReelState, engineMode]);

  const handleDownloadResult = useCallback(() => {
    const downloadUrl =
      viewingSavedLook?.resultDataUrl ??
      (hasValidAiResult ? resolvedAfterUrl : null);
    if (!downloadUrl || typeof document === 'undefined') {
      return;
    }
    const anchor = document.createElement('a');
    anchor.href = downloadUrl;
    anchor.download = `tryvibe-atelier-tryon-${selectedSizeCode.toLowerCase()}.webp`;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
  }, [hasValidAiResult, resolvedAfterUrl, selectedSizeCode, viewingSavedLook?.resultDataUrl]);

  // High-Conversion Sticky Buy CTA -> adds exact SKU (color + size) to cart, fires `fromAiTryOn: true` / `THEM_GIO_SAU_THU` AI Funnel telemetry & opens QuickBagDrawer
  const handleAddToBag = useCallback(
    async (overrideSpecs?: ActiveGarmentSpec[]) => {
      const rawSpecs =
        overrideSpecs && overrideSpecs.length > 0
          ? overrideSpecs
          : activeGarmentSpecs;
      const specsToAdd = rawSpecs.filter(
        (item) => !isCustomGarmentProductId(item.productId),
      );
      if (specsToAdd.length === 0) {
        if (rawSpecs.length > 0) {
          showAtelierToast(
            'Bạn đang thử ảnh trang phục bên ngoài — hãy chọn thiết kế TryVibe tương đồng trong Tủ đồ để đặt mua.',
            'gold',
          );
        }
        return;
      }
      if (addingToCart) return;
      setAddingToCart(true);
      setCartNotice(null);

      const activeTryOnSessionId =
        engineMode === 'server_vton'
          ? serverResult?.sessionId ?? undefined
          : synthesisResult?.jobId ?? undefined;

      try {
        const res =
          specsToAdd.length >= 2
            ? await apiFetch<CartDto>('/bff/v1/cart/outfit-bundle', {
                method: 'POST',
                headers: getGuestHeader(),
                timeoutMs: 6000,
                body: JSON.stringify({
                  ...(activeTryOnSessionId
                    ? { sessionId: activeTryOnSessionId }
                    : {}),
                  items: specsToAdd.map((item) => ({
                    skuId: item.skuId,
                    productId: item.productId,
                    variantId: item.variantId,
                    sizeCode: selectedSizeCode,
                    quantity: 1,
                    slot: mapSlotToOutfitSlot(item.slot),
                    fromAiTryOn: true,
                    tuPhongThuDoAi: true,
                    ...(activeTryOnSessionId
                      ? { sessionId: activeTryOnSessionId }
                      : {}),
                  })),
                }),
              })
            : await apiFetch<CartDto>('/bff/v1/cart/items', {
                method: 'POST',
                headers: getGuestHeader(),
                timeoutMs: 6000,
                body: JSON.stringify({
                  skuId: specsToAdd[0]!.skuId,
                  productId: specsToAdd[0]!.productId,
                  variantId: specsToAdd[0]!.variantId,
                  sizeCode: selectedSizeCode,
                  quantity: 1,
                  slot: mapSlotToOutfitSlot(specsToAdd[0]!.slot),
                  fromAiTryOn: true,
                  tuPhongThuDoAi: true,
                  ...(activeTryOnSessionId
                    ? { sessionId: activeTryOnSessionId }
                    : {}),
                }),
              });

        if (res.status === 401) {
          clearStoredSession();
          const returnPath = getCurrentReturnPath();
          if (specsToAdd.length >= 2) {
            requireStorefrontAuthForService({
              type: 'ADD_OUTFIT_BUNDLE',
              items: specsToAdd.map((item) => ({
                skuId: item.skuId,
                productId: item.productId,
                variantId: item.variantId,
                slot: mapSlotToOutfitSlot(item.slot),
                qty: 1,
                fromAiTryon: true,
              })),
              productTitle: `Bộ phối ${specsToAdd.length} thiết kế Try-On`,
              thumbnailUrl: specsToAdd[0]?.garmentImageUrl || undefined,
              openCartDrawer: true,
              returnPath,
              createdAt: Date.now(),
            });
          } else {
            const target = specsToAdd[0]!;
            requireStorefrontAuthForService({
              type: 'ADD_TO_CART',
              productId: target.productId,
              variantId: target.variantId,
              skuId: target.skuId,
              sizeCode: selectedSizeCode,
              colorName: target.colorName,
              slot: mapSlotToOutfitSlot(target.slot),
              fromAiTryon: true,
              quantity: 1,
              unitPriceVnd: target.priceVnd,
              productTitle: target.name,
              thumbnailUrl: target.garmentImageUrl || undefined,
              openCartDrawer: true,
              returnPath,
              createdAt: Date.now(),
            });
          }
          setCartNotice(
            'Vui lòng đăng nhập thành viên TryVibe để lưu thiết kế vào giỏ hàng.',
          );
          return;
        }

        if (!res.ok || !res.data) {
          const errorMessage =
            res.error?.message ||
            (res.status === 409
              ? 'Sản phẩm hoặc kích cỡ này hiện đã hết hàng hoặc vượt quá tồn kho khả dụng.'
              : res.status === 400
                ? 'Thông tin sản phẩm hoặc kích cỡ không hợp lệ. Vui lòng kiểm tra lại.'
                : 'Không thể thêm thiết kế vào giỏ hàng lúc này. Vui lòng thử lại sau.');
          setCartNotice(errorMessage);
          showAtelierToast(errorMessage, 'error');
          return;
        }

        const serverCart = res.data;
        setCartSnapshot(serverCart);
        emitCartUpdated(serverCart);

        const successText =
          specsToAdd.length >= 2
            ? `Đã thêm bộ phối ${specsToAdd.length} món (Size ${selectedSizeCode}) vào giỏ hàng.`
            : `Đã thêm ${specsToAdd[0]!.name} · ${specsToAdd[0]!.colorName} (Size ${selectedSizeCode}) vào giỏ hàng.`;

        setCartNotice(successText);
        showAtelierToast(
          'Đã thêm thiết kế từ Phòng Thử Đồ AI vào giỏ hàng!',
          'success',
        );
        onAddedToBag?.(serverCart);
      } catch (err) {
        const errorMessage =
          err instanceof Error && err.message
            ? `Không thể kết nối máy chủ để thêm vào giỏ hàng: ${err.message}`
            : 'Không thể kết nối máy chủ để thêm vào giỏ hàng. Vui lòng thử lại sau.';
        setCartNotice(errorMessage);
        showAtelierToast(errorMessage, 'error');
      } finally {
        setAddingToCart(false);
      }
    },
    [
      activeGarmentSpecs,
      addingToCart,
      engineMode,
      onAddedToBag,
      selectedSizeCode,
      serverResult?.sessionId,
      synthesisResult?.jobId,
    ],
  );

  if (!isActive) {
    return null;
  }

  const stageBackdropClass =
    lightingPreset === 'morning'
      ? styles.stageBackdropMorning
      : lightingPreset === 'evening'
        ? styles.stageBackdropEvening
        : styles.stageBackdropAtelier;

  const activeLightingFilter =
    LIGHTING_PRESET_CSS_FILTER[lightingPreset] ??
    LIGHTING_PRESET_CSS_FILTER.atelier;

  const isViewingMotionReel = Boolean(motionReel && motionViewMode === 'motion');
  const isMotionReelVideo = Boolean(
    motionReel &&
      (motionReel.contentType.startsWith('video/') ||
        motionReel.format === 'mp4'),
  );
  const isMotionReelCloud = Boolean(
    motionReel &&
      (isMotionReelVideo || motionReel.mode === 'cloud_i2v'),
  );

  const motionReelStageFrame = motionReel ? (
    <div
      data-testid="tryon-motion-reel-stage"
      className="relative flex aspect-[3/4] h-full max-h-full max-w-full items-center justify-center overflow-hidden rounded-2xl border border-[#EBCF8F]/60 bg-[#1C1410] shadow-[0_24px_64px_-24px_rgba(0,0,0,0.9)]"
    >
      {isMotionReelVideo ? (
        <video
          autoPlay
          loop
          muted
          playsInline
          src={motionReel.motionDataUrl}
          data-testid="tryon-motion-reel-video"
          style={{ filter: activeLightingFilter }}
          className="block h-full w-full object-cover transition-[filter] duration-200 ease-out"
        />
      ) : (
        <img
          src={motionReel.motionDataUrl}
          alt="Ảnh động 2.5D Lookbook TryVibe"
          data-testid="tryon-motion-reel-img"
          draggable={false}
          style={{ filter: activeLightingFilter }}
          className="block h-full w-full object-cover transition-[filter] duration-200 ease-out"
        />
      )}
      <span
        data-testid="tryon-motion-reel-badge"
        className="pointer-events-none absolute top-3 left-3 z-20 inline-flex items-center gap-1 rounded-full border border-[#EBCF8F]/65 bg-[#1C1410]/85 px-2.5 py-0.5 font-mono text-[9.5px] font-semibold tracking-[0.04em] whitespace-nowrap text-[#EBCF8F] shadow-md backdrop-blur-md"
      >
        <span aria-hidden="true">✦</span>
        <span>
          {isMotionReelCloud
            ? 'CLOUD AI VIDEO · 0₫ · RAM ONLY'
            : '2.5D OFFLINE · 0₫ · RAM ONLY'}
        </span>
      </span>

      <div className="absolute right-3 bottom-3 left-3 z-20 flex flex-wrap items-center justify-between gap-2">
        <span className="rounded-full border border-[#B08A4A]/45 bg-[#1C1410]/82 px-2.5 py-1 font-mono text-[9.5px] whitespace-nowrap tabular-nums text-[#FBF7EF]/92 backdrop-blur-md">
          {motionReel.fps} FPS · {motionReel.durationSeconds.toFixed(1)}s ·{' '}
          {isMotionReelVideo ? 'MP4' : 'WebP'}
        </span>
        <button
          type="button"
          data-testid="tryon-motion-download-btn"
          onClick={handleDownloadMotionReel}
          className="cursor-pointer rounded-full border border-[#EBCF8F]/75 bg-gradient-to-r from-[#EBCF8F] via-[#D2AC65] to-[#B08A4A] px-3 py-1 text-[10.5px] font-semibold whitespace-nowrap text-[#1C1410] shadow-lg transition-all hover:brightness-105"
        >
          {isMotionReelVideo
            ? '⬇ Tải Video AI (.mp4)'
            : '⬇ Tải Ảnh Động (.webp)'}
        </button>
      </div>
    </div>
  ) : null;

  const motionReelControlBar = (
    <div
      data-testid="tryon-motion-reel-controls"
      className="flex w-full max-w-[520px] shrink-0 flex-col gap-1.5 rounded-xl border border-[#B08A4A]/35 bg-[#18110D]/94 px-3 py-2 text-[#FBF7EF]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        {motionReel ? (
          <div
            role="group"
            aria-label="Chuyển đổi giữa Ảnh Tĩnh HD và Ảnh Động 2.5D"
            className="inline-flex items-center gap-0.5 rounded-full border border-[#B08A4A]/45 bg-[#120C09] p-0.5"
          >
            <button
              type="button"
              data-testid="tryon-motion-view-still-btn"
              aria-pressed={motionViewMode === 'still'}
              onClick={() => setMotionViewMode('still')}
              className={`cursor-pointer rounded-full px-2.5 py-0.5 text-[10px] font-medium whitespace-nowrap transition-all ${
                motionViewMode === 'still'
                  ? 'bg-gradient-to-r from-[#EBCF8F] to-[#B08A4A] text-[#1C1410] shadow-sm'
                  : 'text-[#FBF7EF]/75 hover:bg-[#2B2019] hover:text-[#EBCF8F]'
              }`}
            >
              Ảnh Tĩnh HD
            </button>
            <button
              type="button"
              data-testid="tryon-motion-view-motion-btn"
              aria-pressed={motionViewMode === 'motion'}
              onClick={() => setMotionViewMode('motion')}
              className={`cursor-pointer rounded-full px-2.5 py-0.5 text-[10px] font-medium whitespace-nowrap transition-all ${
                motionViewMode === 'motion'
                  ? 'bg-gradient-to-r from-[#EBCF8F] to-[#B08A4A] text-[#1C1410] shadow-sm'
                  : 'text-[#FBF7EF]/75 hover:bg-[#2B2019] hover:text-[#EBCF8F]'
              }`}
            >
              {isMotionReelCloud ? 'Video AI Cloud' : 'Ảnh Động 2.5D'}
            </button>
          </div>
        ) : (
          <span className="inline-flex items-center gap-1.5 text-[10.5px] font-medium tracking-[0.04em] text-[#EBCF8F]">
            <span>
              {activeMotionEngineMode === 'cloud_i2v'
                ? '🎬 Video AI Thật (Cloud 0đ)'
                : '✨ Tạo Ảnh Động 2.5D (0đ)'}
            </span>
          </span>
        )}

        <div className="flex flex-wrap items-center gap-1.5">
          {motionReel && motionViewMode === 'still' ? (
            <button
              type="button"
              data-testid="tryon-motion-download-bar-btn"
              onClick={handleDownloadMotionReel}
              className="cursor-pointer rounded-full border border-[#B08A4A]/55 bg-[#241A14] px-2.5 py-1 text-[10px] font-medium whitespace-nowrap text-[#EBCF8F] transition-colors hover:border-[#EBCF8F] hover:bg-[#2F221A]"
            >
              {isMotionReelVideo
                ? 'Tải Video AI (.mp4)'
                : 'Tải Ảnh Động (.webp)'}
            </button>
          ) : null}

          <button
            type="button"
            data-testid="tryon-motion-generate-btn"
            disabled={motionReelLoading || synthesizing || serverRunning}
            onClick={() => void handleGenerateMotionReel()}
            className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-gradient-to-r from-[#EBCF8F] via-[#D2AC65] to-[#B08A4A] px-3 py-1 text-[10.5px] font-semibold whitespace-nowrap text-[#1C1410] shadow-sm transition-all hover:brightness-105 disabled:cursor-wait disabled:opacity-65"
          >
            {motionReelLoading ? (
              <>
                <span
                  aria-hidden="true"
                  className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-[#1C1410]/30 border-t-[#1C1410]"
                />
                <span>
                  {activeMotionEngineMode === 'cloud_i2v'
                    ? 'Đang tạo Video AI Cloud (0đ)...'
                    : 'Đang tạo ảnh động 2.5D offline...'}
                </span>
              </>
            ) : (
              <span>
                {activeMotionEngineMode === 'cloud_i2v'
                  ? '🎬 Tạo Video AI (Cloud)'
                  : motionReel && motionReel.preset !== motionPreset
                    ? '✨ Tạo Ảnh Động (mẫu mới)'
                    : '✨ Tạo Ảnh Động'}
              </span>
            )}
          </button>
        </div>
      </div>

      {cloudI2vReady ? (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#B08A4A]/18 pt-1.5">
          <div
            role="group"
            aria-label="Chọn chế độ tạo chuyển động Offline 2.5D hoặc Cloud Video AI"
            className="inline-flex max-w-full flex-wrap items-center gap-1"
          >
            <button
              type="button"
              data-testid="tryon-motion-mode-offline-btn"
              aria-pressed={activeMotionEngineMode === 'offline_2_5d'}
              disabled={motionReelLoading}
              onClick={() => {
                setMotionEngineMode('offline_2_5d');
                setMotionReelError(null);
              }}
              className={`cursor-pointer rounded-full border px-2.5 py-0.5 text-[10px] font-medium whitespace-nowrap transition-all disabled:opacity-60 ${
                activeMotionEngineMode === 'offline_2_5d'
                  ? 'border-[#EBCF8F]/70 bg-[#2C2017] text-[#EBCF8F]'
                  : 'border-[#B08A4A]/25 bg-[#120C09] text-[#FBF7EF]/70 hover:border-[#B08A4A]/55 hover:text-[#EBCF8F]'
              }`}
            >
              2.5D Offline 0₫
            </button>
            <button
              type="button"
              data-testid="tryon-motion-mode-cloud-i2v-btn"
              aria-pressed={activeMotionEngineMode === 'cloud_i2v'}
              disabled={motionReelLoading}
              onClick={() => {
                setMotionEngineMode('cloud_i2v');
                setMotionReelError(null);
              }}
              className={`cursor-pointer rounded-full border px-2.5 py-0.5 text-[10px] font-medium whitespace-nowrap transition-all disabled:opacity-60 ${
                activeMotionEngineMode === 'cloud_i2v'
                  ? 'border-[#EBCF8F]/85 bg-gradient-to-r from-[#B08A4A]/90 to-[#8A672C]/90 text-[#FBF7EF] shadow-xs'
                  : 'border-[#B08A4A]/35 bg-[#120C09] text-[#EBD9B4]/85 hover:border-[#EBCF8F]/70 hover:text-[#EBCF8F]'
              }`}
            >
              🎬 Video AI Thật (Cloud 0đ)
            </button>
          </div>
          <span className="font-mono text-[9px] tracking-[0.04em] whitespace-nowrap text-emerald-300/85">
            Cloud GPU I2V sẵn sàng
          </span>
        </div>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#B08A4A]/18 pt-1.5">
        <div
          role="group"
          aria-label="Chọn hiệu ứng chuyển động 2.5D Lookbook"
          className="inline-flex max-w-full flex-wrap items-center gap-0.5 rounded-full border border-[#B08A4A]/32 bg-[#120C09] p-0.5"
        >
          {MOTION_REEL_PRESETS.map((option) => {
            const isSelected = motionPreset === option.id;
            return (
              <button
                key={option.id}
                type="button"
                data-testid={option.testId}
                aria-pressed={isSelected}
                disabled={motionReelLoading}
                onClick={() => {
                  setMotionPreset(option.id);
                  setMotionReelError(null);
                }}
                className={`cursor-pointer rounded-full px-2.5 py-0.5 text-[10px] font-medium tracking-[0.03em] whitespace-nowrap transition-all disabled:opacity-60 ${
                  isSelected
                    ? 'bg-gradient-to-r from-[#B08A4A] to-[#8A672C] text-[#FBF7EF] shadow-xs'
                    : 'text-[#FBF7EF]/75 hover:bg-[#2B2019] hover:text-[#EBCF8F]'
                }`}
              >
                {option.label}
              </button>
            );
          })}
        </div>

        <span className="font-mono text-[9px] tracking-[0.04em] whitespace-nowrap text-[#EBD9B4]/70">
          {motionReel
            ? isMotionReelCloud
              ? 'CLOUD AI VIDEO · 0₫ · RAM ONLY'
              : '2.5D OFFLINE · 0₫ · RAM ONLY'
            : activeMotionEngineMode === 'cloud_i2v'
              ? 'Cloud I2V MP4 · 0₫ · RAM Only'
              : 'Animated WebP · 0₫ · RAM Only'}
        </span>
      </div>

      {motionReelError ? (
        <div
          role="alert"
          data-testid="tryon-motion-reel-error"
          className="flex items-center justify-between gap-2 rounded-lg border border-amber-400/45 bg-amber-950/55 px-2.5 py-1.5 text-[10px] leading-snug text-amber-100"
        >
          <span>{motionReelError}</span>
          <button
            type="button"
            aria-label="Đóng thông báo lỗi Ảnh Động 2.5D"
            onClick={() => setMotionReelError(null)}
            className="shrink-0 cursor-pointer rounded-full px-1.5 py-0.5 text-[10px] text-amber-200/80 hover:bg-amber-900/60 hover:text-white"
          >
            ✕
          </button>
        </div>
      ) : null}
    </div>
  );

  const focusedProduct = focusedSpec?.product ?? null;
  const focusedVariantIdx = focusedSpec?.variantIdx ?? 0;
  const focusedVariant = focusedProduct
    ? focusedProduct.variants[focusedVariantIdx] ?? focusedProduct.variants[0]
    : null;

  // Strictly ordered canonical sizes: XS · S · M · L · XL
  const availableSizes = (() => {
    const skus = focusedVariant?.skus ?? [];
    return CANONICAL_SIZES.map((code) => {
      const match = skus.find((s) => s.sizeCode === code);
      return {
        sizeCode: code,
        inStock: match ? match.inStock : skus.length === 0,
      };
    });
  })();

  const formattedPrice = FORMAT_VND(totalOutfitPriceVnd);
  const retentionSeconds =
    capabilities?.retentionSeconds ?? SERVER_VTON_DEFAULT_TTL_SEC;
  const retentionMinutes = Math.max(1, Math.round(retentionSeconds / 60));
  const activeTier = capabilities?.activeTier ?? TryOnProviderTier.UNCONFIGURED;
  const capabilitiesBadge = resolveCapabilitiesBadgeInfo(
    capabilities,
    bffReachability,
  );
  const errorStatusBadge = resolveTryOnErrorStatusBadge(
    synthesisError,
    bffReachability,
    {
      isHealthy: capabilitiesBadge.isHealthy,
      label: capabilitiesBadge.label,
      guidanceDetail: capabilitiesBadge.workerStatusDetail,
    },
  );
  const showSeparateServerVtonTab =
    hasDistinctExternalStaticVtonEngine(capabilities);
  const shieldCount = capabilities?.securityShieldsActive?.length ?? 5;
  const ctaLabel = addingToCart
    ? 'ĐANG THÊM VÀO GIỎ HÀNG...'
    : tryOnMode === TryOnMode.MIX_MATCH_OUTFIT && activeGarmentSpecs.length >= 2
      ? `THÊM CẢ BỘ VÀO GIỎ (${activeGarmentSpecs.length} MÓN) · ${formattedPrice}`
      : `THÊM VÀO GIỎ HÀNG · ${formattedPrice}`;

  const studioShell = (
    <div
      data-testid="virtual-tryon-modal"
      data-lenis-prevent=""
      role={embedded ? 'region' : 'dialog'}
      aria-modal={embedded ? undefined : true}
      aria-label="Phòng Thử Đồ AI TryVibe"
      className={`${styles.studioPortalLayer} ${
        embedded && quickBagDrawerOpen ? styles.studioPortalLayerBehindDrawer : ''
      }`}
    >
      {/* 1. Dedicated 64px Espresso Top Bar — 100% Unclipped, Zero SiteHeader Overlap */}
      <header
        data-testid="tryon-top-bar"
        className={`${styles.studioTopBar} flex items-center justify-between gap-3 px-4 sm:px-6`}
      >
        <div className="min-w-0">
          <p
            data-testid="tryon-header-eyebrow"
            className="truncate text-[10px] font-medium tracking-[0.22em] uppercase text-[#EBCF8F]"
          >
            PHÒNG THỬ ĐỒ AI · TRYVIBE
          </p>
          <h2
            data-testid="tryon-header-title"
            className="font-editorial truncate text-xl leading-tight font-light text-[#FBF7EF] sm:text-2xl"
          >
            Ướm thử trực tiếp trên vóc dáng thật
          </h2>
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <span
            data-testid="tryon-generative-gateway-badge"
            data-active-tier={activeTier}
            data-local-worker-online={String(Boolean(capabilities?.localWorkerOnline))}
            data-shields-count={String(shieldCount)}
            data-retention-seconds={String(retentionSeconds)}
            title={`${capabilitiesBadge.workerStatusDetail} · Bảo mật riêng tư tự xóa sau ${retentionMinutes} phút`}
            className={`hidden items-center gap-1.5 rounded-full border px-3 py-1 text-[10px] font-medium tracking-[0.04em] md:inline-flex ${
              capabilitiesBadge.isHealthy
                ? 'border-[#EBCF8F]/50 bg-[#261B15] text-[#F4EBDA]'
                : 'border-amber-400/55 bg-amber-950/55 text-amber-100'
            }`}
          >
            <span
              aria-hidden="true"
              className={`h-1.5 w-1.5 rounded-full ${
                capabilitiesBadge.isHealthy ? 'bg-emerald-400' : 'bg-amber-400'
              }`}
            />
            <span
              data-testid="tryon-capabilities-tier"
              className="font-mono text-[10px] font-semibold text-[#EBCF8F]"
            >
              {capabilitiesBadge.label}
            </span>
            <span className="hidden text-[#B08A4A] xl:inline" aria-hidden="true">
              ·
            </span>
            <span className="hidden font-mono text-[9.5px] text-emerald-300/90 xl:inline">
              Bảo mật riêng tư
            </span>
          </span>

          <span
            data-testid="tryon-privacy-badge"
            className="hidden items-center gap-1.5 rounded-full border border-[#B08A4A]/45 bg-[#221813] px-3 py-1 text-[10px] font-medium tracking-[0.12em] uppercase text-[#EBCF8F] lg:inline-flex"
          >
            <span aria-hidden="true">🔒</span>
            <span>TỰ ĐỘNG XÓA SAU {retentionMinutes} PHÚT</span>
          </span>

          {!embedded ? (
            <button
              type="button"
              data-testid="tryon-minimize-pip-btn"
              onClick={handleMinimizeToPip}
              title="Thu gọn thành Gương Nổi PiP để vừa duyệt hàng vừa kéo-thả thử đồ"
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[#EBCF8F]/50 bg-[#261B15] px-3 py-1.5 text-[11px] font-medium text-[#EBCF8F] transition-colors hover:border-[#EBCF8F] hover:bg-[#35261D]"
            >
              <span aria-hidden="true">↘</span>
              <span className="hidden sm:inline">Gương PiP</span>
            </button>
          ) : null}

          {onClose ? (
            <button
              type="button"
              data-testid="tryon-close-btn"
              onClick={onClose}
              aria-label="Đóng phòng thử"
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[#EBCF8F]/50 bg-[#241A14] px-3.5 py-1.5 text-[11px] font-medium text-[#FBF7EF] transition-colors hover:border-[#EBCF8F] hover:bg-[#EBCF8F] hover:text-[#1C1410]"
            >
              <span aria-hidden="true">✕</span>
              <span className="hidden sm:inline">Đóng</span>
            </button>
          ) : null}
        </div>
      </header>

      {/* 2. Main 2-Column 100svh Atelier Studio Layout */}
      <div className="grid min-h-0 flex-1 grid-cols-1 overflow-hidden lg:grid-cols-[minmax(0,1.08fr)_minmax(400px,0.92fr)]">
        {/* LEFT COLUMN — Engine Mode Switch + Input Tabs / Server VTON / Live 0:40 + 3:4 Stage + Compare Bar */}
        <section
          aria-label="Sân khấu Phòng Thử Đồ AI"
          className="flex min-h-0 flex-col gap-2 overflow-hidden border-b border-[#B08A4A]/20 px-3 py-2.5 sm:px-5 sm:py-3 lg:border-r lg:border-b-0"
        >
          {/* Stage Engine Mode Switch + Live Quota Badge */}
          <div className="flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-2">
            <div
              role="group"
              aria-label="Chọn chế độ phòng thử đồ"
              className="inline-flex max-w-full flex-wrap items-center gap-1 rounded-full border border-[#B08A4A]/40 bg-[#140E0B] p-1"
            >
              <button
                type="button"
                data-testid="tryon-engine-live-webrtc"
                aria-pressed={engineMode === 'live_webrtc'}
                onClick={() => {
                  userPickedEngineRef.current = true;
                  setEngineMode('live_webrtc');
                  setViewingSavedLook(null);
                }}
                className={`inline-flex flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-full border border-transparent px-3 py-1 text-[10.5px] font-medium tracking-[0.03em] whitespace-nowrap transition-all sm:flex-initial ${
                  engineMode === 'live_webrtc'
                    ? styles.goldPillActive
                    : 'text-[#FBF7EF]/78 hover:text-[#EBCF8F]'
                }`}
              >
                <span
                  aria-hidden="true"
                  className="h-1.5 w-1.5 rounded-full bg-emerald-400 animate-pulse"
                />
                <span>⚡ Gương Video Trực Tiếp</span>
              </button>
              <button
                type="button"
                data-testid="tryon-engine-ar-mirror"
                aria-pressed={
                  engineMode === 'ar_mirror' ||
                  (!showSeparateServerVtonTab && engineMode === 'server_vton')
                }
                onClick={() => {
                  userPickedEngineRef.current = true;
                  setEngineMode('ar_mirror');
                  setViewingSavedLook(null);
                }}
                className={`flex-1 cursor-pointer rounded-full border border-transparent px-3 py-1 text-[10.5px] font-medium tracking-[0.03em] whitespace-nowrap transition-all sm:flex-initial ${
                  engineMode === 'ar_mirror' ||
                  (!showSeparateServerVtonTab && engineMode === 'server_vton')
                    ? styles.goldPillActive
                    : 'text-[#FBF7EF]/78 hover:text-[#EBCF8F]'
                }`}
              >
                ✦ Thử Ảnh Chuẩn HD
              </button>
              {showSeparateServerVtonTab ? (
                <button
                  type="button"
                  data-testid="tryon-engine-server-vton"
                  aria-pressed={engineMode === 'server_vton'}
                  onClick={() => {
                    userPickedEngineRef.current = true;
                    setEngineMode('server_vton');
                    setViewingSavedLook(null);
                  }}
                  className={`flex-1 cursor-pointer rounded-full border border-transparent px-3 py-1 text-[10.5px] font-medium tracking-[0.03em] whitespace-nowrap transition-all sm:flex-initial ${
                    engineMode === 'server_vton'
                      ? styles.goldPillActive
                      : 'text-[#FBF7EF]/78 hover:text-[#EBCF8F]'
                  }`}
                >
                  ✦ Thử Ảnh Chuyên Sâu
                </button>
              ) : null}
            </div>

            <div
              data-testid="tryon-daily-quota-badge"
              className="inline-flex shrink-0 items-center gap-2 rounded-full border border-[#B08A4A]/40 bg-[#221813] px-3 py-1 font-mono text-[10px] text-[#EBCF8F]"
            >
              <span className="relative flex h-2 w-2 shrink-0 items-center justify-center">
                {!(serverQuota && serverQuota.remainingQuota === 0) ? (
                  <span
                    aria-hidden="true"
                    className="telemetry-anim telemetry-beacon-ring absolute inset-0 rounded-full bg-emerald-400/75"
                  />
                ) : null}
                <span
                  className={`relative h-1.5 w-1.5 rounded-full ${
                    serverQuota && serverQuota.remainingQuota === 0
                      ? 'bg-amber-400'
                      : 'bg-emerald-400'
                  }`}
                />
              </span>
              {serverQuota ? (
                <div className="flex items-center gap-2">
                  <span>
                    Còn{' '}
                    <AnimatedTelemetryNumber
                      value={serverQuota.remainingQuota}
                    />
                    /{serverQuota.dailyLimit} lượt AI
                  </span>
                  <div className="hidden w-14 sm:block">
                    <LiveStreamProgressBar
                      percent={
                        serverQuota.dailyLimit > 0
                          ? Math.round(
                              (serverQuota.remainingQuota /
                                serverQuota.dailyLimit) *
                                100,
                            )
                          : 0
                      }
                      tone={
                        serverQuota.remainingQuota === 0
                          ? 'crimson'
                          : serverQuota.remainingQuota <= 2
                            ? 'amber'
                            : 'emerald'
                      }
                      height="xs"
                      isDark
                      ariaLabel="Hạn mức lượt thử đồ AI mỗi ngày"
                    />
                  </div>
                </div>
              ) : serverQuotaLoading ? (
                <span>Đang tải hạn mức AI...</span>
              ) : (
                <span>Hạn mức AI miễn phí mỗi ngày</span>
              )}
            </div>
          </div>

          {/* Camera Physical Garment Scan-to-Wear Overlay */}
          <CameraGarmentScannerOverlay
            open={modalScannerOpen}
            onClose={() => setModalScannerOpen(false)}
            hintSlot={focusedSlot}
            headers={getGuestHeader()}
            onGarmentScanned={handleGarmentPayloadDrop}
          />

          {/* Hidden file input for Static HD Mirror custom garment upload */}
          <input
            ref={stageCustomGarmentInputRef}
            type="file"
            data-testid="static-stage-custom-garment-input"
            accept="image/jpeg,image/png,image/webp"
            className="sr-only"
            onChange={(event) => {
              const picked = event.target.files?.[0];
              event.target.value = '';
              if (picked) {
                void applyModalCustomGarmentInput({ file: picked });
              }
            }}
          />

          {/* 3 Practical Input Mode Tabs + Custom Garment Pill (shown in Static HD Mirror mode) */}
          {engineMode === 'ar_mirror' ? (
            <div className="flex min-w-0 shrink-0 flex-wrap items-center justify-between gap-2">
              <div className="flex max-w-full flex-wrap items-center gap-1.5">
                <div
                  role="tablist"
                  aria-label="Chọn nguồn ảnh thử đồ"
                  className="inline-flex max-w-full flex-wrap items-center gap-1 rounded-full border border-[#B08A4A]/32 bg-[#140E0B] p-1"
                >
                  {INPUT_TABS.map((tab) => {
                    const active = inputTab === tab.id;
                    return (
                      <button
                        key={tab.id}
                        type="button"
                        role="tab"
                        aria-selected={active}
                        data-testid={tab.testId}
                        onClick={() => handleSwitchInputTab(tab.id)}
                        className={`flex-1 cursor-pointer rounded-full border border-transparent px-3 py-1.5 text-[11px] font-medium tracking-[0.04em] whitespace-nowrap transition-all sm:flex-initial ${
                          active
                            ? styles.goldPillActive
                            : 'text-[#FBF7EF]/78 hover:text-[#EBCF8F]'
                        }`}
                      >
                        <span className="hidden sm:inline">{tab.label}</span>
                        <span className="sm:hidden">{tab.shortLabel}</span>
                      </button>
                    );
                  })}
                </div>

                <button
                  type="button"
                  data-testid="static-stage-scan-garment-cam-btn"
                  onClick={() => setModalScannerOpen(true)}
                  title="Giơ phẳng chiếc áo / quần thật trước Camera để AI tự động tách nền & mặc thử ngay"
                  className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-[#EBCF8F]/75 bg-[#2B2019] px-3 py-1.5 text-[10.5px] font-semibold whitespace-nowrap text-[#EBCF8F] transition-colors hover:bg-[#EBCF8F] hover:text-[#1C1410]"
                >
                  <span>📷 Quét áo thật qua Cam</span>
                </button>

                <button
                  type="button"
                  data-testid="static-stage-custom-garment-btn"
                  onClick={() => stageCustomGarmentInputRef.current?.click()}
                  title="Kéo thả ảnh trang phục bất kỳ vào gương, dán Ctrl+V hoặc bấm để tải ảnh sản phẩm muốn thử"
                  className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-dashed border-[#EBCF8F]/70 bg-[#241A14] px-3 py-1.5 text-[10.5px] font-medium whitespace-nowrap text-[#EBCF8F] transition-colors hover:bg-[#EBCF8F] hover:text-[#1C1410]"
                >
                  <span>+ Thử ảnh trang phục bất kỳ</span>
                </button>
              </div>

              {personFrame ? (
                isHalfBodyMismatchForFullGarment ? (
                  <div className="flex min-w-0 max-w-full flex-col items-end gap-1">
                    <div
                      data-testid="tryon-session-frame-badge"
                      data-framing-status="half-body-warning"
                      className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-2 rounded-full border border-amber-400/65 bg-amber-950/75 px-3 py-1 text-[10.5px] text-amber-100 shadow-sm"
                    >
                      <span className="inline-flex min-w-0 items-center gap-1.5">
                        <span
                          aria-hidden="true"
                          className="h-2 w-2 shrink-0 rounded-full bg-amber-400"
                        />
                        <span className="leading-snug">
                          Khung bán thân · Nên chụp lại toàn thân cho đầm dài
                        </span>
                      </span>
                      <button
                        type="button"
                        data-testid="tryon-retake-fullbody-btn"
                        onClick={handleRetakeFullBody}
                        className="shrink-0 cursor-pointer rounded-full border border-[#EBCF8F]/75 bg-[#2B2019] px-2.5 py-0.5 text-[10px] font-semibold text-[#EBCF8F] transition-colors hover:bg-[#EBCF8F] hover:text-[#1C1410]"
                      >
                        Chụp lại toàn thân
                      </button>
                    </div>
                    {personFrame.hazeWarning ? (
                      <span
                        data-testid="tryon-frame-haze-notice"
                        className="inline-flex min-w-0 max-w-full items-center gap-1 rounded-full border border-amber-400/40 bg-[#261A10]/88 px-2.5 py-0.5 text-[9.5px] text-amber-200/95"
                      >
                        <span aria-hidden="true">⚠</span>
                        <span className="leading-snug">{personFrame.hazeWarning}</span>
                      </span>
                    ) : null}
                  </div>
                ) : personFrame.hazeWarning ? (
                  <div
                    data-testid="tryon-session-frame-badge"
                    data-framing-status="quality-warning"
                    className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-2 rounded-full border border-amber-400/55 bg-amber-950/65 px-3 py-1 text-[10.5px] text-amber-100"
                  >
                    <span
                      data-testid="tryon-frame-haze-notice"
                      className="inline-flex min-w-0 items-center gap-1.5"
                    >
                      <span
                        aria-hidden="true"
                        className="h-2 w-2 shrink-0 rounded-full bg-amber-400"
                      />
                      <span className="leading-snug">
                        {personFrame.hazeWarning}
                      </span>
                    </span>
                    <button
                      type="button"
                      data-testid="tryon-retake-quality-btn"
                      onClick={handleRetakePhoto}
                      className="shrink-0 cursor-pointer rounded-full border border-[#EBCF8F]/70 bg-[#2B2019] px-2.5 py-0.5 text-[10px] font-semibold text-[#EBCF8F] transition-colors hover:bg-[#EBCF8F] hover:text-[#1C1410]"
                    >
                      Chụp lại
                    </button>
                  </div>
                ) : (
                  <span
                    data-testid="tryon-session-frame-badge"
                    data-framing-status="locked"
                    className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-full border border-[#B08A4A]/35 bg-[#221813] px-3 py-1 text-[10.5px] text-[#EBD9B4]/92"
                  >
                    <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-400" />
                    <span className="break-words">
                      Khung đã khóa · {personFrame.label}
                    </span>
                  </span>
                )
              ) : null}
            </div>
          ) : null}

          {/* Qwen3.5-VL Compact Vision Chips: Portrait Preflight, Multi-Layer Set & Custom Garment Tag (never blocks Try-On) */}
          {(!portraitVisionDismissed &&
            (portraitVisionLoading || portraitVisionResult?.portraitCheck)) ||
          (!garmentVisionDismissed &&
            (garmentVisionLoading ||
              garmentVisionResult?.garmentAnalysis ||
              Boolean(multiLayerVisionNotice))) ? (
            <div className="shrink-0 space-y-1.5">
              {!portraitVisionDismissed &&
              (portraitVisionLoading || portraitVisionResult?.portraitCheck) ? (
                (() => {
                  const check = portraitVisionResult?.portraitCheck ?? null;
                  if (!check) {
                    return (
                      <div
                        data-testid="tryon-portrait-vision-badge"
                        role="status"
                        className="flex items-center justify-between gap-2 rounded-xl border border-[#B08A4A]/40 bg-[#1B130F]/92 px-3 py-1.5 text-[10.5px] text-[#EBCF8F]"
                      >
                        <span className="truncate">
                          ✦ Mắt AI Qwen3.5-VL đang kiểm tra ánh sáng &amp; khung
                          hình...
                        </span>
                      </div>
                    );
                  }
                  const hasPortraitWarning =
                    check.qualityStatus !== 'OPTIMAL' ||
                    check.qualityScore < 75 ||
                    !check.lightingOk ||
                    Boolean(check.severeBacklitDetected) ||
                    Boolean(check.bareSkinTorsoDetected) ||
                    check.occlusionDetected ||
                    check.heavyOuterwearDetected ||
                    (needsFullBodyFraming && !check.isFullBodyVisible);

                  if (!hasPortraitWarning) {
                    return (
                      <div
                        data-testid="tryon-portrait-vision-badge"
                        role="status"
                        className="flex flex-wrap items-center justify-between gap-1.5 rounded-xl border border-emerald-400/45 bg-[#1B130F]/94 px-3 py-1.5 text-[10.5px] text-[#FBF7EF]"
                      >
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <span className="font-medium text-[#EBCF8F]">
                            ✦ {check.headlineVi}
                          </span>
                          <span className="rounded-full border border-emerald-400/45 bg-emerald-950/65 px-2 py-0.5 font-mono text-[9.5px] font-semibold tabular-nums text-emerald-200">
                            {Math.round(check.qualityScore)}/100
                          </span>
                          {portraitVisionResult?.vramReleased ? (
                            <span className="rounded-full border border-[#B08A4A]/45 bg-[#2A1F18] px-2 py-0.5 text-[9.5px] text-[#EBD9B4]">
                              Đã xả VRAM cho CatVTON
                            </span>
                          ) : null}
                        </div>
                        <button
                          type="button"
                          aria-label="Đóng thông báo tiền kiểm ảnh"
                          onClick={() => setPortraitVisionDismissed(true)}
                          className="shrink-0 cursor-pointer rounded-full px-1.5 py-0.5 text-[10px] text-[#EBD9B4]/75 hover:bg-[#2B2019] hover:text-[#EBCF8F]"
                        >
                          ✕
                        </button>
                      </div>
                    );
                  }

                  const warningTags: string[] = [];
                  if (check.severeBacklitDetected) {
                    warningTags.push('Ngược sáng mạnh · Tự bù sáng CLAHE');
                  } else if (!check.lightingOk) {
                    warningTags.push('Ánh sáng yếu / ngược sáng');
                  }
                  if (check.bareSkinTorsoDetected) {
                    warningTags.push('Đã bật mặt nạ phủ kín thân trên');
                  }
                  if (check.heavyOuterwearDetected) {
                    warningTags.push('Áo khoác dày che dáng');
                  }
                  if (check.occlusionDetected) {
                    warningTags.push('Có vật che khung người');
                  }
                  if (needsFullBodyFraming && !check.isFullBodyVisible) {
                    warningTags.push('Thiếu khung toàn thân');
                  }

                  return (
                    <div
                      data-testid="tryon-portrait-vision-badge"
                      role="status"
                      className="rounded-xl border border-amber-400/50 bg-[#1B130F]/95 px-3 py-2 text-left text-[10.5px] text-amber-100 shadow-lg"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                          <span className="font-semibold text-[#EBCF8F]">
                            ✦ {check.headlineVi}
                          </span>
                          <span className="rounded-full border border-amber-400/45 bg-amber-950/70 px-2 py-0.5 font-mono text-[9.5px] font-semibold tabular-nums text-amber-200">
                            {Math.round(check.qualityScore)}/100
                          </span>
                          {portraitVisionResult?.vramReleased ? (
                            <span className="rounded-full border border-[#B08A4A]/45 bg-[#2A1F18] px-2 py-0.5 text-[9.5px] text-[#EBD9B4]">
                              Đã xả VRAM cho CatVTON
                            </span>
                          ) : null}
                        </div>
                        <button
                          type="button"
                          aria-label="Đóng cảnh báo tiền kiểm ảnh"
                          onClick={() => setPortraitVisionDismissed(true)}
                          className="shrink-0 cursor-pointer rounded-full px-1.5 py-0.5 text-[10px] text-amber-200/80 hover:bg-amber-900/40 hover:text-amber-100"
                        >
                          ✕
                        </button>
                      </div>
                      {warningTags.length > 0 ? (
                        <div className="mt-1 flex flex-wrap gap-1">
                          {warningTags.map((tag) => (
                            <span
                              key={tag}
                              className="rounded-full border border-amber-400/40 bg-amber-950/60 px-2 py-0.5 text-[9.5px] text-amber-200"
                            >
                              {tag}
                            </span>
                          ))}
                        </div>
                      ) : null}
                      {check.tipsVi.length > 0 ? (
                        <ul className="mt-1 space-y-0.5 text-[10px] leading-snug text-[#F4EBDA]/85">
                          {check.tipsVi.slice(0, 3).map((tip) => (
                            <li key={tip}>• {tip}</li>
                          ))}
                        </ul>
                      ) : null}
                    </div>
                  );
                })()
              ) : null}

              {!garmentVisionDismissed && multiLayerVisionNotice ? (
                <div
                  data-testid="tryon-multilayer-vision-badge"
                  role="status"
                  className="flex items-center justify-between gap-2 rounded-xl border border-[#EBCF8F]/55 bg-[#1B130F]/95 px-3 py-1.5 text-[10.5px] text-[#FBF7EF] shadow-sm"
                >
                  <span className="min-w-0 truncate">
                    <span className="font-semibold text-[#EBCF8F]">
                      ✦ Qwen3.5 Vision đã tự động bóc tách{' '}
                      {multiLayerVisionNotice.layerCount} lớp trang phục từ ảnh
                      mẫu:
                    </span>{' '}
                    {multiLayerVisionNotice.labels.join(' · ')}
                  </span>
                  <button
                    type="button"
                    aria-label="Đóng thông báo bóc tách đa lớp"
                    onClick={() => setMultiLayerVisionNotice(null)}
                    className="shrink-0 cursor-pointer rounded-full px-1.5 py-0.5 text-[10px] text-[#EBD9B4]/75 hover:bg-[#2B2019] hover:text-[#EBCF8F]"
                  >
                    ✕
                  </button>
                </div>
              ) : null}

              {!garmentVisionDismissed &&
              (garmentVisionLoading ||
                garmentVisionResult?.garmentAnalysis) ? (
                <div
                  data-testid="tryon-garment-vision-tag"
                  role="status"
                  title={
                    garmentVisionResult?.garmentAnalysis
                      ? `${garmentVisionResult.garmentAnalysis.silhouetteVi} · ${garmentVisionResult.garmentAnalysis.stylingNoteVi}`
                      : undefined
                  }
                  className="flex items-center justify-between gap-2 rounded-xl border border-[#EBCF8F]/45 bg-[#1B130F]/94 px-3 py-1.5 text-[10.5px] text-[#FBF7EF]"
                >
                  <span className="min-w-0 truncate">
                    {garmentVisionResult?.garmentAnalysis ? (
                      <>
                        <span className="font-semibold text-[#EBCF8F]">
                          ✦ Qwen3.5-VL:
                        </span>{' '}
                        {garmentVisionResult.garmentAnalysis.necklineVi} ·{' '}
                        {garmentVisionResult.garmentAnalysis.fabricHintVi} ·{' '}
                        {garmentVisionResult.garmentAnalysis.colorNameVi}
                      </>
                    ) : (
                      <span className="text-[#EBCF8F]">
                        ✦ Qwen3.5-VL đang nhận diện kiểu cổ, chất liệu &amp; tay
                        áo...
                      </span>
                    )}
                  </span>
                  <button
                    type="button"
                    aria-label="Đóng thẻ nhận diện trang phục"
                    onClick={() => setGarmentVisionDismissed(true)}
                    className="shrink-0 cursor-pointer rounded-full px-1.5 py-0.5 text-[10px] text-[#EBD9B4]/75 hover:bg-[#2B2019] hover:text-[#EBCF8F]"
                  >
                    ✕
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}

          {/* Main 3:4 Stage Viewport (`flex-1 min-h-0` — fits cleanly inside 100svh) */}
          <div
            data-testid="tryon-stage-viewport"
            data-engine-mode={engineMode}
            data-cache-hit={
              engineMode === 'server_vton'
                ? serverResult
                  ? String(serverResult.cacheHit)
                  : undefined
                : synthesisResult
                  ? String(synthesisResult.cacheHit)
                  : undefined
            }
            data-provider={
              engineMode === 'server_vton'
                ? serverResult?.providerUsed ?? undefined
                : synthesisResult?.provider ?? undefined
            }
            data-job-id={
              engineMode === 'server_vton'
                ? serverResult?.sessionId ?? serverProgress?.jobId ?? undefined
                : synthesisResult?.jobId ?? synthesisProgress?.jobId ?? undefined
            }
            data-step-total={
              engineMode === 'server_vton'
                ? serverProgress?.stepTotal !== undefined
                  ? String(serverProgress.stepTotal)
                  : undefined
                : synthesisResult?.stepTotal !== undefined
                  ? String(synthesisResult.stepTotal)
                  : synthesisProgress?.stepTotal !== undefined
                    ? String(synthesisProgress.stepTotal)
                    : undefined
            }
            data-provider-badge={
              engineMode === 'server_vton'
                ? serverResult?.providerDisplayBadge ?? undefined
                : synthesisResult
                  ? formatProviderBadge(synthesisResult)
                  : undefined
            }
            data-clean-collar={
              synthesisResult
                ? String(synthesisResult.cleanCollarApplied)
                : undefined
            }
            data-valid-ai-result={String(hasValidAiResult)}
            onDragEnter={(event) => {
              event.preventDefault();
              setStageDragOver(true);
            }}
            onDragOver={(event) => {
              event.preventDefault();
              setStageDragOver(true);
            }}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                setStageDragOver(false);
              }
            }}
            onDrop={(event) => {
              event.preventDefault();
              setStageDragOver(false);
              const payload = parseTryVibeGarmentDragData(event.dataTransfer);
              if (payload) {
                handleGarmentPayloadDrop(payload);
                return;
              }
              const extracted = extractDroppedOrPastedImageSource(
                event.dataTransfer,
              );
              if (extracted) {
                void applyModalCustomGarmentInput(extracted);
              }
            }}
            className={`${styles.stageFrameShell} ${stageBackdropClass} p-2 ${
              stageDragOver ? 'ring-2 ring-[#EBCF8F]/75' : ''
            }`}
          >
            {stageDragOver ? (
              <div className="pointer-events-none absolute inset-0 z-40 flex items-center justify-center rounded-2xl bg-[#1C1410]/65 backdrop-blur-xs">
                <span className="rounded-full border border-[#EBCF8F] bg-[#1C1410]/92 px-4 py-2 text-xs font-semibold text-[#EBCF8F] shadow-2xl">
                  ✦ Kéo thả ảnh trang phục bất kỳ vào gương để ướm thử ngay
                </span>
              </div>
            ) : null}

            {engineMode === 'live_webrtc' && viewingSavedLook ? (
              <div
                data-testid="live-saved-look-preview"
                className="relative flex aspect-[3/4] h-full max-h-full max-w-full flex-col justify-between overflow-hidden rounded-2xl border border-[#EBCF8F]/60 bg-[#16100C] text-[#FBF7EF] shadow-[0_24px_64px_-24px_rgba(0,0,0,0.9)]"
              >
                <img
                  src={viewingSavedLook.resultDataUrl}
                  alt={viewingSavedLook.title}
                  className="absolute inset-0 h-full w-full object-cover"
                />
                <div className="relative z-10 flex items-center justify-between gap-2 bg-gradient-to-b from-[#1C1410]/88 to-transparent p-3">
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-[#EBCF8F]/55 bg-[#1C1410]/85 px-2.5 py-1 font-mono text-[10px] font-semibold text-[#EBCF8F] backdrop-blur-md">
                    <span>✦</span>
                    <span>
                      {viewingSavedLook.source === 'live_video'
                        ? 'LIVE VIDEO LOOK · RAM 15 PHÚT'
                        : 'LOOK ĐÃ LƯU · RAM 15 PHÚT'}
                    </span>
                  </span>
                  <button
                    type="button"
                    data-testid="live-saved-look-back-btn"
                    onClick={() => setViewingSavedLook(null)}
                    className="cursor-pointer rounded-full border border-[#EBCF8F]/60 bg-[#2B2019]/90 px-3 py-1 text-[10.5px] font-medium text-[#FBF7EF] backdrop-blur-md transition-colors hover:bg-[#EBCF8F] hover:text-[#1C1410]"
                  >
                    ← Quay lại Gương Video Live
                  </button>
                </div>

                <div className="relative z-10 flex flex-wrap items-center justify-between gap-2 bg-gradient-to-t from-[#140E0B]/95 via-[#140E0B]/75 to-transparent p-3.5 pt-8">
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-editorial text-lg text-[#FBF7EF]">
                      {viewingSavedLook.title}
                    </p>
                    <p className="truncate text-[11px] text-[#EBD9B4]/82">
                      {viewingSavedLook.garmentSummary} · Size {selectedSizeCode}
                    </p>
                  </div>
                  <button
                    type="button"
                    data-testid="live-saved-look-add-cart-btn"
                    disabled={addingToCart || activeGarmentSpecs.length === 0}
                    onClick={() => void handleAddToBag()}
                    className="shrink-0 cursor-pointer rounded-full bg-gradient-to-r from-[#EBCF8F] via-[#D2AC65] to-[#B08A4A] px-3.5 py-1.5 text-[10.5px] font-semibold tracking-[0.06em] uppercase text-[#1C1410] shadow-md transition-all hover:brightness-105 disabled:opacity-50"
                  >
                    {addingToCart ? 'Đang thêm...' : 'Thêm cả bộ vào giỏ'}
                  </button>
                </div>
              </div>
            ) : engineMode === 'live_webrtc' ? (
              <LiveVideoMirrorSlot
                capabilities={capabilities}
                privacyConsent={privacyConsent}
                onPrivacyConsentChange={setPrivacyConsent}
                activeGarments={synthesisGarments}
                quickSwapGarments={allProducts.slice(0, 6).map((p) => {
                  const spec = buildActiveGarmentSpec(
                    inferGarmentSlot(p),
                    p,
                    0,
                    selectedSizeCode,
                  );
                  const v0 = p.variants[0];
                  return {
                    productId: spec.productId,
                    variantId: spec.variantId,
                    slot: spec.slot,
                    garmentCategory: resolveGarmentCategoryForSpec(spec),
                    name: spec.name,
                    garmentImageUrl: spec.garmentImageUrl,
                    garmentRgbaDataUrl:
                      v0?.tryonFlatPreviewUrl || p.tryonFlatAssetUrl || undefined,
                    garmentStudioDataUrl:
                      v0?.studioLayerUrl || spec.garmentImageUrl,
                    colorHex: spec.colorHex,
                    colorName: spec.colorName,
                  };
                })}
                headers={getGuestHeader()}
                onSwitchToOfflineHd={() => {
                  userPickedEngineRef.current = true;
                  setEngineMode('ar_mirror');
                }}
                onHotSwapGarment={(garment) => {
                  const matched = extendedProductById.get(garment.productId);
                  if (matched) handleWearProduct(matched);
                }}
                onGarmentPayloadDrop={(payload) =>
                  handleGarmentPayloadDrop(payload)
                }
                onMultiLayerGarmentDrop={handleMultiLayerGarmentPayloadsDrop}
                onSnapshotCaptured={handleLiveSnapshotCaptured}
              />
            ) : engineMode === 'server_vton' ? (
              <div
                data-testid="server-vton-panel"
                className="relative flex h-full w-full flex-col items-center justify-center overflow-hidden"
              >
                {/* Hidden native file picker for Server VTON */}
                <input
                  ref={serverFileInputRef}
                  type="file"
                  data-testid="server-vton-file-input"
                  accept="image/jpeg,image/png,image/webp"
                  className="sr-only"
                  onChange={(event) => {
                    const picked = event.target.files?.[0];
                    event.target.value = '';
                    if (picked) {
                      void handleServerVtonSelectFile(picked);
                    }
                  }}
                />

                {serverResult && serverPortrait && hasValidAiResult && resolvedAfterUrl ? (
                  <div className="relative flex h-full w-full flex-col items-center justify-center gap-2">
                    {/* Explicit Server VTON :4009 Telemetry Strip (CACHE_HIT 0đ + Hard-Purge 15:00->00:00 + Re-run action) */}
                    <div className="flex w-full max-w-[420px] shrink-0 flex-wrap items-center justify-between gap-1.5 rounded-xl border border-[#B08A4A]/35 bg-[#16100C]/92 px-3 py-1.5 text-[10px]">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {serverResult.cacheHit ||
                        serverResult.providerUsed.toUpperCase() ===
                          'CACHE_HIT' ? (
                          <span
                            data-testid="tryon-cache-hit-badge"
                            className="inline-flex items-center gap-1 rounded-full border border-[#EBCF8F]/75 bg-[#2B2019] px-2.5 py-0.5 font-semibold text-[#EBCF8F]"
                          >
                            <span>⚡</span>
                            <span>Kết quả tức thì · Không trừ lượt</span>
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 rounded-full border border-[#B08A4A]/45 bg-[#221813] px-2 py-0.5 text-[#F4EBDA]">
                            <span>✦</span>
                            <span>Thử Ảnh Chuẩn HD</span>
                          </span>
                        )}

                        <span
                          data-testid="tryon-hard-purge-countdown"
                          className="inline-flex items-center gap-1 rounded-full border border-[#B08A4A]/35 bg-[#1C1410] px-2 py-0.5 font-mono text-[#EBCF8F]"
                        >
                          <span aria-hidden="true">⏱</span>
                          <span>
                            Xóa cứng sau {formatMmSsCountdown(serverPurgeSeconds)}
                          </span>
                        </span>
                      </div>

                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          data-testid="server-vton-rerun-btn"
                          disabled={serverRunning}
                          onClick={() => void handleRunServerVton()}
                          className="cursor-pointer rounded-full border border-[#EBCF8F]/60 bg-[#2B2019] px-2.5 py-0.5 text-[10px] font-medium text-[#EBCF8F] transition-colors hover:bg-[#EBCF8F] hover:text-[#1C1410] disabled:opacity-50"
                        >
                          Thử mẫu đang chọn
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            clearMotionReelState();
                            setServerResult(null);
                            setServerErrorBanner(null);
                          }}
                          className="cursor-pointer text-[10px] text-[#FBF7EF]/70 underline underline-offset-2 hover:text-[#EBCF8F]"
                        >
                          Đổi ảnh
                        </button>
                      </div>
                    </div>

                    <div className="relative min-h-0 w-full flex-1 flex items-center justify-center">
                      {isViewingMotionReel ? (
                        motionReelStageFrame
                      ) : (
                        <BeforeAfterSlider
                          beforeImageUrl={serverPortrait.previewDataUrl}
                          afterImageUrl={resolvedAfterUrl}
                          lightingPreset={lightingPreset}
                          onLightingPresetChange={(nextPreset) => {
                            setViewingSavedLook(null);
                            setLightingPreset(nextPreset);
                          }}
                          remainingSeconds={serverPurgeSeconds}
                          providerBadge={
                            serverResult.cacheHit
                              ? '⚡ Kết quả tức thì · Không trừ lượt'
                              : serverResult.providerDisplayBadge
                          }
                          garmentSummary={
                            viewingSavedLook
                              ? `Đang xem lại: ${viewingSavedLook.title}`
                              : activeGarmentSummaryText
                          }
                          onSaveLook={handleSaveCurrentLook}
                          onDownloadResult={handleDownloadResult}
                          canSave={canSaveCurrent}
                        />
                      )}

                      <button
                        type="button"
                        data-testid="tryon-ai-stylist-vision-btn"
                        disabled={stylistVisionLoading}
                        onClick={() => void handleRequestStylistVisionReview()}
                        className="absolute top-2.5 right-2.5 z-20 cursor-pointer rounded-full border border-[#EBCF8F]/65 bg-[#1B130F]/90 px-3 py-1 text-[10.5px] font-medium whitespace-nowrap text-[#EBCF8F] shadow-lg backdrop-blur-md transition-colors hover:bg-[#EBCF8F] hover:text-[#1C1410] disabled:cursor-wait disabled:opacity-70"
                      >
                        {stylistVisionLoading
                          ? 'Đang phân tích phối đồ...'
                          : '✦ AI Stylist nhận xét bộ vừa thử'}
                      </button>

                      {stylistVisionOpen &&
                      stylistVisionResult?.stylistCritique ? (
                        <div
                          data-testid="tryon-ai-stylist-vision-card"
                          role="dialog"
                          aria-label="AI Stylist nhận xét bộ vừa thử"
                          className="absolute top-11 right-2.5 left-2.5 z-30 max-h-[calc(100%-3.5rem)] overflow-y-auto rounded-2xl border border-[#EBCF8F]/45 bg-[#1B130F]/95 p-3.5 text-left text-[#FBF7EF] shadow-[0_24px_64px_rgba(0,0,0,0.88)] backdrop-blur-md sm:left-auto sm:w-[320px]"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                              <span className="text-[10px] font-semibold tracking-[0.14em] uppercase text-[#EBCF8F]">
                                ✦ AI Stylist Nhận Xét
                              </span>
                              <span className="rounded-full border border-[#EBCF8F]/55 bg-[#2A1F18] px-2 py-0.5 font-mono text-[10px] font-semibold tabular-nums text-[#EBCF8F]">
                                {Math.round(
                                  stylistVisionResult.stylistCritique
                                    .harmonyScore,
                                )}
                                /100
                              </span>
                            </div>
                            <button
                              type="button"
                              aria-label="Đóng nhận xét AI Stylist"
                              onClick={() => setStylistVisionOpen(false)}
                              className="cursor-pointer rounded-full px-1.5 py-0.5 text-xs text-[#EBD9B4]/75 hover:bg-[#2B2019] hover:text-[#EBCF8F]"
                            >
                              ✕
                            </button>
                          </div>

                          <p className="mt-2 font-editorial text-sm font-medium leading-snug text-[#FBF7EF]">
                            {stylistVisionResult.stylistCritique.headlineVi}
                          </p>

                          <div className="mt-2 space-y-1.5 text-[11px] leading-relaxed text-[#F4EBDA]/88">
                            <p>
                              <strong className="text-[#EBCF8F]">
                                Phom dáng:
                              </strong>{' '}
                              {stylistVisionResult.stylistCritique.fitCommentVi}
                            </p>
                            <p>
                              <strong className="text-[#EBCF8F]">
                                Màu &amp; chất liệu:
                              </strong>{' '}
                              {
                                stylistVisionResult.stylistCritique
                                  .colorMaterialNoteVi
                              }
                            </p>
                          </div>

                          {stylistVisionResult.stylistCritique
                            .pairingSuggestionsVi.length > 0 ? (
                            <div className="mt-2.5 rounded-xl border border-[#B08A4A]/30 bg-[#140E0B]/80 p-2.5">
                              <p className="text-[10px] font-semibold tracking-[0.1em] uppercase text-[#EBCF8F]">
                                Gợi ý phối cùng
                              </p>
                              <ul className="mt-1 space-y-1 text-[10.5px] leading-snug text-[#F4EBDA]/88">
                                {stylistVisionResult.stylistCritique.pairingSuggestionsVi.map(
                                  (item) => (
                                    <li key={item}>• {item}</li>
                                  ),
                                )}
                              </ul>
                            </div>
                          ) : null}

                          <p className="mt-2.5 border-t border-[#B08A4A]/25 pt-1.5 text-[9.5px] text-[#EBD9B4]/70">
                            Nguồn:{' '}
                            {stylistVisionResult.aiProvider === 'ollama_vision'
                              ? `Qwen3.5-VL Local (${stylistVisionResult.model})`
                              : 'Chế độ dự phòng CV'}
                          </p>
                        </div>
                      ) : null}

                      <OpticalBlurVeil
                        visible={serverRunning}
                        resultKey={resolvedAfterUrl}
                        progress={serverProgress}
                        onCancel={handleCancelServerVton}
                      />
                    </div>
                    {motionReelControlBar}
                  </div>
                ) : (
                  <div className="relative flex aspect-[3/4] h-full max-h-full max-w-full flex-col justify-between overflow-y-auto rounded-2xl border border-[#B08A4A]/42 bg-[#1C1410]/94 p-4 text-[#FBF7EF] shadow-[0_24px_64px_-24px_rgba(0,0,0,0.9)]">
                    {/* Top Privacy & Private Bucket Header */}
                    <div className="space-y-1.5 text-center">
                      <span className="inline-flex items-center gap-1.5 rounded-full border border-[#EBCF8F]/45 bg-[#2B2019] px-3 py-0.5 text-[9.5px] font-medium tracking-[0.14em] uppercase text-[#EBCF8F]">
                        <span aria-hidden="true">🔒</span>
                        <span>
                          {capabilitiesBadge.label} ({retentionMinutes}:00)
                        </span>
                      </span>
                      <h3 className="font-editorial text-xl font-medium text-[#FBF7EF]">
                        Thử Ảnh Chuẩn HD
                      </h3>
                      <p className="text-[11px] leading-relaxed text-[#EBD9B4]/78">
                        Ảnh của bạn được xử lý trong không gian riêng tư, tự
                        động xóa thông tin vị trí và hủy hoàn toàn sau{' '}
                        {retentionMinutes} phút. Thử lại cùng mẫu không trừ
                        thêm lượt.
                      </p>
                      {needsFullBodyFraming ? (
                        <p
                          data-testid="tryon-fullbody-framing-reminder"
                          className="rounded-xl border border-amber-400/45 bg-amber-950/50 px-3 py-1.5 text-left text-[10.5px] leading-snug text-amber-100"
                        >
                          <strong className="text-[#EBCF8F]">
                            Nhắc khung toàn thân:
                          </strong>{' '}
                          Thiết kế đang chọn thuộc Đầm liền / Quần — nên dùng ảnh
                          chụp toàn thân từ vai đến gấu để AI tạo sinh chuẩn phom.
                        </p>
                      ) : null}
                    </div>

                    {/* Automatic +1 Quota Refund Banner on POSE_TOO_CLOSE / Failure */}
                    {serverErrorBanner ? (
                      <div
                        role="alert"
                        data-testid={
                          serverErrorBanner.code === 'POSE_TOO_CLOSE'
                            ? 'tryon-pose-too-close-banner'
                            : 'tryon-quota-refund-banner'
                        }
                        className="my-2 rounded-xl border border-amber-400/55 bg-amber-950/65 p-3 text-left text-[11px] text-amber-100"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <p className="font-semibold text-[#EBCF8F]">
                            {serverErrorBanner.code === 'POSE_TOO_CLOSE'
                              ? 'Ảnh hơi gần khung hình'
                              : 'Thông báo thử đồ AI'}
                          </p>
                          {serverErrorBanner.quotaRefunded ? (
                            <span
                              data-testid="tryon-quota-refund-pill"
                              className="shrink-0 rounded-full border border-emerald-400/50 bg-emerald-950/70 px-2 py-0.5 font-mono text-[9.5px] font-semibold text-emerald-200"
                            >
                              +1 lượt đã hoàn
                            </span>
                          ) : null}
                        </div>
                        <p className="mt-1 leading-snug">
                          {serverErrorBanner.message}
                        </p>
                        {serverErrorBanner.code === 'POSE_TOO_CLOSE' ? (
                          <p className="mt-1 text-[10px] text-amber-200/90">
                            Gợi ý: Đứng lùi lại 80cm–1m để lộ rõ hai vai và thân
                            trên, sau đó chọn lại ảnh (lượt thử miễn phí của bạn
                            đã được hoàn lại +1).
                          </p>
                        ) : null}
                      </div>
                    ) : null}

                    {serverPurgedNotice ? (
                      <div
                        role="status"
                        className="my-1.5 rounded-xl border border-[#B08A4A]/45 bg-[#2B2019]/90 px-3 py-2 text-center text-[11px] text-[#EBCF8F]"
                      >
                        ⏱ Ảnh phiên trước đã tự động xóa cứng sau 15:00 theo cam
                        kết quyền riêng tư. Vui lòng chọn lại ảnh mới.
                      </div>
                    ) : null}

                    {/* Portrait Preview or Picker */}
                    <div className="my-2 flex flex-1 flex-col items-center justify-center gap-2.5">
                      {serverPortrait ? (
                        <div className="flex w-full items-center gap-3 rounded-xl border border-[#EBCF8F]/40 bg-[#241A14] p-2.5">
                          <div className="aspect-[3/4] w-16 shrink-0 overflow-hidden rounded-lg border border-[#B08A4A]/40 bg-[#140E0B]">
                            <img
                              src={serverPortrait.previewDataUrl}
                              alt="Ảnh chân dung sẵn sàng thử đồ AI"
                              className="h-full w-full object-cover"
                            />
                          </div>
                          <div className="min-w-0 flex-1 text-left">
                            <p className="truncate text-xs font-medium text-[#FBF7EF]">
                              {serverPortrait.label}
                            </p>
                            <p className="mt-0.5 font-mono text-[10px] text-[#EBCF8F]/85">
                              {serverPortrait.contentType.replace('image/', '').toUpperCase()}{' '}
                              · {(serverPortrait.bytes.byteLength / 1024).toFixed(0)} KB ·
                              Ảnh hợp lệ
                            </p>
                            <button
                              type="button"
                              disabled={serverRunning}
                              onClick={() => serverFileInputRef.current?.click()}
                              className="mt-1.5 cursor-pointer text-[10.5px] text-[#EBCF8F] underline underline-offset-2 hover:text-white disabled:opacity-50"
                            >
                              Chọn ảnh khác
                            </button>
                          </div>
                        </div>
                      ) : (
                        <div className="flex w-full flex-col items-center gap-2 rounded-xl border border-dashed border-[#B08A4A]/45 bg-[#16100C]/80 px-4 py-4 text-center">
                          <p className="text-xs text-[#F4EBDA]/88">
                            Chọn ảnh chân dung chính diện (JPEG, PNG, WebP ≤ 10MB)
                          </p>
                          <div className="flex flex-wrap items-center justify-center gap-2">
                            <button
                              type="button"
                              data-testid="server-vton-upload-btn"
                              disabled={!serverPrivacyConsent || serverRunning}
                              onClick={() => serverFileInputRef.current?.click()}
                              className="cursor-pointer rounded-full border border-[#EBCF8F]/70 bg-[#2B2019] px-4 py-1.5 text-[11px] font-medium text-[#EBCF8F] transition-colors hover:bg-[#EBCF8F] hover:text-[#1C1410] disabled:cursor-not-allowed disabled:opacity-45"
                            >
                              Chọn ảnh từ thiết bị
                            </button>
                            {personFrame ? (
                              <button
                                type="button"
                                data-testid="server-vton-use-current-frame-btn"
                                disabled={!serverPrivacyConsent || serverRunning}
                                onClick={() =>
                                  void handleServerVtonImportCurrentFrame()
                                }
                                className="cursor-pointer rounded-full border border-[#B08A4A]/50 bg-[#1C1410] px-3.5 py-1.5 text-[11px] text-[#F4EBDA] transition-colors hover:border-[#EBCF8F] hover:text-[#EBCF8F] disabled:cursor-not-allowed disabled:opacity-45"
                              >
                                Dùng ảnh khung hiện tại
                              </button>
                            ) : null}
                          </div>
                        </div>
                      )}

                      {serverFileError ? (
                        <p
                          role="alert"
                          data-testid="server-vton-file-error"
                          className="w-full rounded-lg border border-amber-400/45 bg-amber-950/50 px-3 py-1.5 text-center text-[10.5px] text-amber-100"
                        >
                          {serverFileError}
                        </p>
                      ) : null}
                    </div>

                    {/* Mandatory Privacy Consent Checkbox + Run CTA */}
                    <div className="space-y-2.5 border-t border-[#B08A4A]/25 pt-2.5">
                      <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-[#B08A4A]/32 bg-[#241A14]/85 p-2.5 text-left text-[10.5px] leading-snug text-[#F4EBDA]/90">
                        <input
                          type="checkbox"
                          data-testid="server-vton-privacy-checkbox"
                          checked={serverPrivacyConsent}
                          onChange={(e) => {
                            setServerPrivacyConsent(e.target.checked);
                            if (e.target.checked) setServerFileError(null);
                          }}
                          className="mt-0.5 h-4 w-4 shrink-0 accent-[#EBCF8F]"
                        />
                        <span>
                          Tôi đồng ý tải ảnh lên không gian riêng tư của{' '}
                          <strong className="text-[#EBCF8F]">TryVibe</strong>{' '}
                          để thử đồ AI và xác nhận ảnh sẽ tự động xóa hoàn toàn sau{' '}
                          <strong className="text-[#EBCF8F]">15 phút</strong>.
                        </span>
                      </label>

                      <button
                        type="button"
                        data-testid="server-vton-start-btn"
                        disabled={
                          !serverPrivacyConsent ||
                          !serverPortrait ||
                          serverRunning ||
                          activeGarmentSpecs.length === 0
                        }
                        onClick={() => void handleRunServerVton()}
                        className={`w-full cursor-pointer rounded-full px-4 py-2.5 text-[11px] tracking-[0.12em] uppercase disabled:cursor-not-allowed disabled:opacity-45 ${styles.ctaGoldButton}`}
                      >
                        {serverRunning
                          ? 'ĐANG XỬ LÝ ẢNH THỬ ĐỒ CHUẨN HD...'
                          : `✦ THỬ ẢNH CHUẨN HD (${activeGarmentSpecs.length} MÓN)`}
                      </button>
                    </div>

                    <OpticalBlurVeil
                      visible={serverRunning}
                      resultKey={serverResult?.resultUrl ?? null}
                      progress={serverProgress}
                      onCancel={handleCancelServerVton}
                    />
                  </div>
                )}
              </div>
            ) : isShowingResultStage && personFrame ? (
              <div className="relative flex h-full w-full items-center justify-center">
                {!privacyConsent ? (
                  <div
                    data-testid="tryon-preset-privacy-gate"
                    className="relative flex aspect-[3/4] h-full max-h-full max-w-full items-end justify-center overflow-hidden rounded-2xl border border-[#B08A4A]/45 bg-[#1C1410] shadow-[0_24px_64px_-24px_rgba(0,0,0,0.9)]"
                  >
                    <img
                      src={personFrame.dataUrl}
                      alt={personFrame.label}
                      className="absolute inset-0 h-full w-full object-cover opacity-55"
                    />
                    <div className="relative z-10 m-3 w-full rounded-2xl border border-[#EBCF8F]/45 bg-[#1C1410]/94 p-4 text-left text-[#FBF7EF] shadow-2xl backdrop-blur-xl">
                      <p className="text-[10px] font-medium tracking-[0.16em] uppercase text-[#EBCF8F]">
                        🔒 XÁC NHẬN QUYỀN RIÊNG TƯ {retentionMinutes} PHÚT
                      </p>
                      <p className="mt-1 text-xs leading-relaxed text-[#F4EBDA]/85">
                        Vui lòng tích xác nhận đồng ý trước khi bắt đầu{' '}
                        <strong className="text-[#EBCF8F]">
                          Thử Ảnh Chuẩn HD TryVibe
                        </strong>
                        .
                      </p>
                      {needsFullBodyFraming ? (
                        <p
                          data-testid="tryon-fullbody-framing-reminder"
                          className="mt-2 rounded-lg border border-amber-400/45 bg-amber-950/55 px-2.5 py-1.5 text-[10.5px] text-amber-100"
                        >
                          Mẫu Đầm / Quần đã tự động bật chế độ căn khung toàn thân.
                        </p>
                      ) : null}
                      <label className="mt-3 flex cursor-pointer items-start gap-2.5 rounded-xl border border-[#B08A4A]/40 bg-[#140E0B]/88 p-2.5 text-[11px] leading-snug text-[#FBF7EF]">
                        <input
                          type="checkbox"
                          data-testid="tryon-preset-privacy-checkbox"
                          checked={privacyConsent}
                          onChange={(event) =>
                            setPrivacyConsent(event.target.checked)
                          }
                          className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer accent-[#EBCF8F]"
                        />
                        <span>
                          Tôi đồng ý xử lý khung ảnh cục bộ (không gửi ra bên thứ
                          3) và xác nhận ảnh tự động xóa cứng sau{' '}
                          <strong className="text-[#EBCF8F]">
                            {retentionMinutes} phút
                          </strong>
                          .
                        </span>
                      </label>
                    </div>
                  </div>
                ) : hasValidAiResult && resolvedAfterUrl ? (
                  <div className="relative flex h-full w-full flex-col items-center justify-center gap-2">
                    <div className="relative flex min-h-0 w-full flex-1 items-center justify-center">
                      {isViewingMotionReel ? (
                        motionReelStageFrame
                      ) : (
                        <BeforeAfterSlider
                          beforeImageUrl={personFrame.dataUrl}
                          afterImageUrl={resolvedAfterUrl}
                          lightingPreset={lightingPreset}
                          onLightingPresetChange={(nextPreset) => {
                            setViewingSavedLook(null);
                            setLightingPreset(nextPreset);
                          }}
                          remainingSeconds={remainingSeconds}
                          providerBadge={formatProviderBadge(synthesisResult)}
                          garmentSummary={
                            viewingSavedLook
                              ? `Đang xem lại: ${viewingSavedLook.title}`
                              : activeGarmentSummaryText
                          }
                          onSaveLook={handleSaveCurrentLook}
                          onDownloadResult={handleDownloadResult}
                          canSave={canSaveCurrent}
                        />
                      )}

                      <button
                        type="button"
                        data-testid="tryon-ai-stylist-vision-btn"
                        disabled={stylistVisionLoading}
                        onClick={() => void handleRequestStylistVisionReview()}
                        className="absolute top-2.5 right-2.5 z-20 cursor-pointer rounded-full border border-[#EBCF8F]/65 bg-[#1B130F]/90 px-3 py-1 text-[10.5px] font-medium whitespace-nowrap text-[#EBCF8F] shadow-lg backdrop-blur-md transition-colors hover:bg-[#EBCF8F] hover:text-[#1C1410] disabled:cursor-wait disabled:opacity-70"
                      >
                        {stylistVisionLoading
                          ? 'Đang phân tích phối đồ...'
                          : '✦ AI Stylist nhận xét bộ vừa thử'}
                      </button>

                      {stylistVisionOpen &&
                      stylistVisionResult?.stylistCritique ? (
                        <div
                          data-testid="tryon-ai-stylist-vision-card"
                          role="dialog"
                          aria-label="AI Stylist nhận xét bộ vừa thử"
                          className="absolute top-11 right-2.5 left-2.5 z-30 max-h-[calc(100%-3.5rem)] overflow-y-auto rounded-2xl border border-[#EBCF8F]/45 bg-[#1B130F]/95 p-3.5 text-left text-[#FBF7EF] shadow-[0_24px_64px_rgba(0,0,0,0.88)] backdrop-blur-md sm:left-auto sm:w-[320px]"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                              <span className="text-[10px] font-semibold tracking-[0.14em] uppercase text-[#EBCF8F]">
                                ✦ AI Stylist Nhận Xét
                              </span>
                              <span className="rounded-full border border-[#EBCF8F]/55 bg-[#2A1F18] px-2 py-0.5 font-mono text-[10px] font-semibold tabular-nums text-[#EBCF8F]">
                                {Math.round(
                                  stylistVisionResult.stylistCritique
                                    .harmonyScore,
                                )}
                                /100
                              </span>
                            </div>
                            <button
                              type="button"
                              aria-label="Đóng nhận xét AI Stylist"
                              onClick={() => setStylistVisionOpen(false)}
                              className="cursor-pointer rounded-full px-1.5 py-0.5 text-xs text-[#EBD9B4]/75 hover:bg-[#2B2019] hover:text-[#EBCF8F]"
                            >
                              ✕
                            </button>
                          </div>

                          <p className="mt-2 font-editorial text-sm font-medium leading-snug text-[#FBF7EF]">
                            {stylistVisionResult.stylistCritique.headlineVi}
                          </p>

                          <div className="mt-2 space-y-1.5 text-[11px] leading-relaxed text-[#F4EBDA]/88">
                            <p>
                              <strong className="text-[#EBCF8F]">
                                Phom dáng:
                              </strong>{' '}
                              {stylistVisionResult.stylistCritique.fitCommentVi}
                            </p>
                            <p>
                              <strong className="text-[#EBCF8F]">
                                Màu &amp; chất liệu:
                              </strong>{' '}
                              {
                                stylistVisionResult.stylistCritique
                                  .colorMaterialNoteVi
                              }
                            </p>
                          </div>

                          {stylistVisionResult.stylistCritique
                            .pairingSuggestionsVi.length > 0 ? (
                            <div className="mt-2.5 rounded-xl border border-[#B08A4A]/30 bg-[#140E0B]/80 p-2.5">
                              <p className="text-[10px] font-semibold tracking-[0.1em] uppercase text-[#EBCF8F]">
                                Gợi ý phối cùng
                              </p>
                              <ul className="mt-1 space-y-1 text-[10.5px] leading-snug text-[#F4EBDA]/88">
                                {stylistVisionResult.stylistCritique.pairingSuggestionsVi.map(
                                  (item) => (
                                    <li key={item}>• {item}</li>
                                  ),
                                )}
                              </ul>
                            </div>
                          ) : null}

                          <p className="mt-2.5 border-t border-[#B08A4A]/25 pt-1.5 text-[9.5px] text-[#EBD9B4]/70">
                            Nguồn:{' '}
                            {stylistVisionResult.aiProvider === 'ollama_vision'
                              ? `Qwen3.5-VL Local (${stylistVisionResult.model})`
                              : 'Chế độ dự phòng CV'}
                          </p>
                        </div>
                      ) : null}

                      <OpticalBlurVeil
                        visible={synthesizing}
                        resultKey={resolvedAfterUrl}
                        stepIndex={scanStepIndex}
                        progress={synthesisProgress}
                        onCancel={handleCancelSynthesis}
                      />
                    </div>
                    {motionReelControlBar}
                  </div>
                ) : (
                  /* STRICT P0-3: Portrait frame WITHOUT fake BeforeAfterSlider, WITHOUT lighting pills, WITHOUT fake badge! */
                  <div
                    data-testid="tryon-portrait-pending-or-error-stage"
                    className="relative aspect-[3/4] h-full max-h-full max-w-full overflow-hidden rounded-2xl border border-[#B08A4A]/45 bg-[#1C1410] shadow-[0_24px_64px_-24px_rgba(0,0,0,0.9)]"
                  >
                    <img
                      src={personFrame.dataUrl}
                      alt="Ảnh chân dung gốc của bạn"
                      data-testid="tryon-original-portrait-only"
                      className={`absolute inset-0 h-full w-full object-cover transition-all duration-300 ${
                        synthesisError && !synthesizing
                          ? 'scale-[1.01] opacity-40 brightness-75'
                          : 'opacity-88'
                      }`}
                    />

                    {/* Subtle top-left privacy TTL pill only */}
                    <span
                      data-testid="tryon-privacy-countdown"
                      className="pointer-events-none absolute top-3 left-3 z-10 inline-flex items-center gap-1 rounded-full border border-[#EBCF8F]/35 bg-[#1C1410]/76 px-2.5 py-0.5 font-mono text-[10px] text-[#EBCF8F] backdrop-blur-md"
                    >
                      <span aria-hidden="true">🔒</span>
                      <span>{formatMmSsCountdown(remainingSeconds)}</span>
                    </span>

                    {/* Clean, Dignified Luxury Atelier Error Recovery Overlay Card (100% Centered, Never Clipped) */}
                    {synthesisError && !synthesizing ? (
                      <div className="absolute inset-0 z-20 flex items-center justify-center bg-[#100B08]/78 p-3 backdrop-blur-[2px]">
                        <div
                          data-testid="tryon-error-recovery-card"
                          data-error-code={synthesisError.code}
                          role="alert"
                          className="flex max-h-full w-full max-w-[340px] flex-col items-center overflow-y-auto rounded-2xl border border-[#EBCF8F]/45 bg-[#1C1410]/96 p-4 text-center text-[#FBF7EF] shadow-[0_24px_64px_rgba(0,0,0,0.85)] backdrop-blur-xl sm:p-5"
                        >
                          <div className="flex flex-wrap items-center justify-center gap-1.5">
                            <span
                              data-testid="tryon-worker-status-pill"
                              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-mono text-[9.5px] font-medium ${
                                errorStatusBadge.isHealthy
                                  ? 'border-emerald-400/45 bg-emerald-950/60 text-emerald-200'
                                  : 'border-amber-400/55 bg-amber-950/65 text-amber-200'
                              }`}
                            >
                              <span
                                className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                                  errorStatusBadge.isHealthy
                                    ? 'bg-emerald-400'
                                    : 'bg-amber-400'
                                }`}
                              />
                              <span>{errorStatusBadge.label}</span>
                            </span>

                            <span
                              data-testid="tryon-quota-refund-notice"
                              className="inline-flex items-center rounded-full border border-emerald-400/45 bg-emerald-950/60 px-2.5 py-0.5 font-mono text-[9.5px] font-semibold text-emerald-200"
                            >
                              {synthesisError.quotaRefunded
                                ? '+1 lượt đã hoàn'
                                : '0 lượt bị trừ'}
                            </span>
                          </div>

                          <h3 className="mt-3 font-editorial text-xl font-normal text-[#FBF7EF]">
                            Chưa thể hoàn tất tạo sinh AI
                          </h3>

                          <p
                            data-testid="tryon-synthesis-error"
                            className="mt-1.5 text-xs leading-relaxed text-[#F4EBDA]/88"
                          >
                            {synthesisError.message}
                          </p>

                          {shouldRenderTryOnErrorGuidance(
                            synthesisError.message,
                            errorStatusBadge.guidanceDetail,
                          ) ? (
                            <p
                              data-testid="tryon-error-guidance"
                              className="mt-2.5 w-full rounded-lg border border-[#B08A4A]/28 bg-[#140E0B]/85 px-3 py-2 text-[10.5px] leading-snug text-[#EBD9B4]/82"
                            >
                              {errorStatusBadge.guidanceDetail}
                            </p>
                          ) : null}

                          <div className="mt-4 flex w-full flex-wrap items-center gap-2">
                            <button
                              type="button"
                              data-testid="tryon-retry-btn"
                              disabled={synthesizing}
                              onClick={handleRetrySynthesis}
                              className="min-w-[136px] flex-1 cursor-pointer rounded-full bg-gradient-to-r from-[#EBCF8F] via-[#D2AC65] to-[#B08A4A] px-4 py-2 text-[11px] font-semibold tracking-[0.08em] whitespace-nowrap uppercase text-[#1C1410] shadow-md transition-all hover:brightness-105 disabled:cursor-not-allowed disabled:opacity-60"
                            >
                              Thử lại ngay
                            </button>
                            <button
                              type="button"
                              data-testid="tryon-error-retake-btn"
                              onClick={handleRetakePhoto}
                              className="shrink-0 cursor-pointer rounded-full border border-[#EBCF8F]/45 bg-[#261B15] px-4 py-2 text-[11px] font-medium whitespace-nowrap text-[#EBCF8F] transition-colors hover:border-[#EBCF8F] hover:bg-[#33241B]"
                            >
                              Chụp lại
                            </button>
                          </div>
                        </div>
                      </div>
                    ) : null}

                    {/* 4-beat Anywear OpticalBlurVeil while synthesizing */}
                    <OpticalBlurVeil
                      visible={synthesizing}
                      resultKey={resolvedAfterUrl}
                      stepIndex={scanStepIndex}
                      progress={synthesisProgress}
                      onCancel={handleCancelSynthesis}
                    />
                  </div>
                )}
              </div>
            ) : inputTab === 'camera' ? (
              <SmartMirrorCamera
                selectedGarments={selectedGarmentsPip}
                privacyConsent={privacyConsent}
                onPrivacyConsentChange={setPrivacyConsent}
                fullBodyRequired={needsFullBodyFraming}
                capabilities={capabilities}
                onFrameCaptured={commitSessionPersonFrame}
                onFallbackToUpload={() => handleSwitchInputTab('upload')}
              />
            ) : (
              <PhotoUploadGate
                privacyConsent={privacyConsent}
                onPrivacyConsentChange={setPrivacyConsent}
                fullBodyRequired={needsFullBodyFraming}
                retentionSeconds={retentionSeconds}
                onFrameCaptured={commitSessionPersonFrame}
              />
            )}
          </div>

          {/* Left-Bottom Compact Compare Bar (directly beneath 3:4 stage) */}
          <div className="shrink-0">
            <CompactCompareBar
              savedLooks={savedLooks}
              activeLookId={viewingSavedLook?.id ?? null}
              canSaveCurrent={canSaveCurrent}
              onSaveCurrent={handleSaveCurrentLook}
              onSelectLook={(look) => {
                setSynthesisError(null);
                setViewingSavedLook(look);
                if (look.productId) {
                  const matched =
                    extendedProductById.get(look.productId) ??
                    (look.slug
                      ? allProducts.find((p) => p.slug === look.slug)
                      : undefined);
                  if (matched) {
                    handleWearProduct(matched);
                  }
                }
              }}
              onRemoveLook={handleRemoveSavedLook}
              onRetakePhoto={handleRetakePhoto}
              onDownloadResult={handleDownloadResult}
              canDownload={hasValidAiResult || Boolean(viewingSavedLook?.resultDataUrl)}
              onAddLookToCart={(look) => {
                setViewingSavedLook(look);
                let overrideSpecs: ActiveGarmentSpec[] | undefined;
                if (look.productId) {
                  const matched =
                    extendedProductById.get(look.productId) ??
                    (look.slug
                      ? allProducts.find((p) => p.slug === look.slug)
                      : undefined);
                  if (matched) {
                    handleWearProduct(matched);
                    const matchedVarIdx = look.variantId
                      ? Math.max(
                          0,
                          matched.variants.findIndex((v) => v.id === look.variantId),
                        )
                      : 0;
                    overrideSpecs = [
                      buildActiveGarmentSpec(
                        inferGarmentSlot(matched),
                        matched,
                        matchedVarIdx,
                        selectedSizeCode,
                      ),
                    ];
                  }
                }
                void handleAddToBag(overrideSpecs);
              }}
            />
          </div>
        </section>

        {/* RIGHT COLUMN — High-Conversion Wardrobe + Compact Variant/Size + Sticky Buy CTA */}
        <aside
          aria-label="Tủ đồ Atelier và đặt mua trực tiếp"
          className="flex min-h-0 flex-col overflow-hidden bg-[#1D1511]"
        >
          {/* Top Pinned Wardrobe Controls (`shrink-0`) */}
          <div className="shrink-0 space-y-2 border-b border-[#B08A4A]/20 px-4 pt-3 pb-2.5">
            {/* Row 1: Mode Switch (Thử 1 món | Phối cả bộ) + Active count */}
            <div className="flex items-center justify-between gap-2">
              <div
                role="group"
                aria-label="Kiểu ướm thử"
                className="inline-flex rounded-full border border-[#B08A4A]/30 bg-[#140E0B] p-0.5"
              >
                <button
                  type="button"
                  data-testid="tryon-mode-single"
                  aria-pressed={tryOnMode === TryOnMode.SINGLE}
                  onClick={() => handleSwitchTryOnMode(TryOnMode.SINGLE)}
                  className={`cursor-pointer rounded-full px-3 py-1 text-[11px] font-medium transition-colors ${
                    tryOnMode === TryOnMode.SINGLE
                      ? 'bg-[#EBCF8F] text-[#1C1410]'
                      : 'text-[#FBF7EF]/75 hover:text-[#EBCF8F]'
                  }`}
                >
                  Thử 1 món
                </button>
                <button
                  type="button"
                  data-testid="tryon-mode-outfit"
                  aria-pressed={tryOnMode === TryOnMode.MIX_MATCH_OUTFIT}
                  onClick={() =>
                    handleSwitchTryOnMode(TryOnMode.MIX_MATCH_OUTFIT)
                  }
                  className={`cursor-pointer rounded-full px-3 py-1 text-[11px] font-medium transition-colors ${
                    tryOnMode === TryOnMode.MIX_MATCH_OUTFIT
                      ? 'bg-[#EBCF8F] text-[#1C1410]'
                      : 'text-[#FBF7EF]/75 hover:text-[#EBCF8F]'
                  }`}
                >
                  Phối cả bộ
                </button>
              </div>

              <span className="font-mono text-[10px] text-[#EBCF8F]/85">
                Đang chọn {activeGarmentSpecs.length} món
              </span>
            </div>

            {/* Active Outfit Slot Chips (when Phối cả bộ) */}
            {tryOnMode === TryOnMode.MIX_MATCH_OUTFIT &&
            activeGarmentSpecs.length > 0 ? (
              <div
                data-testid="tryon-active-slot-chips"
                className="flex flex-wrap gap-1.5"
              >
                {activeGarmentSpecs.map((spec) => {
                  const isFocused = focusedSpec?.slot === spec.slot;
                  return (
                    <div
                      key={spec.slot}
                      className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[10px] transition-colors ${
                        isFocused
                          ? 'border-[#EBCF8F] bg-[#EBCF8F]/18 text-[#EBCF8F]'
                          : 'border-[#B08A4A]/30 bg-[#17110E] text-[#FBF7EF]/82'
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => setFocusedSlot(spec.slot)}
                        className="max-w-[140px] cursor-pointer truncate text-left"
                      >
                        <strong className="font-medium">
                          {SLOT_LABELS[spec.slot]}:
                        </strong>{' '}
                        {spec.name}
                      </button>
                      {activeGarmentSpecs.length > 1 ? (
                        <button
                          type="button"
                          onClick={() => handleRemoveSlot(spec.slot)}
                          aria-label={`Bỏ ${SLOT_LABELS[spec.slot]}`}
                          className="ml-0.5 cursor-pointer text-[#EBCF8F]/75 hover:text-white"
                        >
                          ×
                        </button>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            ) : null}

            {/* Product Line Context Gold Banner (when trying a full brand product line) */}
            {lineContext && lineScopedProducts.length > 0 ? (
              isLineFilterActive ? (
                <div
                  data-testid="tryon-line-context-banner"
                  className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[#EBCF8F]/45 bg-gradient-to-r from-[#2A1F16] via-[#241A13] to-[#1C1410] px-3 py-2 text-[11px] text-[#EBCF8F]"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <span
                      className="inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-[#EBCF8F]"
                      aria-hidden="true"
                    />
                    <span className="truncate font-medium">
                      Đang thử trọn dòng: {lineContext.productLineName} (
                      {lineScopedProducts.length} thiết kế)
                    </span>
                  </div>
                  <button
                    type="button"
                    data-testid="tryon-line-show-all-btn"
                    onClick={() => setLineFilterDismissed(true)}
                    className="shrink-0 cursor-pointer rounded-full border border-[#EBCF8F]/45 bg-[#1C1410]/85 px-2.5 py-0.5 text-[10px] font-medium text-[#EBCF8F] transition-colors hover:bg-[#EBCF8F] hover:text-[#1C1410]"
                  >
                    Xem tất cả thiết kế
                  </button>
                </div>
              ) : (
                <div className="flex items-center justify-between gap-2 rounded-xl border border-[#B08A4A]/25 bg-[#17110E] px-3 py-1.5 text-[10px] text-[#EBCF8F]/80">
                  <span className="truncate">
                    Đang xem toàn bộ Tủ Đồ Atelier
                  </span>
                  <button
                    type="button"
                    data-testid="tryon-line-refilter-btn"
                    onClick={() => {
                      setLineFilterDismissed(false);
                      setWardrobeSource('catalog');
                    }}
                    className="shrink-0 cursor-pointer text-[#EBCF8F] underline underline-offset-2 hover:text-white"
                  >
                    Lọc lại dòng {lineContext.productLineName}
                  </button>
                </div>
              )
            ) : null}

            {/* Row 2: Wardrobe Source Tabs (Trong Giỏ Hàng · Bộ Đang Phối · Tủ Đồ Atelier) */}
            <div
              role="tablist"
              aria-label="Nguồn tủ đồ"
              className="grid grid-cols-3 gap-1 rounded-xl border border-[#B08A4A]/22 bg-[#140E0B] p-1"
            >
              <button
                type="button"
                role="tab"
                aria-selected={wardrobeSource === 'cart'}
                data-testid="wardrobe-source-cart"
                onClick={() => setWardrobeSource('cart')}
                className={`cursor-pointer truncate rounded-lg px-2 py-1.5 text-[10px] font-medium transition-colors ${
                  wardrobeSource === 'cart'
                    ? 'bg-[#EBCF8F] text-[#1C1410]'
                    : 'text-[#FBF7EF]/75 hover:text-[#EBCF8F]'
                }`}
              >
                Trong Giỏ Hàng ({cartProducts.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={wardrobeSource === 'studio'}
                data-testid="wardrobe-source-studio"
                onClick={() => setWardrobeSource('studio')}
                className={`cursor-pointer truncate rounded-lg px-2 py-1.5 text-[10px] font-medium transition-colors ${
                  wardrobeSource === 'studio'
                    ? 'bg-[#EBCF8F] text-[#1C1410]'
                    : 'text-[#FBF7EF]/75 hover:text-[#EBCF8F]'
                }`}
              >
                Bộ Đang Phối ({studioProducts.length})
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={wardrobeSource === 'catalog'}
                data-testid="wardrobe-source-catalog"
                onClick={() => setWardrobeSource('catalog')}
                className={`cursor-pointer truncate rounded-lg px-2 py-1.5 text-[10px] font-medium transition-colors ${
                  wardrobeSource === 'catalog'
                    ? 'bg-[#EBCF8F] text-[#1C1410]'
                    : 'text-[#FBF7EF]/75 hover:text-[#EBCF8F]'
                }`}
              >
                Tủ Đồ Atelier ({allProducts.length})
              </button>
            </div>

            {/* Row 3: Category Quick Filters (Tất cả · Áo · Quần / Váy · Đầm · Áo khoác) */}
            {wardrobeSource === 'catalog' ? (
              <div className="flex flex-wrap gap-1">
                {CATEGORY_FILTER_OPTIONS.map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    data-testid={`wardrobe-filter-${opt.id.toLowerCase()}`}
                    aria-pressed={slotFilter === opt.id}
                    onClick={() => setSlotFilter(opt.id)}
                    className={`cursor-pointer rounded-full border px-2.5 py-0.5 text-[10px] transition-colors ${
                      slotFilter === opt.id
                        ? 'border-[#EBCF8F]/75 bg-[#EBCF8F]/16 text-[#EBCF8F]'
                        : 'border-[#B08A4A]/22 text-[#FBF7EF]/68 hover:text-[#EBCF8F]'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            ) : wardrobeSource === 'studio' && studioProducts.length >= 2 ? (
              <div className="flex justify-end">
                <button
                  type="button"
                  onClick={handleApplyEntireStudioOutfit}
                  className="cursor-pointer rounded-full border border-[#EBCF8F]/55 bg-[#1C1410] px-3 py-1 text-[10px] font-medium text-[#EBCF8F] transition-colors hover:bg-[#EBCF8F] hover:text-[#1C1410]"
                >
                  Mặc cả bộ đang phối ({studioProducts.length} món)
                </button>
              </div>
            ) : null}
            {/* Stage 2 Anywear Garment Drop & Ctrl+V Multilayer Parser Zone */}
            <MirrorGarmentDropZone
              compact
              enableGlobalPaste={false}
              headers={getGuestHeader()}
              onGarmentPayloadDrop={(payload) =>
                handleGarmentPayloadDrop(payload)
              }
              onSelectCatalogSuggestion={handleSelectParsedSuggestion}
              onOpenCameraScanner={() => setModalScannerOpen(true)}
            />
          </div>

          {/* ONLY This Middle 3:4 Garment Grid Scrolls (`flex-1 min-h-0 overflow-y-auto`) */}
          <div
            ref={wardrobeScrollRef}
            data-testid="tryon-wardrobe-grid-scroll"
            data-lenis-prevent=""
            className={`min-h-0 flex-1 overflow-y-auto px-4 py-2.5 ${styles.atelierScroll}`}
          >
            {displayedWardrobeProducts.length === 0 ? (
              <div className="flex h-full min-h-[160px] flex-col items-center justify-center rounded-xl border border-dashed border-[#B08A4A]/25 bg-[#16100C]/70 px-4 py-6 text-center">
                <p className="text-xs text-[#FBF7EF]/72">
                  {wardrobeSource === 'cart'
                    ? 'Giỏ hàng hiện chưa có thiết kế nào.'
                    : 'Chưa có bộ phối nào được lưu từ Phòng Phối Đồ.'}
                </p>
                <button
                  type="button"
                  onClick={() => setWardrobeSource('catalog')}
                  className="mt-2.5 cursor-pointer rounded-full border border-[#EBCF8F]/55 px-3.5 py-1 text-[10px] tracking-[0.14em] uppercase text-[#EBCF8F] transition-colors hover:bg-[#EBCF8F] hover:text-[#1C1410]"
                >
                  Mở Tủ Đồ Atelier
                </button>
              </div>
            ) : (
              <>
                <div className={styles.wardrobeGrid}>
                  {wardrobePagination.pageItems.map((product) => {
                  const isWorn = activeProductIds.has(product.id);
                  const thumbUrl =
                    product.variants[0]?.rackFrontUrl ||
                    product.variants[0]?.tryonFlatPreviewUrl ||
                    getPrimaryVariantImage(product, 0).flatUrl;
                  const fitBadge =
                    FIT_BADGE_LABELS[product.fitType] ?? 'REGULAR';
                  const slot = inferGarmentSlot(product);

                  return (
                    <button
                      key={product.id}
                      type="button"
                      draggable
                      onDragStart={(event) => {
                        attachTryVibeGarmentDragData(event.dataTransfer, {
                          productId: product.id,
                          variantId: product.variants[0]?.id,
                          slug: product.slug,
                          name: product.name,
                          imageUrl: thumbUrl,
                          colorName: product.variants[0]?.colorName,
                          colorHex: product.variants[0]?.colorHex,
                          priceVnd: product.minPriceVnd,
                          slot,
                          garmentCategory: product.tryonGarmentCategory,
                        });
                      }}
                      data-testid={`wardrobe-card-${product.slug}`}
                      aria-pressed={isWorn}
                      onClick={() => handleWearProduct(product)}
                      className={`group flex cursor-pointer flex-col overflow-hidden rounded-xl border text-left transition-all ${
                        isWorn
                          ? 'border-[#EBCF8F] bg-[#2D211A] ring-1 ring-[#EBCF8F]/75'
                          : 'border-[#B08A4A]/25 bg-[#17110E] hover:border-[#EBCF8F]/70'
                      }`}
                    >
                      <div className="relative aspect-[3/4] w-full overflow-hidden bg-[#F5EFE4]/95 p-1.5">
                        <img
                          src={thumbUrl}
                          alt={product.name}
                          loading="lazy"
                          className="h-full w-full object-contain transition-transform duration-300 group-hover:scale-[1.04]"
                        />
                        <span className="absolute top-1 left-1 rounded bg-[#1C1410]/82 px-1.5 py-0.5 text-[8px] font-medium tracking-[0.1em] text-[#EBCF8F]">
                          {fitBadge}
                        </span>
                        {isWorn ? (
                          <span className="absolute top-1 right-1 flex h-4 w-4 items-center justify-center rounded-full bg-[#EBCF8F] text-[9px] font-bold text-[#1C1410]">
                            ✓
                          </span>
                        ) : null}
                      </div>
                      <div className="p-1.5">
                        <p className="truncate text-[10.5px] font-medium text-[#FBF7EF]">
                          {product.name}
                        </p>
                        <p className="font-mono text-[9.5px] text-[#EBCF8F]">
                          {FORMAT_VND(product.minPriceVnd)}
                        </p>
                      </div>
                      </button>
                    );
                  })}
                </div>
                <PaginationBar
                  page={wardrobePagination.page}
                  totalPages={wardrobePagination.totalPages}
                  totalItems={wardrobePagination.totalItems}
                  pageSize={wardrobePagination.pageSize}
                  pageSizeOptions={[12, 24]}
                  itemLabel="thiết kế"
                  tone="dark"
                  compact
                  ariaLabel="Phân trang tủ đồ Phòng Thử Đồ AI"
                  onPageChange={(nextPage) => {
                    wardrobePagination.setPage(nextPage);
                    wardrobeScrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
                  }}
                  onPageSizeChange={(nextSize) => {
                    wardrobePagination.setPageSize(nextSize);
                    wardrobeScrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
                  }}
                />
              </>
            )}
          </div>

          {/* Compact Variant & Size Panel (Pinned directly above Sticky CTA) */}
          {focusedProduct ? (
            <div className="relative shrink-0 space-y-2 border-t border-[#B08A4A]/22 bg-[#231914] px-4 py-2.5">
              {/* Inline Measurement Editor Popover (never pushes Buy CTA off-screen) */}
              {showMeasureEditor ? (
                <div
                  data-testid="tryon-measurements-popover"
                  className="absolute right-3 bottom-full left-3 z-30 mb-2 rounded-2xl border border-[#EBCF8F]/45 bg-[#1B130F]/98 p-3.5 shadow-[0_24px_60px_-14px_rgba(0,0,0,0.9)] backdrop-blur-xl"
                >
                  <div className="mb-2 flex items-center justify-between">
                    <p className="text-[10px] font-medium tracking-[0.18em] uppercase text-[#EBCF8F]">
                      ✦ Tính chuẩn Size trong 5 giây
                    </p>
                    <button
                      type="button"
                      onClick={() => setShowMeasureEditor(false)}
                      className="cursor-pointer text-xs text-[#FBF7EF]/70 hover:text-[#EBCF8F]"
                    >
                      ✕ Đóng
                    </button>
                  </div>

                  <div className="grid grid-cols-2 gap-2.5 text-[11px]">
                    <label className="block">
                      <span className="flex justify-between text-[10px] text-[#FBF7EF]/75">
                        <span>Chiều cao</span>
                        <strong className="font-mono text-[#EBCF8F]">
                          {editHeightCm}cm
                        </strong>
                      </span>
                      <input
                        type="range"
                        data-testid="tryon-height-slider"
                        min={145}
                        max={190}
                        value={editHeightCm}
                        onChange={(e) => setEditHeightCm(Number(e.target.value))}
                        className={`mt-1 w-full ${styles.rangeGold}`}
                      />
                    </label>
                    <label className="block">
                      <span className="flex justify-between text-[10px] text-[#FBF7EF]/75">
                        <span>Cân nặng</span>
                        <strong className="font-mono text-[#EBCF8F]">
                          {editWeightKg}kg
                        </strong>
                      </span>
                      <input
                        type="range"
                        data-testid="tryon-weight-slider"
                        min={40}
                        max={95}
                        value={editWeightKg}
                        onChange={(e) => setEditWeightKg(Number(e.target.value))}
                        className={`mt-1 w-full ${styles.rangeGold}`}
                      />
                    </label>
                  </div>

                  <div className="mt-2">
                    <button
                      type="button"
                      onClick={() => setEditShowOptional3((prev) => !prev)}
                      className="cursor-pointer text-[10px] text-[#EBCF8F]/85 underline underline-offset-2 hover:text-[#EBCF8F]"
                    >
                      {editShowOptional3
                        ? 'Ẩn số đo 3 vòng tùy chọn'
                        : '+ Thêm số đo 3 vòng Ngực · Eo · Hông (tùy chọn)'}
                    </button>

                    {editShowOptional3 ? (
                      <div className="mt-1.5 grid grid-cols-3 gap-2 text-[10px]">
                        <label className="block">
                          <span className="text-[#FBF7EF]/70">Ngực (cm)</span>
                          <input
                            type="number"
                            min={60}
                            max={150}
                            placeholder="Ước tính"
                            value={editBustCm}
                            onChange={(e) => setEditBustCm(e.target.value)}
                            className="mt-0.5 w-full rounded-lg border border-[#B08A4A]/35 bg-[#140E0B] px-2 py-1 font-mono text-xs text-[#FBF7EF] outline-none focus:border-[#EBCF8F]"
                          />
                        </label>
                        <label className="block">
                          <span className="text-[#FBF7EF]/70">Eo (cm)</span>
                          <input
                            type="number"
                            min={45}
                            max={140}
                            placeholder="Ước tính"
                            value={editWaistCm}
                            onChange={(e) => setEditWaistCm(e.target.value)}
                            className="mt-0.5 w-full rounded-lg border border-[#B08A4A]/35 bg-[#140E0B] px-2 py-1 font-mono text-xs text-[#FBF7EF] outline-none focus:border-[#EBCF8F]"
                          />
                        </label>
                        <label className="block">
                          <span className="text-[#FBF7EF]/70">Hông (cm)</span>
                          <input
                            type="number"
                            min={65}
                            max={160}
                            placeholder="Ước tính"
                            value={editHipCm}
                            onChange={(e) => setEditHipCm(e.target.value)}
                            className="mt-0.5 w-full rounded-lg border border-[#B08A4A]/35 bg-[#140E0B] px-2 py-1 font-mono text-xs text-[#FBF7EF] outline-none focus:border-[#EBCF8F]"
                          />
                        </label>
                      </div>
                    ) : null}
                  </div>

                  <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex gap-1">
                      {BODY_FIT_PREFERENCE_OPTIONS.map((opt) => (
                        <button
                          key={opt.value}
                          type="button"
                          onClick={() => setEditFitPref(opt.value)}
                          className={`cursor-pointer rounded-full border px-2.5 py-0.5 text-[10px] ${
                            editFitPref === opt.value
                              ? 'border-[#EBCF8F] bg-[#EBCF8F] text-[#1C1410]'
                              : 'border-[#B08A4A]/30 text-[#FBF7EF]/75'
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                    <button
                      type="button"
                      data-testid="tryon-apply-measurements-btn"
                      disabled={sizeRecLoading}
                      onClick={() => void handleSaveMeasurementsInline()}
                      className="cursor-pointer rounded-full bg-[#EBCF8F] px-3.5 py-1 text-[10px] font-semibold text-[#1C1410] hover:brightness-105 disabled:opacity-50"
                    >
                      {sizeRecLoading ? 'Đang tính...' : 'Tính & Lưu Size'}
                    </button>
                  </div>
                </div>
              ) : null}

              {/* Floating 4-Zone <AnatomicalFitVisualizer /> Popover (never pushes Buy CTA off-screen) */}
              {!showMeasureEditor &&
              showFitVisualizer &&
              bodyProfile &&
              sizeRecommendation ? (
                <div
                  data-testid="tryon-fit-visualizer-popover"
                  className="absolute right-3 bottom-full left-3 z-30 mb-2 max-h-[min(560px,70vh)] overflow-y-auto rounded-2xl border border-[#EBCF8F]/45 bg-[#16100C]/98 p-2.5 shadow-[0_24px_60px_-14px_rgba(0,0,0,0.92)] backdrop-blur-xl"
                >
                  <div className="mb-1.5 flex items-center justify-between px-1">
                    <span className="text-[10px] font-medium tracking-[0.14em] uppercase text-[#EBCF8F]">
                      {focusedProduct.name} · {bodyProfile.heightCm}cm /{' '}
                      {bodyProfile.weightKg}kg
                    </span>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setShowFitVisualizer(false);
                          setShowMeasureEditor(true);
                        }}
                        className="cursor-pointer text-[10px] text-[#EBCF8F] underline underline-offset-2"
                      >
                        Đổi số đo
                      </button>
                      <button
                        type="button"
                        onClick={() => setShowFitVisualizer(false)}
                        className="cursor-pointer text-xs text-[#FBF7EF]/70 hover:text-[#EBCF8F]"
                      >
                        ✕
                      </button>
                    </div>
                  </div>
                  <AnatomicalFitVisualizer
                    recommendedSize={recommendedSizeLabel ?? 'M'}
                    selectedSize={
                      isCanonicalSizeCode(selectedSizeCode)
                        ? selectedSizeCode
                        : 'M'
                    }
                    onSelectSize={(nextSize) => setSelectedSizeCode(nextSize)}
                    fitZones={sizeRecommendation.fitZones}
                    allSizesFitZones={sizeRecommendation.allSizesFitZones}
                    availableSizes={availableSizes}
                    estimatedMeasurements={
                      sizeRecommendation.estimatedMeasurements
                    }
                    rationaleVi={sizeRecommendation.rationaleVi}
                    crowdAdjusted={Boolean(sizeRecommendation.crowdAdjusted)}
                    crowdAdjustmentReason={
                      sizeRecommendation.crowdAdjustmentReason ?? null
                    }
                    theme="dark"
                    compact
                  />
                </div>
              ) : null}

              {/* Color Swatches */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-[10px] font-medium tracking-[0.14em] uppercase text-[#EBCF8F]">
                  Màu sắc:{' '}
                  <span className="text-[#FBF7EF]">
                    {focusedVariant?.colorName ?? 'Nguyên bản'}
                  </span>
                </p>

                <div className="flex flex-wrap items-center gap-1.5">
                  {focusedProduct.variants.map((variant, idx) => {
                    const active = idx === focusedVariantIdx;
                    return (
                      <button
                        key={variant.id}
                        type="button"
                        data-testid={`tryon-color-swatch-${idx}`}
                        data-color-name={variant.colorName}
                        aria-pressed={active}
                        onClick={() => handleSelectColorSwatch(idx)}
                        className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[10.5px] transition-all ${
                          active
                            ? 'border-[#EBCF8F] bg-[#EBCF8F]/16 text-[#EBCF8F]'
                            : 'border-[#B08A4A]/30 bg-[#17110E] text-[#FBF7EF]/82 hover:border-[#EBCF8F]/65'
                        }`}
                      >
                        <span
                          className="h-3 w-3 rounded-full border border-white/25 shadow-inner"
                          style={{ backgroundColor: variant.colorHex }}
                        />
                        <span>{variant.colorName}</span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Strictly Ordered Canonical Size Pills (XS · S · M · L · XL) + Inline Size Advisor */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div
                  data-testid="tryon-size-list"
                  className="flex flex-wrap items-center gap-1.5"
                >
                  {availableSizes.map((sku) => {
                    const selected = selectedSizeCode === sku.sizeCode;
                    return (
                      <button
                        key={sku.sizeCode}
                        type="button"
                        data-testid={`tryon-size-btn-${sku.sizeCode}`}
                        disabled={!sku.inStock}
                        aria-pressed={selected}
                        onClick={() => setSelectedSizeCode(sku.sizeCode)}
                        className={`min-w-[36px] cursor-pointer rounded-full border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                          selected
                            ? 'border-[#EBCF8F] bg-[#EBCF8F] text-[#1C1410]'
                            : !sku.inStock
                              ? 'cursor-not-allowed border-white/10 text-white/30 line-through'
                              : 'border-[#B08A4A]/38 bg-[#17110E] text-[#FBF7EF]/88 hover:border-[#EBCF8F]'
                        }`}
                      >
                        {sku.sizeCode}
                      </button>
                    );
                  })}
                </div>

                <div
                  data-testid="tryon-size-recommendation"
                  className="flex flex-wrap items-center gap-1.5 text-[10.5px] text-[#FBF7EF]/85"
                >
                  {bodyProfile && recommendedSizeLabel ? (
                    <>
                      <span>
                        Cỡ thực tế:{' '}
                        <strong className="text-[#EBCF8F]">
                          Size {recommendedSizeLabel}
                        </strong>
                        {recommendedFitLabel ? ` · ${recommendedFitLabel}` : ''}
                      </span>
                      {sizeRecommendation ? (
                        <button
                          type="button"
                          data-testid="tryon-toggle-fit-visualizer-btn"
                          onClick={() => {
                            setShowMeasureEditor(false);
                            setShowFitVisualizer((prev) => !prev);
                          }}
                          className={`shrink-0 cursor-pointer rounded-full border px-2 py-0.5 text-[10px] font-medium transition-colors ${
                            showFitVisualizer
                              ? 'border-[#EBCF8F] bg-[#EBCF8F] text-[#1C1410]'
                              : 'border-[#EBCF8F]/55 bg-[#2A1E17] text-[#EBCF8F] hover:bg-[#EBCF8F] hover:text-[#1C1410]'
                          }`}
                        >
                          4 vùng phom
                        </button>
                      ) : null}
                      <button
                        type="button"
                        data-testid="tryon-edit-measurements-btn"
                        onClick={() => {
                          setShowFitVisualizer(false);
                          setShowMeasureEditor((prev) => !prev);
                        }}
                        className="shrink-0 cursor-pointer rounded-full border border-[#B08A4A]/45 bg-[#17110E] px-2 py-0.5 text-[10px] font-medium text-[#EBCF8F] transition-colors hover:border-[#EBCF8F] hover:bg-[#2C2018]"
                      >
                        Chỉnh số đo
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      data-testid="tryon-calculate-size-cta"
                      onClick={() => {
                        setShowFitVisualizer(false);
                        setShowMeasureEditor((prev) => !prev);
                      }}
                      className="cursor-pointer rounded-full border border-[#EBCF8F]/65 bg-[#2A1E17] px-3 py-1 text-[10px] font-medium text-[#EBCF8F] transition-colors hover:bg-[#EBCF8F] hover:text-[#1C1410]"
                    >
                      ✦ Tính chuẩn Size của bạn trong 5 giây
                    </button>
                  )}
                </div>
              </div>
            </div>
          ) : null}

          {/* Sticky High-Conversion Try-On Conversion Bar (`flex-shrink: 0`, ALWAYS visible!) */}
          <div
            data-testid="tryon-conversion-bar"
            className="shrink-0 border-t border-[#B08A4A]/32 bg-[#18110D] px-4 py-3"
          >
            <div className="mb-2 flex items-baseline justify-between gap-2">
              <div className="min-w-0">
                <p className="truncate text-[11px] font-medium text-[#FBF7EF]">
                  {tryOnMode === TryOnMode.MIX_MATCH_OUTFIT &&
                  activeGarmentSpecs.length >= 2
                    ? `Bộ phối ${activeGarmentSpecs.length} món · Size ${selectedSizeCode}`
                    : `${focusedProduct?.name ?? 'Thiết kế Atelier'} · ${focusedVariant?.colorName ?? 'Nguyên bản'} · Size ${selectedSizeCode}`}
                </p>
              </div>
              <p
                data-testid="tryon-conversion-price"
                className="font-editorial shrink-0 text-xl font-semibold text-[#EBCF8F]"
              >
                {formattedPrice}
              </p>
            </div>

            <button
              type="button"
              data-testid="tryon-add-to-bag-btn"
              disabled={addingToCart || activeGarmentSpecs.length === 0}
              onClick={() => void handleAddToBag()}
              className={`w-full cursor-pointer rounded-full px-5 py-2.5 text-xs tracking-[0.12em] uppercase disabled:cursor-not-allowed disabled:opacity-50 ${styles.ctaGoldButton}`}
            >
              {ctaLabel}
            </button>

            {cartNotice ? (
              <p
                role="status"
                data-testid="tryon-cart-notice"
                className="mt-1.5 truncate text-center text-[10.5px] text-[#EBCF8F]"
              >
                {cartNotice}
              </p>
            ) : null}
          </div>
        </aside>
      </div>
    </div>
  );

  // Modal renders into top-level `document.body` portal (`z-index: 1200`) for complete z-index isolation
  if (!embedded && mounted && typeof document !== 'undefined') {
    return createPortal(studioShell, document.body);
  }

  return studioShell;
}
