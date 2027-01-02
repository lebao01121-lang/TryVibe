import {
  ErrorCode,
  asRecord,
  foldVietnamese,
  type AccessoryOverlayLayerDto,
  type AddOutfitBundleItemDto,
  type AddOutfitBundleRequestDto,
  type AddOutfitBundleResponseDto,
  type CreateSavedOutfitRequestDto,
  type CustomerSavedOutfitDto,
  type GenderAffinity,
  type GenderSwitchMode,
  type LookbookPresetDto,
  type ModelComboRenderJobDto,
  type ModelComboRenderStatus,
  type ModelGender,
  type ModelOutfitComboDto,
  type ModelRenderTier,
  type ModelStylingBrandOptionDto,
  type OutfitHotspotPinDto,
  type OutfitOccasion,
  type OutfitSlot,
  type RequestModelComboRenderDto,
  type ResolveOutfitSlotsRequestDto,
  type ResolveOutfitSlotsResponseDto,
  type StudioModelDto,
  type VtonQueuePriority,
  type WardrobeCandidateDto,
  type WardrobeCandidateSkuDto,
  type WardrobeSubCategory,
} from '@atelier/contracts';
import { apiFetch, type ApiFetchResult } from '@/lib/api-client';
import { normalizeMediaUrl, rewriteLocalMinioUrl } from '@/lib/media-url';

const STOREFRONT_MODEL_STYLING_BASE = '/bff/v1/storefront/model-styling';
const CUSTOMER_ME_BASE = '/bff/v1/customers/me';

// ============================================================================
// Typed Error Handling
// ============================================================================

export class ModelStylingApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(params: {
    status: number;
    code: string;
    message: string;
    details?: unknown;
  }) {
    super(params.message);
    this.name = 'ModelStylingApiError';
    this.status = params.status;
    this.code = params.code;
    this.details = params.details;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export function isModelStylingApiError(
  err: unknown,
): err is ModelStylingApiError {
  return err instanceof ModelStylingApiError;
}

export function isModelStylingAbortError(err: unknown): boolean {
  if (!err) return false;
  if (err instanceof DOMException && err.name === 'AbortError') return true;
  if (err instanceof Error && err.name === 'AbortError') return true;
  if (
    typeof err === 'object' &&
    'name' in err &&
    (err as { name?: unknown }).name === 'AbortError'
  ) {
    return true;
  }
  return false;
}

function createAbortError(): Error {
  const err = new Error('The request was aborted.');
  err.name = 'AbortError';
  return err;
}

// ============================================================================
// Hydrated Storefront Model Styling DTOs (100% aligned with BFF :4000)
// ============================================================================

export interface StorefrontWardrobeCandidateSkuDto
  extends WardrobeCandidateSkuDto {
  priceVnd?: number;
  effectivePriceVnd?: number;
  flashSaleActive?: boolean;
  flashSalePriceVnd?: number | null;
  flashSaleItemId?: string | null;
  flashQuotaRemaining?: number | null;
  discountPct?: number;
  imageUrl?: string | null;
  lookbookMainUrl?: string | null;
  tryonFlatPreviewUrl?: string | null;
  flatAssetUrl?: string | null;
}

export type StorefrontWardrobeSubCategory = WardrobeSubCategory;

export interface StorefrontBrandOptionDto extends ModelStylingBrandOptionDto {
  id: string;
  slug: string;
  name: string;
  productCount: number;
}

export interface StorefrontWardrobeCandidateDto
  extends Omit<WardrobeCandidateDto, 'skus'> {
  brandId?: string | null;
  brandSlug?: string | null;
  brandName?: string | null;
  backImageUrl?: string | null;
  colorFamily?: string | null;
  renderedColorName?: string | null;
  productLineId?: string | null;
  fabricCloseupUrl?: string | null;
  fabricCompositionVi?: string | null;
  accessoryCutoutUrl?: string | null;
  model3dUrl?: string | null;
  physicalWidthCm?: number | null;
  isInstantPrebaked?: boolean;
  triggersGenderSwitchTo?: ModelGender | null;
  availableQty?: number;
  effectivePriceVnd?: number;
  flashSaleActive?: boolean;
  flashSalePriceVnd?: number | null;
  flashSaleItemId?: string | null;
  flashQuotaRemaining?: number | null;
  discountPct?: number;
  skus: StorefrontWardrobeCandidateSkuDto[];
}

export interface StorefrontLookbookPresetDto
  extends Omit<LookbookPresetDto, 'resolvedProducts'> {
  presetCode?: string;
  occasionTag?: OutfitOccasion;
  outfitGroupId?: string | null;
  frontImageUrl?: string;
  resolvedProducts?: StorefrontWardrobeCandidateDto[];
}

export interface StorefrontModelStylingOccasionSummaryDto {
  code: OutfitOccasion;
  labelVi: string;
  count: number;
}

export interface StorefrontModelStylingBootstrapDto {
  studioModels: StudioModelDto[];
  presets: StorefrontLookbookPresetDto[];
  occasions: StorefrontModelStylingOccasionSummaryDto[];
  brands?: StorefrontBrandOptionDto[];
}

export interface StorefrontBootstrapQuery {
  occasion?: string;
  gender?: string;
}

export interface StorefrontResolveOutfitSlotsResponseDto
  extends Omit<ResolveOutfitSlotsResponseDto, 'resolvedProducts'> {
  resolvedProducts: StorefrontWardrobeCandidateDto[];
}

export interface StorefrontWardrobeCandidatesQuery {
  slot?: OutfitSlot;
  subCategory?: StorefrontWardrobeSubCategory;
  brandId?: string;
  brandSlug?: string;
  gender?: GenderAffinity | 'ALL';
  genderAffinity?: GenderAffinity | 'ALL';
  modelGender?: ModelGender;
  activeModelGender?: ModelGender;
  studioModelId?: string;
  activeStudioModelId?: string;
  genderSwitchMode?: GenderSwitchMode;
  occasion?: OutfitOccasion | string;
  productLineId?: string;
  colorFamily?: string;
  search?: string;
  q?: string;
  inStockOnly?: boolean;
  minPriceVnd?: number;
  maxPriceVnd?: number;
  headwearProductId?: string;
  topProductId?: string;
  bottomProductId?: string;
  onePieceProductId?: string;
  outerwearProductId?: string;
  socksProductId?: string;
  footwearProductId?: string;
  accessoryProductId?: string;
  companionProductId?: string;
  page?: number;
  limit?: number;
}

export interface StorefrontWardrobeCandidatesResponseDto {
  items: StorefrontWardrobeCandidateDto[];
  total: number;
  page: number;
  limit: number;
  pageSize: number;
  totalPages: number;
  activeStudioModelId: string | null;
  activeModelGender: ModelGender | null;
}

export interface StorefrontModelComboRenderResponseDto
  extends Omit<ModelComboRenderJobDto, 'jobId' | 'priorityClass' | 'createdAt'> {
  jobId: string | null;
  priorityClass?: VtonQueuePriority;
  status: ModelComboRenderStatus;
  renderTier: ModelRenderTier;
  queuePosition: number | null;
  resultImageUrl: string | null;
  comboRecord?: ModelOutfitComboDto | null;
  accessoryOverlay?: AccessoryOverlayLayerDto | null;
  stageOverlays?: AccessoryOverlayLayerDto[];
  hotspots?: OutfitHotspotPinDto[];
  resolvedProducts?: StorefrontWardrobeCandidateDto[];
  createdAt?: string;
}

export interface StorefrontCreateSavedOutfitRequestDto
  extends CreateSavedOutfitRequestDto {
  sourcePresetId?: string;
  modelGender?: ModelGender;
  isGenderPinned?: boolean;
}

export interface StorefrontDeleteSavedOutfitResponseDto {
  deleted: boolean;
  id: string;
}

export interface StorefrontAddOutfitBundleItemInput
  extends AddOutfitBundleItemDto {
  productName?: string;
  titleSnapshot?: string;
  unitPriceVnd?: number;
  imageUrl?: string | null;
  flashSaleItemId?: string | null;
  flashSalePriceVnd?: number | null;
}

export interface SubscribeBackInStockRequestDto {
  productId: string;
  skuId: string;
  skuCode?: string;
  sizeCode?: string | null;
  email?: string;
  phone?: string;
  sourceChannel?: string;
}

export interface SubscribeBackInStockResponseDto {
  subscribed: boolean;
  message?: string;
  id?: string;
}

export type ModelStylingTelemetryEventType =
  | 'MODEL_STYLING_PERSONAL_TRYON'
  | 'MODEL_STYLING_SAVED';

export interface RecordModelStylingTelemetryRequestDto {
  eventType: ModelStylingTelemetryEventType;
  productIds: string[];
  skuIds?: string[];
  studioModelId?: string | null;
  comboHash?: string | null;
}

export interface RecordModelStylingTelemetryResponseDto {
  recorded: boolean;
}

export interface StorefrontAddOutfitBundleRequestDto
  extends Omit<AddOutfitBundleRequestDto, 'items'> {
  items: StorefrontAddOutfitBundleItemInput[];
}

// ============================================================================
// Internal Helpers
// ============================================================================

function buildQueryString(params?: Record<string, unknown>): string {
  if (!params) return '';
  const searchParams = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    if (typeof value === 'boolean') {
      searchParams.set(key, value ? 'true' : 'false');
      continue;
    }
    if (typeof value === 'number') {
      if (Number.isFinite(value)) {
        searchParams.set(key, String(value));
      }
      continue;
    }
    const str = String(value).trim();
    if (str.length > 0) {
      searchParams.set(key, str);
    }
  }
  const qs = searchParams.toString();
  return qs ? `?${qs}` : '';
}

function unwrapApiResult<T>(
  result: ApiFetchResult<T>,
  fallbackMessage: string,
  signal?: AbortSignal,
  isCustomerEndpoint = false,
): T {
  if (signal?.aborted) {
    throw createAbortError();
  }

  if (!result.ok || result.data === null || result.data === undefined) {
    const fallbackCode =
      result.status === 401 && isCustomerEndpoint
        ? 'AUTH_REQUIRED_FOR_SERVICE'
        : result.status === 422
          ? ErrorCode.VALIDATION_ERROR
          : ErrorCode.INTERNAL_ERROR;

    const rawCode = result.error?.code;
    const code =
      typeof rawCode === 'string' && rawCode.trim().length > 0
        ? rawCode.trim()
        : fallbackCode;

    const rawMessage = result.error?.message;
    const message =
      typeof rawMessage === 'string' && rawMessage.trim().length > 0
        ? rawMessage.trim()
        : fallbackMessage;

    throw new ModelStylingApiError({
      status: result.status,
      code,
      message,
      details: result.error?.details,
    });
  }

  return result.data;
}

// ============================================================================
// Client-Side Model Styling Asset URL Normalization & Safe Fallbacks
// ============================================================================

export const STOREFRONT_STUDIO_LOOK_FALLBACKS = {
  maleFront: '/studio-looks/model-male-base.webp',
  maleBack: '/studio-looks/model-male-back.webp',
  presetCongSo: '/studio-looks/preset-cong-so-ceo.webp',
  presetDaoPho: '/studio-looks/preset-dao-pho-weekend.webp',
  presetTheThao: '/studio-looks/preset-the-thao-active.webp',
  presetDuLich: '/studio-looks/preset-du-lich-outdoor.webp',
  maleCashmereTrench: '/studio-looks/preset-cong-so-ceo.webp',
  malePoloGabardine: '/studio-looks/preset-dao-pho-weekend.webp',
} as const;

const CLIENT_EXISTING_STUDIO_LOOK_FILES: ReadonlySet<string> = new Set([
  'atelier-loft-bg.webp',
  'model-male-base.webp',
  'model-male-back.webp',
  'preset-cong-so-ceo.webp',
  'preset-cong-so-ceo-thumb.webp',
  'preset-dao-pho-weekend.webp',
  'preset-dao-pho-weekend-thumb.webp',
  'preset-the-thao-active.webp',
  'preset-the-thao-active-thumb.webp',
  'preset-du-lich-outdoor.webp',
  'preset-du-lich-outdoor-thumb.webp',
]);

const CLIENT_UNCUTOUT_LOOKBOOK_REGEX =
  /(?:-lookbook|-flat-preview)\.(?:webp|jpe?g|png|avif)$/i;

export type StorefrontModelStylingAssetKind =
  | 'model_front'
  | 'model_back'
  | 'preset_front'
  | 'preset_back'
  | 'preset_thumb'
  | 'combo_front'
  | 'combo_back'
  | 'product_image'
  | 'fabric_closeup'
  | 'accessory_cutout'
  | 'hand_mask';

export interface NormalizeStorefrontAssetUrlOptions {
  kind: StorefrontModelStylingAssetKind;
  gender?: string | null;
  presetCode?: string | null;
  slug?: string | null;
  occasion?: string | null;
}

function foldClientHint(parts: ReadonlyArray<string | null | undefined>): string {
  return foldVietnamese(
    parts
      .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
      .join(' '),
  );
}

function resolveClientLookFallback(
  options: NormalizeStorefrontAssetUrlOptions,
  rawUrl?: string | null,
): string {
  const hint = foldClientHint([
    options.presetCode,
    options.slug,
    options.occasion,
    rawUrl,
  ]);
  if (/(du-lich|du_lich|resort|outdoor|khoac-gio|windbreaker)/.test(hint)) {
    return STOREFRONT_STUDIO_LOOK_FALLBACKS.presetDuLich;
  }
  if (/(the-thao|the_thao|active|gym|tiec|su-kien|su_kien)/.test(hint)) {
    return STOREFRONT_STUDIO_LOOK_FALLBACKS.presetTheThao;
  }
  if (/(trench|khoac|jacket|blazer|ceo|cong-so|cong_so|oxford)/.test(hint)) {
    return STOREFRONT_STUDIO_LOOK_FALLBACKS.presetCongSo;
  }
  return STOREFRONT_STUDIO_LOOK_FALLBACKS.presetDaoPho;
}

function toClientThumbUrl(frontUrl: string): string {
  const clean = (frontUrl.split(/[?#]/)[0] ?? frontUrl).trim();
  const match = /^\/studio-looks\/(preset-[a-z0-9-]+)\.webp$/i.exec(clean);
  if (match && match[1]) {
    const thumbFile = `${match[1]}-thumb.webp`;
    if (CLIENT_EXISTING_STUDIO_LOOK_FILES.has(thumbFile)) {
      return `/studio-looks/${thumbFile}`;
    }
  }
  return frontUrl;
}

function resolveClientProductImageFallback(slug?: string | null, rawUrl?: string | null): string {
  const h = foldClientHint([slug, rawUrl]);
  if (/(giay|sneaker|loafer|dep)/.test(h)) return '/products/giay-sneaker-nam-da-minimal-1.webp';
  if (/(nuoc-hoa|edp)/.test(h)) return '/products/nuoc-hoa-nam-edp-no01-woody-vetiver-1.webp';
  if (/(balo|tui|vi|that-lung|non|tat|vo|boxer|lot)/.test(h)) return '/products/balo-laptop-nam-chong-tham-156-1.webp';
  if (/(jeans|cargo|jogger|quan-tay|quan-dai|quan-short|quan)/.test(h)) return '/products/quan-tay-nam-xep-ly-tailored-1.webp';
  if (/(khoac|bomber|hoodie|blazer)/.test(h)) return '/products/ao-khoac-gio-nam-truot-nuoc-1.webp';
  if (/(so-mi|oxford|linen)/.test(h)) return '/products/ao-so-mi-nam-oxford-tay-dai-1.webp';
  return '/products/ao-polo-det-kim-bong-ai-cap-1.webp';
}

export function normalizeStorefrontModelStylingAssetUrl(
  rawUrl: string | null | undefined,
  options: NormalizeStorefrontAssetUrlOptions,
): string | null {
  const kind = options.kind;
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';

  const fallback = (): string | null => {
    switch (kind) {
      case 'model_front':
        return STOREFRONT_STUDIO_LOOK_FALLBACKS.maleFront;
      case 'model_back':
        return STOREFRONT_STUDIO_LOOK_FALLBACKS.maleBack;
      case 'preset_front':
      case 'combo_front':
        return resolveClientLookFallback(options, trimmed);
      case 'preset_thumb':
        return toClientThumbUrl(resolveClientLookFallback(options, trimmed));
      case 'product_image':
        return resolveClientProductImageFallback(options.slug, trimmed);
      default:
        return null;
    }
  };

  if (!trimmed || trimmed.toLowerCase().includes('atelier-private-tryon')) {
    return fallback();
  }

  const normalized = rewriteLocalMinioUrl(trimmed);

  let pathname = normalized.split(/[?#]/)[0] ?? normalized;
  let isAbsoluteHttp = false;
  if (/^https?:\/\//i.test(normalized)) {
    try {
      pathname = new URL(normalized).pathname;
      isAbsoluteHttp = true;
    } catch {
      return fallback();
    }
  }

  if (kind === 'accessory_cutout' || kind === 'hand_mask') {
    const lowerPath = pathname.toLowerCase();
    if (
      lowerPath.startsWith('/studio-looks/') ||
      lowerPath.startsWith('/assets/') ||
      lowerPath.startsWith('/products/') ||
      lowerPath.startsWith('/campaigns/') ||
      /\/seed\//.test(lowerPath)
    ) {
      return null;
    }
    const isDedicatedCutoutExt =
      lowerPath.endsWith('.png') ||
      (lowerPath.endsWith('.webp') && lowerPath.includes('/studio-alpha/'));
    if (
      kind === 'accessory_cutout' &&
      (!isDedicatedCutoutExt || CLIENT_UNCUTOUT_LOOKBOOK_REGEX.test(pathname))
    ) {
      return null;
    }
    if (isAbsoluteHttp || normalized.startsWith('/')) {
      return normalized;
    }
    return null;
  }

  if (pathname.startsWith('/studio-looks/')) {
    const rel = pathname.slice('/studio-looks/'.length);
    if (rel && !rel.includes('/') && CLIENT_EXISTING_STUDIO_LOOK_FILES.has(rel)) {
      const canonical = `/studio-looks/${rel}`;
      return kind === 'preset_thumb' ? toClientThumbUrl(canonical) : canonical;
    }
    switch (kind) {
      case 'model_front':
        return STOREFRONT_STUDIO_LOOK_FALLBACKS.maleFront;
      case 'model_back':
      case 'preset_back':
      case 'combo_back':
        return STOREFRONT_STUDIO_LOOK_FALLBACKS.maleBack;
      case 'preset_front':
      case 'combo_front':
        return resolveClientLookFallback(options, pathname);
      case 'product_image':
        return resolveClientProductImageFallback(options.slug, pathname);
      case 'preset_thumb':
        return toClientThumbUrl(resolveClientLookFallback(options, pathname));
      case 'fabric_closeup':
        return null;
    }
  }

  if (pathname.startsWith('/assets/')) {
    switch (kind) {
      case 'model_front':
        return STOREFRONT_STUDIO_LOOK_FALLBACKS.maleFront;
      case 'model_back':
      case 'preset_back':
      case 'combo_back':
        return STOREFRONT_STUDIO_LOOK_FALLBACKS.maleBack;
      case 'preset_front':
      case 'combo_front':
        return resolveClientLookFallback(options, pathname);
      case 'product_image':
        return resolveClientProductImageFallback(options.slug, pathname);
      case 'preset_thumb':
        return toClientThumbUrl(resolveClientLookFallback(options, pathname));
      case 'fabric_closeup':
        return null;
    }
  }

  return kind === 'preset_thumb' ? toClientThumbUrl(normalized) : normalized;
}

export function sanitizeStorefrontAccessoryOverlay(
  overlay: AccessoryOverlayLayerDto | null | undefined,
): AccessoryOverlayLayerDto | null {
  if (!overlay) return null;
  const validCutout = normalizeStorefrontModelStylingAssetUrl(
    overlay.accessoryCutoutUrl,
    { kind: 'accessory_cutout' },
  );
  const validHandMask = normalizeStorefrontModelStylingAssetUrl(
    overlay.foregroundHandMaskUrl,
    { kind: 'hand_mask' },
  );
  const hiddenByOuterwear = Boolean(
    (overlay as AccessoryOverlayLayerDto & { hiddenByOuterwear?: boolean })
      .hiddenByOuterwear,
  );
  if (!validCutout && !overlay.hiddenByLongBottom && !hiddenByOuterwear) {
    return null;
  }
  return {
    ...overlay,
    accessoryCutoutUrl: validCutout,
    foregroundHandMaskUrl: validHandMask,
    handOcclusionEnabled:
      Boolean(overlay.handOcclusionEnabled) && Boolean(validHandMask),
  };
}

export function sanitizeStorefrontStageOverlays(
  overlays: readonly AccessoryOverlayLayerDto[] | null | undefined,
): AccessoryOverlayLayerDto[] {
  if (!Array.isArray(overlays) || overlays.length === 0) return [];
  const sanitized: AccessoryOverlayLayerDto[] = [];
  for (const raw of overlays) {
    const clean = sanitizeStorefrontAccessoryOverlay(raw);
    if (clean) sanitized.push(clean);
  }
  return sanitized.sort((a, b) => (a.zIndex ?? 10) - (b.zIndex ?? 10));
}

export function normalizeStorefrontModel3dGlbUrl(
  rawUrl: string | null | undefined,
): string | null {
  const normalized = normalizeMediaUrl(rawUrl);
  if (!normalized) return null;
  const lower = normalized.toLowerCase();
  if (
    lower.includes('atelier-private-tryon') ||
    lower.includes('atelier-documents') ||
    lower.includes('/raw/')
  ) {
    return null;
  }
  let pathname = lower.split(/[?#]/)[0] ?? lower;
  if (/^https?:\/\//i.test(normalized)) {
    try {
      pathname = new URL(normalized).pathname.toLowerCase();
    } catch {
      return null;
    }
  }
  return pathname.endsWith('.glb') ? normalized : null;
}

function normalizeCandidateAssets(
  item: StorefrontWardrobeCandidateDto,
): StorefrontWardrobeCandidateDto {
  const normalizeProdImg = (raw: string | null | undefined) =>
    raw
      ? normalizeStorefrontModelStylingAssetUrl(raw, {
          kind: 'product_image',
          slug: item.slug,
          gender: item.genderAffinity,
        })
      : null;

  return {
    ...item,
    model3dUrl: normalizeStorefrontModel3dGlbUrl(item.model3dUrl),
    imageUrl: normalizeStorefrontModelStylingAssetUrl(item.imageUrl, {
      kind: 'product_image',
      slug: item.slug,
      gender: item.genderAffinity,
    }),
    ...(item.flatAssetUrl !== undefined
      ? {
          flatAssetUrl: normalizeProdImg(item.flatAssetUrl),
        }
      : {}),
    ...(Array.isArray(item.skus)
      ? {
          skus: item.skus.map((sku) => ({
            ...sku,
            ...(sku.imageUrl !== undefined
              ? { imageUrl: normalizeProdImg(sku.imageUrl) }
              : {}),
            ...(sku.lookbookMainUrl !== undefined
              ? { lookbookMainUrl: normalizeProdImg(sku.lookbookMainUrl) }
              : {}),
            ...(sku.tryonFlatPreviewUrl !== undefined
              ? {
                  tryonFlatPreviewUrl: normalizeProdImg(sku.tryonFlatPreviewUrl),
                }
              : {}),
            ...(sku.flatAssetUrl !== undefined
              ? { flatAssetUrl: normalizeProdImg(sku.flatAssetUrl) }
              : {}),
          })),
        }
      : {}),
    ...(item.fabricCloseupUrl !== undefined
      ? {
          fabricCloseupUrl: normalizeStorefrontModelStylingAssetUrl(
            item.fabricCloseupUrl,
            {
              kind: 'fabric_closeup',
              slug: item.slug,
              gender: item.genderAffinity,
            },
          ),
        }
      : {}),
    ...(item.accessoryCutoutUrl !== undefined
      ? {
          accessoryCutoutUrl: normalizeStorefrontModelStylingAssetUrl(
            item.accessoryCutoutUrl,
            {
              kind: 'accessory_cutout',
              slug: item.slug,
              gender: item.genderAffinity,
            },
          ),
        }
      : {}),
  };
}

function normalizeStudioModelAssets(model: StudioModelDto): StudioModelDto {
  return {
    ...model,
    baseFrontImageUrl:
      normalizeStorefrontModelStylingAssetUrl(model.baseFrontImageUrl, {
        kind: 'model_front',
        gender: model.gender,
      }) ?? STOREFRONT_STUDIO_LOOK_FALLBACKS.maleFront,
    ...(model.baseBackImageUrl !== undefined
      ? {
          baseBackImageUrl: normalizeStorefrontModelStylingAssetUrl(
            model.baseBackImageUrl,
            {
              kind: 'model_back',
              gender: model.gender,
            },
          ),
        }
      : {}),
    ...(model.foregroundHandMaskUrl !== undefined
      ? {
          foregroundHandMaskUrl: normalizeStorefrontModelStylingAssetUrl(
            model.foregroundHandMaskUrl,
            {
              kind: 'hand_mask',
              gender: model.gender,
            },
          ),
        }
      : {}),
  };
}

function normalizePresetAssets(
  preset: StorefrontLookbookPresetDto,
): StorefrontLookbookPresetDto {
  const gender = preset.modelGender ?? preset.studioModel?.gender ?? null;
  const front =
    normalizeStorefrontModelStylingAssetUrl(
      preset.frontImageUrl ?? preset.heroImageUrl,
      {
        kind: 'preset_front',
        gender,
        presetCode: preset.presetCode ?? preset.code ?? null,
        slug: preset.slug,
        occasion: preset.occasion ?? preset.occasionTag ?? null,
      },
    ) ?? STOREFRONT_STUDIO_LOOK_FALLBACKS.presetDaoPho;
  const back =
    preset.backImageUrl !== undefined
      ? normalizeStorefrontModelStylingAssetUrl(preset.backImageUrl, {
          kind: 'preset_back',
          gender,
          presetCode: preset.presetCode ?? preset.code ?? null,
          slug: preset.slug,
          occasion: preset.occasion ?? preset.occasionTag ?? null,
        })
      : undefined;
  return {
    ...preset,
    heroImageUrl: front,
    frontImageUrl: front,
    thumbnailUrl: toClientThumbUrl(front),
    ...(back !== undefined ? { backImageUrl: back } : {}),
    ...(preset.studioModel
      ? { studioModel: normalizeStudioModelAssets(preset.studioModel) }
      : {}),
    ...(Array.isArray(preset.resolvedProducts)
      ? { resolvedProducts: preset.resolvedProducts.map(normalizeCandidateAssets) }
      : {}),
    ...(preset.accessoryOverlay !== undefined
      ? {
          accessoryOverlay: sanitizeStorefrontAccessoryOverlay(
            preset.accessoryOverlay,
          ),
        }
      : {}),
    ...(Array.isArray(preset.stageOverlays)
      ? { stageOverlays: sanitizeStorefrontStageOverlays(preset.stageOverlays) }
      : {}),
  };
}

function normalizeComboAssets(
  combo: ModelOutfitComboDto | null | undefined,
  gender?: string | null,
): ModelOutfitComboDto | null | undefined {
  if (!combo) return combo;
  return {
    ...combo,
    frontImageUrl:
      normalizeStorefrontModelStylingAssetUrl(combo.frontImageUrl, {
        kind: 'combo_front',
        gender,
      }) ?? STOREFRONT_STUDIO_LOOK_FALLBACKS.presetDaoPho,
    ...(combo.backImageUrl !== undefined
      ? {
          backImageUrl: normalizeStorefrontModelStylingAssetUrl(
            combo.backImageUrl,
            {
              kind: 'combo_back',
              gender,
            },
          ),
        }
      : {}),
  };
}

// ============================================================================
// Public Storefront Model Styling Endpoints (Zero-Trust 90s Discovery — No JWT)
// ============================================================================

export async function fetchModelStylingBootstrap(
  query?: StorefrontBootstrapQuery,
  signal?: AbortSignal,
): Promise<StorefrontModelStylingBootstrapDto> {
  if (signal?.aborted) {
    throw createAbortError();
  }
  const qs = buildQueryString(query as Record<string, unknown> | undefined);
  const res = await apiFetch<StorefrontModelStylingBootstrapDto>(
    `${STOREFRONT_MODEL_STYLING_BASE}/bootstrap${qs}`,
    {
      method: 'GET',
      skipAuthRefresh: true,
      timeoutMs: 8000,
      ...(signal ? { signal } : {}),
    },
  );
  const data = unwrapApiResult(
    res,
    'Không thể tải dữ liệu Phòng Phối Đồ trên Người Mẫu.',
    signal,
    false,
  );
  return {
    studioModels: Array.isArray(data.studioModels)
      ? data.studioModels.map(normalizeStudioModelAssets)
      : [],
    presets: Array.isArray(data.presets)
      ? data.presets.map(normalizePresetAssets)
      : [],
    occasions: Array.isArray(data.occasions) ? data.occasions : [],
    brands: Array.isArray(data.brands) ? data.brands : [],
  };
}

export async function resolveModelStylingSlots(
  payload: ResolveOutfitSlotsRequestDto,
  signal?: AbortSignal,
): Promise<StorefrontResolveOutfitSlotsResponseDto> {
  if (signal?.aborted) {
    throw createAbortError();
  }
  const res = await apiFetch<StorefrontResolveOutfitSlotsResponseDto>(
    `${STOREFRONT_MODEL_STYLING_BASE}/resolve-slots`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
      skipAuthRefresh: true,
      timeoutMs: 8000,
      ...(signal ? { signal } : {}),
    },
  );
  const data = unwrapApiResult(
    res,
    'Không thể đồng bộ tổ hợp trang phục trên người mẫu.',
    signal,
    false,
  );
  return {
    ...data,
    comboRecord:
      normalizeComboAssets(data.comboRecord, data.activeModelGender) ?? null,
    resolvedProducts: Array.isArray(data.resolvedProducts)
      ? data.resolvedProducts.map(normalizeCandidateAssets)
      : [],
    accessoryOverlay: sanitizeStorefrontAccessoryOverlay(data.accessoryOverlay),
    ...(Array.isArray(data.stageOverlays)
      ? { stageOverlays: sanitizeStorefrontStageOverlays(data.stageOverlays) }
      : {}),
  };
}

export async function fetchWardrobeCandidates(
  query?: StorefrontWardrobeCandidatesQuery,
  signal?: AbortSignal,
): Promise<StorefrontWardrobeCandidatesResponseDto> {
  if (signal?.aborted) {
    throw createAbortError();
  }
  const qs = buildQueryString(query as Record<string, unknown> | undefined);
  const res = await apiFetch<StorefrontWardrobeCandidatesResponseDto>(
    `${STOREFRONT_MODEL_STYLING_BASE}/wardrobe-candidates${qs}`,
    {
      method: 'GET',
      skipAuthRefresh: true,
      timeoutMs: 8000,
      ...(signal ? { signal } : {}),
    },
  );
  const data = unwrapApiResult(
    res,
    'Không thể tải danh sách trang phục phối đồ.',
    signal,
    false,
  );
  const items = Array.isArray(data.items)
    ? data.items.map(normalizeCandidateAssets)
    : [];
  const limit = data.limit ?? data.pageSize ?? query?.limit ?? 20;
  const total = typeof data.total === 'number' ? data.total : items.length;
  return {
    items,
    total,
    page: data.page ?? query?.page ?? 1,
    limit,
    pageSize: data.pageSize ?? limit,
    totalPages:
      data.totalPages ?? Math.max(1, Math.ceil(total / Math.max(1, limit))),
    activeStudioModelId: data.activeStudioModelId ?? null,
    activeModelGender: data.activeModelGender ?? null,
  };
}

// ============================================================================
// Customer Authenticated Endpoints (Bearer JWT, structured 401 AUTH_REQUIRED)
// ============================================================================

export async function requestModelComboRender(
  payload: RequestModelComboRenderDto,
  signal?: AbortSignal,
): Promise<StorefrontModelComboRenderResponseDto> {
  if (signal?.aborted) {
    throw createAbortError();
  }
  const res = await apiFetch<StorefrontModelComboRenderResponseDto>(
    `${CUSTOMER_ME_BASE}/model-styling/render-combo`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: 18_000,
      ...(signal ? { signal } : {}),
    },
  );
  const data = unwrapApiResult(
    res,
    'Không thể khởi tạo phiên kết xuất AI trên người mẫu.',
    signal,
    true,
  );
  return {
    ...data,
    resultImageUrl: data.resultImageUrl
      ? normalizeStorefrontModelStylingAssetUrl(data.resultImageUrl, {
          kind: 'combo_front',
        })
      : null,
    comboRecord: normalizeComboAssets(data.comboRecord) ?? null,
    accessoryOverlay: sanitizeStorefrontAccessoryOverlay(data.accessoryOverlay),
    ...(Array.isArray(data.stageOverlays)
      ? { stageOverlays: sanitizeStorefrontStageOverlays(data.stageOverlays) }
      : {}),
    ...(Array.isArray(data.resolvedProducts)
      ? { resolvedProducts: data.resolvedProducts.map(normalizeCandidateAssets) }
      : {}),
  };
}

export async function fetchModelComboRenderJob(
  jobId: string,
  signal?: AbortSignal,
): Promise<StorefrontModelComboRenderResponseDto> {
  if (signal?.aborted) {
    throw createAbortError();
  }
  const trimmed = jobId.trim();
  if (!trimmed) {
    throw new ModelStylingApiError({
      status: 400,
      code: ErrorCode.VALIDATION_ERROR,
      message: 'Thiếu mã phiên kết xuất (jobId).',
    });
  }
  const res = await apiFetch<StorefrontModelComboRenderResponseDto>(
    `${CUSTOMER_ME_BASE}/model-styling/render-jobs/${encodeURIComponent(trimmed)}`,
    {
      method: 'GET',
      timeoutMs: 12_000,
      ...(signal ? { signal } : {}),
    },
  );
  const data = unwrapApiResult(
    res,
    'Không thể kiểm tra tiến độ kết xuất AI.',
    signal,
    true,
  );
  return {
    ...data,
    resultImageUrl: data.resultImageUrl
      ? normalizeStorefrontModelStylingAssetUrl(data.resultImageUrl, {
          kind: 'combo_front',
        })
      : null,
    comboRecord: normalizeComboAssets(data.comboRecord) ?? null,
    accessoryOverlay: sanitizeStorefrontAccessoryOverlay(data.accessoryOverlay),
    ...(Array.isArray(data.stageOverlays)
      ? { stageOverlays: sanitizeStorefrontStageOverlays(data.stageOverlays) }
      : {}),
    ...(Array.isArray(data.resolvedProducts)
      ? { resolvedProducts: data.resolvedProducts.map(normalizeCandidateAssets) }
      : {}),
  };
}

export async function listCustomerSavedOutfits(
  signal?: AbortSignal,
): Promise<CustomerSavedOutfitDto[]> {
  if (signal?.aborted) {
    throw createAbortError();
  }
  const res = await apiFetch<
    CustomerSavedOutfitDto[] | { items?: CustomerSavedOutfitDto[] }
  >(`${CUSTOMER_ME_BASE}/saved-outfits`, {
    method: 'GET',
    timeoutMs: 8000,
    ...(signal ? { signal } : {}),
  });
  const data = unwrapApiResult(
    res,
    'Không thể tải danh sách bộ phối đã lưu của bạn.',
    signal,
    true,
  );
  if (Array.isArray(data)) {
    return data;
  }
  const rec = asRecord(data);
  if (rec && Array.isArray(rec.items)) {
    return rec.items as CustomerSavedOutfitDto[];
  }
  return [];
}

export async function createCustomerSavedOutfit(
  payload: StorefrontCreateSavedOutfitRequestDto,
  signal?: AbortSignal,
): Promise<CustomerSavedOutfitDto> {
  if (signal?.aborted) {
    throw createAbortError();
  }
  const res = await apiFetch<
    CustomerSavedOutfitDto | { outfit?: CustomerSavedOutfitDto }
  >(`${CUSTOMER_ME_BASE}/saved-outfits`, {
    method: 'POST',
    body: JSON.stringify(payload),
    timeoutMs: 8000,
    ...(signal ? { signal } : {}),
  });
  const data = unwrapApiResult(
    res,
    'Không thể lưu bộ phối đồ vào tủ đồ cá nhân.',
    signal,
    true,
  );
  const rec = asRecord(data);
  if (rec && asRecord(rec.outfit)) {
    return rec.outfit as CustomerSavedOutfitDto;
  }
  return data as CustomerSavedOutfitDto;
}

export async function deleteCustomerSavedOutfit(
  id: string,
  signal?: AbortSignal,
): Promise<StorefrontDeleteSavedOutfitResponseDto> {
  if (signal?.aborted) {
    throw createAbortError();
  }
  const trimmed = id.trim();
  if (!trimmed) {
    throw new ModelStylingApiError({
      status: 400,
      code: ErrorCode.VALIDATION_ERROR,
      message: 'Thiếu mã bộ phối đồ cần xóa.',
    });
  }
  const res = await apiFetch<StorefrontDeleteSavedOutfitResponseDto>(
    `${CUSTOMER_ME_BASE}/saved-outfits/${encodeURIComponent(trimmed)}`,
    {
      method: 'DELETE',
      timeoutMs: 8000,
      ...(signal ? { signal } : {}),
    },
  );
  const data = unwrapApiResult(
    res,
    'Không thể xóa bộ phối đồ đã lưu.',
    signal,
    true,
  );
  return {
    deleted: data?.deleted !== false,
    id: data?.id ?? trimmed,
  };
}

export async function addOutfitBundleToCart(
  payload: StorefrontAddOutfitBundleRequestDto,
  signal?: AbortSignal,
): Promise<AddOutfitBundleResponseDto> {
  if (signal?.aborted) {
    throw createAbortError();
  }
  const res = await apiFetch<AddOutfitBundleResponseDto>(
    `${CUSTOMER_ME_BASE}/cart/outfit-bundle`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: 10_000,
      ...(signal ? { signal } : {}),
    },
  );
  return unwrapApiResult(
    res,
    'Không thể thêm bộ phối đồ vào giỏ hàng.',
    signal,
    true,
  );
}

// ============================================================================
// Back-in-Stock Alert & Zero-PII Demand Telemetry Helpers
// ============================================================================

export async function subscribeBackInStock(
  payload: SubscribeBackInStockRequestDto,
  signal?: AbortSignal,
): Promise<SubscribeBackInStockResponseDto> {
  if (signal?.aborted) {
    throw createAbortError();
  }
  const cleanEmail = payload.email?.trim().toLowerCase();
  const cleanPhone = payload.phone?.trim();
  const res = await apiFetch<SubscribeBackInStockResponseDto>(
    '/bff/v1/storefront/alerts/back-in-stock',
    {
      method: 'POST',
      skipAuthRefresh: true,
      timeoutMs: 8000,
      body: JSON.stringify({
        productId: payload.productId,
        skuId: payload.skuId,
        ...(payload.skuCode ? { skuCode: payload.skuCode } : {}),
        ...(payload.sizeCode ? { sizeCode: payload.sizeCode } : {}),
        ...(cleanEmail ? { email: cleanEmail } : {}),
        ...(cleanPhone ? { phone: cleanPhone } : {}),
        sourceChannel: payload.sourceChannel ?? 'MODEL_STYLING',
      }),
      ...(signal ? { signal } : {}),
    },
  );
  const data = unwrapApiResult(
    res,
    'Chưa thể đăng ký nhận thông báo khi hàng về lại.',
    signal,
    false,
  );
  return {
    subscribed: data?.subscribed !== false,
    ...(typeof data?.message === 'string' ? { message: data.message } : {}),
    ...(typeof data?.id === 'string' ? { id: data.id } : {}),
  };
}

/**
 * Best-effort Zero-PII demand signal telemetry for Model Styling -> ai-tryon:4009.
 * Strictly NEVER transmits personal photos or PII; fail-soft so UI is never blocked.
 */
export async function recordModelStylingTelemetry(
  payload: RecordModelStylingTelemetryRequestDto,
  signal?: AbortSignal,
): Promise<RecordModelStylingTelemetryResponseDto> {
  if (signal?.aborted) {
    return { recorded: false };
  }
  const productIds = Array.from(
    new Set(
      (payload.productIds ?? [])
        .map((id) => id.trim())
        .filter((id) => id.length > 0),
    ),
  );
  if (productIds.length === 0) {
    return { recorded: false };
  }
  const skuIds = Array.from(
    new Set(
      (payload.skuIds ?? [])
        .map((id) => id.trim())
        .filter((id) => id.length > 0),
    ),
  );

  try {
    const res = await apiFetch<RecordModelStylingTelemetryResponseDto>(
      `${CUSTOMER_ME_BASE}/model-styling/telemetry`,
      {
        method: 'POST',
        timeoutMs: 3000,
        body: JSON.stringify({
          eventType: payload.eventType,
          productIds,
          ...(skuIds.length > 0 ? { skuIds } : {}),
          ...(payload.studioModelId
            ? { studioModelId: payload.studioModelId }
            : {}),
          ...(payload.comboHash ? { comboHash: payload.comboHash } : {}),
        }),
        ...(signal ? { signal } : {}),
      },
    );
    if (res.ok && res.data) {
      return { recorded: Boolean(res.data.recorded ?? true) };
    }
    return { recorded: false };
  } catch {
    return { recorded: false };
  }
}
