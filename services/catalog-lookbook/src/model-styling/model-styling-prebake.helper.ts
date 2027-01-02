import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  AccessoryAnchorZone,
  ALL_OUTFIT_SLOTS,
  buildAccessoryOverlayLayer,
  computeModelComboHash,
  deriveDefaultOutfitHotspots,
  ErrorCode,
  expandYaMeLineSlugAliases,
  foldVietnamese,
  GenderAffinity,
  GenderSwitchMode,
  GpuRenderValidationErrorCode,
  inferAccessoryAnchorZone,
  inferDefaultGenderAffinity,
  isPrivateOrReservedIpAddress,
  isShortBottomGarment,
  isValidUuid,
  LookbookPresetStatus,
  mapGarmentToOutfitSlot,
  ModelComboRenderSource,
  ModelGender,
  NON_GPU_OVERLAY_OR_COMPANION_SLOTS,
  normalizeColorFamily,
  normalizeIpAddress,
  OUTFIT_OCCASION_LABELS_VI,
  OutfitOccasion,
  OutfitSlot,
  resolveOutfitSlotAndGenderSwitch,
  slugifyVi,
  STAGE_OVERLAY_Z_INDEX,
  toIso,
  validateModelComboForGpuRender,
  WardrobeSubCategory,
  type AccessoryAnchorsDto,
  type AccessoryOverlayLayerDto,
  type GpuRenderSlotWithMeta,
  type LookbookPresetDto,
  type LookbookSuggestedSwapDto,
  type ModelOutfitComboDto,
  type ModelStylingBrandOptionDto,
  type OutfitHotspotPinDto,
  type OutfitSlotAssignmentDto,
  type OutfitSlotItemRef,
  type OutfitSlotsStateMap,
  type ResolveOutfitSlotsResponseDto,
  type StudioModelDto,
  type StudioModelPoseKeypoints,
  type StudioModelRuntimeRef,
  type UpsertModelOutfitComboRequestDto,
  type WardrobeCandidateDto,
  type WardrobeCandidateSkuDto,
} from '@atelier/contracts';
import type { AtelierDbClient } from '@atelier/db-client';
import { isProductionRuntime } from '@atelier/observability';
import {
  DEFAULT_STUDIO_LOOK_ASSETS,
  normalizeModelStylingAssetUrl,
  resolvePresetThumbnailUrl,
} from './model-styling-seed';

export const STOREFRONT_COPYRIGHT_VALID_SQL = `NOT (
  cp.id IS NOT NULL
  AND (
    cp.ngay_het_han < NOW()
    OR cp.status IN ('EXPIRED', 'REVOKED')
  )
)`;

export interface HydratedWardrobeCandidateSkuDto extends WardrobeCandidateSkuDto {
  priceVnd: number;
}

export interface HydratedWardrobeCandidateDto
  extends Omit<WardrobeCandidateDto, 'skus'> {
  brandId: string | null;
  brandSlug: string | null;
  brandName: string | null;
  colorFamily: string | null;
  productLineId: string | null;
  fabricCloseupUrl: string | null;
  fabricCompositionVi: string | null;
  accessoryCutoutUrl: string | null;
  model3dUrl: string | null;
  physicalWidthCm: number | null;
  isInstantPrebaked: boolean;
  isCompanionOnly: boolean;
  triggersGenderSwitchTo: ModelGender | null;
  skus: HydratedWardrobeCandidateSkuDto[];
}

export interface HydratedLookbookPresetDto
  extends Omit<LookbookPresetDto, 'resolvedProducts'> {
  presetCode: string;
  occasionTag: OutfitOccasion;
  outfitGroupId: string | null;
  frontImageUrl: string;
  resolvedProducts: HydratedWardrobeCandidateDto[];
  accessoryOverlay: AccessoryOverlayLayerDto | null;
  stageOverlays: AccessoryOverlayLayerDto[];
}

export interface HydratedResolveOutfitSlotsResponseDto
  extends Omit<ResolveOutfitSlotsResponseDto, 'resolvedProducts'> {
  resolvedProducts: HydratedWardrobeCandidateDto[];
  renderTier: import('@atelier/contracts').ModelRenderTier;
  requiresOnDemandRender: boolean;
  targetStudioModelId: string;
  accessoryOverlay: AccessoryOverlayLayerDto | null;
  stageOverlays: AccessoryOverlayLayerDto[];
}

export interface ModelStylingRenderContextStudioModelDto {
  id: string;
  code: string;
  gender: ModelGender;
  displayNameVi: string;
  statsLabelVi: string;
  baseFrontImageUrl: string;
  baseBackImageUrl: string | null;
  segformerMaskUrl: string | null;
  poseKeypoints: StudioModelPoseKeypoints | null;
  foregroundHandMaskUrl: string | null;
  accessoryAnchors: AccessoryAnchorsDto | null;
}

export interface ModelStylingRenderContextGarmentDto {
  slot: OutfitSlot;
  productId: string;
  title: string;
  garmentCategory: string;
  genderAffinity: GenderAffinity;
  flatLayImageUrl: string | null;
  imageUrl: string | null;
  accessoryCutoutUrl: string | null;
  model3dUrl?: string | null;
  physicalWidthCm: number | null;
}

export interface ModelStylingRenderContextQueryInput {
  studioModelId: string;
  topProductId?: string | null;
  bottomProductId?: string | null;
  onePieceProductId?: string | null;
  outerwearProductId?: string | null;
  accessoryProductId?: string | null;
}

export interface ModelStylingRenderContextResponseDto {
  studioModel: ModelStylingRenderContextStudioModelDto;
  comboHash: string;
  existingCombo: ModelOutfitComboDto | null;
  garments: ModelStylingRenderContextGarmentDto[];
  accessoryOverlay: AccessoryOverlayLayerDto | null;
}

export interface ModelStylingOccasionSummaryDto {
  code: OutfitOccasion;
  labelVi: string;
  count: number;
}

export interface ModelStylingBootstrapResponseDto {
  studioModels: StudioModelDto[];
  presets: HydratedLookbookPresetDto[];
  occasions: ModelStylingOccasionSummaryDto[];
  brands?: ModelStylingBrandOptionDto[];
}

export interface WardrobeCandidatesFilterInput {
  slot?: OutfitSlot;
  subCategory?: WardrobeSubCategory;
  brandId?: string;
  brandSlug?: string;
  genderAffinity?: 'ALL' | GenderAffinity;
  productLineId?: string;
  colorFamily?: string;
  q?: string;
  occasion?: OutfitOccasion;
  inStockOnly?: boolean;
  minPriceVnd?: number;
  maxPriceVnd?: number;
  page?: number;
  limit?: number;
  activeStudioModelId?: string;
  activeModelGender?: ModelGender;
  genderSwitchMode?: GenderSwitchMode;
  headwearProductId?: string;
  topProductId?: string;
  bottomProductId?: string;
  onePieceProductId?: string;
  outerwearProductId?: string;
  socksProductId?: string;
  footwearProductId?: string;
  accessoryProductId?: string;
  companionProductId?: string;
}

export interface WardrobeCandidatesResponseDto {
  items: HydratedWardrobeCandidateDto[];
  total: number;
  page: number;
  limit: number;
  pageSize: number;
  totalPages: number;
  activeStudioModelId: string | null;
  activeModelGender: ModelGender | null;
}

export interface AdminComboProductSummaryDto {
  slot: OutfitSlot;
  productId: string;
  title: string;
  slug: string;
  imageUrl: string | null;
}

export interface AdminHydratedModelOutfitComboDto extends ModelOutfitComboDto {
  studioModel: {
    id: string;
    code: string;
    displayNameVi: string;
    gender: ModelGender;
    statsLabelVi: string;
  } | null;
  productsSummary: AdminComboProductSummaryDto[];
  slotProductTitles: Partial<Record<OutfitSlot, string>>;
}

export interface StudioModelRow {
  id: string;
  code: string;
  display_name_vi: string;
  gender: string;
  height_cm: number | string;
  weight_kg: number | string;
  stats_label_vi: string;
  base_front_image_url: string;
  base_back_image_url: string | null;
  segformer_mask_url: string | null;
  pose_keypoints_jsonb: StudioModelPoseKeypoints | string | null;
  foreground_hand_mask_url: string | null;
  accessory_anchors_jsonb: AccessoryAnchorsDto | string | null;
  default_companion_top_id: string | null;
  default_companion_bottom_id: string | null;
  is_default: boolean;
  is_active: boolean;
  sort_order: number | string;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface LookbookPresetRow {
  id: string;
  slug: string;
  preset_code: string;
  title_vi: string;
  description_vi: string | null;
  occasion_tag: string;
  outfit_group_id: string | null;
  studio_model_id: string;
  model_gender: string;
  front_image_url: string;
  back_image_url: string | null;
  slots_jsonb: OutfitSlotAssignmentDto | string | null;
  hotspots_jsonb: OutfitHotspotPinDto[] | string | null;
  suggested_swaps_jsonb: LookbookSuggestedSwapDto[] | string | null;
  combo_hash: string;
  status: string;
  sort_order: number | string;
  created_by: string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface ModelOutfitComboRow {
  id: string;
  combo_hash: string;
  studio_model_id: string;
  top_product_id: string | null;
  bottom_product_id: string | null;
  one_piece_product_id: string | null;
  outerwear_product_id: string | null;
  front_image_url: string;
  back_image_url: string | null;
  hotspots_jsonb: OutfitHotspotPinDto[] | string | null;
  render_source: string;
  hit_count: number | string;
  is_verified: boolean;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface ProductHydrationRow {
  id: string;
  slug: string;
  name: string;
  subtitle: string | null;
  category_slug: string;
  category_name: string;
  brand_id: string | null;
  brand_slug: string | null;
  brand_name: string | null;
  outfit_slot: string | null;
  gender_affinity: string | null;
  gender: string | null;
  tryon_garment_category: string | null;
  min_price_vnd: number | string;
  stock_status_summary: string;
  fabric_composition: string | null;
  fabric_composition_vi: string | null;
  fabric_closeup_url: string | null;
  accessory_cutout_url: string | null;
  physical_width_cm: number | string | null;
  tryon_flat_asset_url: string | null;
  model_3d_url: string | null;
  product_line_id: string | null;
  occasion_slugs: string[] | string | null;
  season_slugs: string[] | string | null;
  status: string;
}

export interface VariantSkuPublicRow {
  product_id: string;
  variant_id: string;
  color_name: string;
  color_family: string | null;
  color_hex: string;
  lookbook_main_url: string | null;
  tryon_flat_preview_url: string | null;
  sku_id: string | null;
  sku_code: string | null;
  size_code: string | null;
  base_price_vnd: number | string | null;
  sale_price_vnd: number | string | null;
  in_stock: boolean | null;
}

export function parseJsonField<T>(raw: T | string | null | undefined, fallback: T): T {
  if (raw === null || raw === undefined) {
    return fallback;
  }
  if (typeof raw === 'string') {
    try {
      return JSON.parse(raw) as T;
    } catch {
      return fallback;
    }
  }
  return raw;
}

export function slugifyVietnamese(raw: string): string {
  return slugifyVi(raw).slice(0, 80);
}

const FEMININE_ONLY_SEMANTIC_REGEX =
  /(?:^|[^a-z0-9])(dam|chan vay|vay lien|vay dam|vay|ao hai day|ao 2 day|camisole|dress|gown|skirt|miniskirt|midi skirt|maxi skirt|skort)(?:[^a-z0-9]|$)/i;

const MALE_ALLOWED_ONE_PIECE_REGEX = /(?:^|[^a-z0-9])ao dai nam(?:[^a-z0-9]|$)/i;

const FOOTWEAR_SUBCATEGORY_REGEX =
  /(?:^|[^a-z0-9])(giay|guoc|sandal|sandals|boot|boots|loafer|loafers|heel|heels|pump|pumps|sneaker|sneakers|mule|mules|dep|oxford|derby|stiletto|footwear)(?:[^a-z0-9]|$)/i;

const PERFUME_HINT_REGEX =
  /(?:^|[^a-z0-9])(nuoc hoa|dau thom|edp|eau de parfum|perfume|fragrance)(?:[^a-z0-9]|$)/i;
const BACKPACKS_BAGS_HINT_REGEX =
  /(?:^|[^a-z0-9])(balo|tui|crossbody|messenger|sling|backpack|bag|bags)(?:[^a-z0-9]|$)/i;
const WALLETS_BELTS_HINT_REGEX =
  /(?:^|[^a-z0-9])(vi|bop|rfid|that lung|day nit|wallet|belt)(?:[^a-z0-9]|$)/i;
const CAPS_SOCKS_BOXERS_HINT_REGEX =
  /(?:^|[^a-z0-9])(non|mu|tat|vo|boxer|quan lot|quan sip|cap|hat|sock|socks)(?:[^a-z0-9]|$)/i;
const BAGS_ACCESSORIES_HINT_REGEX =
  /(?:^|[^a-z0-9])(balo|tui|vi|bop|that lung|non|mu|tat|vo|boxer|quan lot|nuoc hoa|edp|phu kien|bag|bags|belt|wallet|accessor|cap|sock)(?:[^a-z0-9]|$)/i;

export function isFeminineGarmentSemanticConflictWithMale(params: {
  outfitSlot: OutfitSlot;
  categoryName?: string | null;
  categorySlug?: string | null;
  name?: string | null;
  slug?: string | null;
}): boolean {
  const foldedText = foldVietnamese(
    [
      params.categoryName ?? '',
      params.categorySlug ?? '',
      params.name ?? '',
      params.slug ?? '',
    ]
      .filter(Boolean)
      .join(' '),
  ).replace(/[-_]+/g, ' ');

  if (MALE_ALLOWED_ONE_PIECE_REGEX.test(foldedText)) {
    return false;
  }

  if (params.outfitSlot === OutfitSlot.ONE_PIECE) {
    return true;
  }

  const sanitized = foldedText
    .replace(/(?:^|\s)dress (?:shirts?|pants?|trousers?|shoes?)(?:\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  return FEMININE_ONLY_SEMANTIC_REGEX.test(sanitized);
}

const ALLOWED_MINIO_STUDIO_BUCKETS: ReadonlySet<string> = new Set([
  'atelier-public',
  'atelier-assets',
  'atelier-garments',
]);

const DEFAULT_PUBLIC_STUDIO_ORIGINS: ReadonlySet<string> = new Set([
  'https://tryvibe.vn',
  'https://www.tryvibe.vn',
  'https://cdn.tryvibe.vn',
  'https://assets.tryvibe.vn',
]);

function isBlockedPrivateOrMetadataHost(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal' ||
    host === 'metadata.goog'
  ) {
    return true;
  }
  if (normalizeIpAddress(host) !== null || host.startsWith('::ffff:')) {
    return isPrivateOrReservedIpAddress(host);
  }
  return false;
}

export interface ValidateStudioAssetUrlOptions {
  nodeEnv?: string;
  minioPublicBaseUrl?: string;
  mediaServiceUrl?: string;
  storefrontUrl?: string;
  extraAllowedOrigins?: string[];
}

function tryParseOrigin(raw: string | undefined): string | null {
  if (!raw?.trim()) return null;
  try {
    const u = new URL(raw.trim());
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.origin : null;
  } catch {
    return null;
  }
}

const LOCAL_IPV4_LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
  'localhost',
  '127.0.0.1',
]);

function effectiveUrlPort(u: URL): string {
  if (u.port) return u.port;
  return u.protocol === 'https:' ? '443' : '80';
}

function isSameLocalServiceOrigin(
  parsedUrl: URL,
  configuredOrigin: string | null,
): boolean {
  if (!configuredOrigin) return false;
  if (parsedUrl.origin === configuredOrigin) return true;
  try {
    const cfg = new URL(configuredOrigin);
    return (
      parsedUrl.protocol === cfg.protocol &&
      effectiveUrlPort(parsedUrl) === effectiveUrlPort(cfg) &&
      LOCAL_IPV4_LOOPBACK_HOSTS.has(parsedUrl.hostname.toLowerCase()) &&
      LOCAL_IPV4_LOOPBACK_HOSTS.has(cfg.hostname.toLowerCase())
    );
  } catch {
    return false;
  }
}

export function validatePublicStudioAssetUrl(
  rawUrl: string,
  fieldLabel: string,
  errorCode = 'INVALID_ASSET_URL',
  opts: ValidateStudioAssetUrlOptions = {},
): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new UnprocessableEntityException({
      code: errorCode,
      message: `${fieldLabel} không được để trống.`,
    });
  }
  const lower = trimmed.toLowerCase();
  if (
    trimmed.includes('\0') ||
    trimmed.includes('..') ||
    trimmed.includes('\\') ||
    lower.includes('atelier-private-tryon') ||
    lower.includes('atelier-documents')
  ) {
    throw new UnprocessableEntityException({
      code: errorCode,
      message: `${fieldLabel} không được trỏ vào bucket riêng tư (atelier-private-tryon / atelier-documents) hoặc chứa ký tự path traversal.`,
    });
  }

  if (lower.startsWith('file:') || lower.startsWith('javascript:') || lower.startsWith('data:')) {
    throw new UnprocessableEntityException({
      code: errorCode,
      message: `${fieldLabel} sử dụng giao thức không an toàn bị cấm.`,
    });
  }

  if (lower.startsWith('minio://')) {
    const rest = trimmed.slice('minio://'.length);
    const slashIdx = rest.indexOf('/');
    const bucket = slashIdx > 0 ? rest.slice(0, slashIdx).trim().toLowerCase() : '';
    const objectKey = slashIdx > 0 ? rest.slice(slashIdx + 1).trim() : '';
    if (
      ALLOWED_MINIO_STUDIO_BUCKETS.has(bucket) &&
      objectKey.length > 0 &&
      !objectKey.toLowerCase().startsWith('raw/')
    ) {
      return trimmed;
    }
    throw new UnprocessableEntityException({
      code: errorCode,
      message: `${fieldLabel} chỉ được dùng minio://atelier-public/..., minio://atelier-assets/... hoặc minio://atelier-garments/...`,
    });
  }

  if (
    trimmed.startsWith('/studio-looks/') ||
    trimmed.startsWith('/images/') ||
    trimmed.startsWith('/atelier-assets/') ||
    trimmed.startsWith('/atelier-public/') ||
    trimmed.startsWith('/bff/v1/media/') ||
    trimmed.startsWith('/v1/media/public/atelier-public/') ||
    trimmed.startsWith('/v1/media/public/atelier-assets/') ||
    trimmed.startsWith('/studio-alpha/') ||
    trimmed.startsWith('/storage/atelier-public/') ||
    trimmed.startsWith('/storage/atelier-assets/')
  ) {
    return trimmed;
  }

  if (lower.startsWith('http://') || lower.startsWith('https://')) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new UnprocessableEntityException({
        code: errorCode,
        message: `${fieldLabel} không phải URL hợp lệ.`,
      });
    }

    if (
      (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') ||
      parsed.username ||
      parsed.password
    ) {
      throw new UnprocessableEntityException({
        code: errorCode,
        message: `${fieldLabel} không được chứa thông tin xác thực hoặc giao thức không hợp lệ.`,
      });
    }

    const pathnameLower = parsed.pathname.toLowerCase();
    if (
      pathnameLower.includes('..') ||
      pathnameLower.includes('/minio/') ||
      pathnameLower.includes('atelier-private-tryon') ||
      pathnameLower.includes('atelier-documents')
    ) {
      throw new UnprocessableEntityException({
        code: errorCode,
        message: `${fieldLabel} trỏ tới đường dẫn lưu trữ bị cấm.`,
      });
    }

    const isProduction = isProductionRuntime(opts.nodeEnv ?? process.env.NODE_ENV);

    const minioOrigin = tryParseOrigin(
      opts.minioPublicBaseUrl ?? process.env.MINIO_PUBLIC_URL ?? 'http://127.0.0.1:9000',
    );
    const mediaOrigin = tryParseOrigin(
      opts.mediaServiceUrl ?? process.env.MEDIA_SERVICE_URL ?? 'http://127.0.0.1:4003',
    );
    const storefrontOrigin = tryParseOrigin(
      opts.storefrontUrl ?? process.env.STOREFRONT_URL ?? 'http://127.0.0.1:3000',
    );

    const isPrivateHost = isBlockedPrivateOrMetadataHost(parsed.hostname);

    if (isPrivateHost) {
      if (!isProduction) {
        const isSafeLocalMinioPath =
          isSameLocalServiceOrigin(parsed, minioOrigin) &&
          (pathnameLower.startsWith('/atelier-public/') ||
            pathnameLower.startsWith('/atelier-assets/') ||
            pathnameLower.startsWith('/atelier-garments/previews/') ||
            pathnameLower.startsWith('/atelier-garments/models3d/')) &&
          !pathnameLower.includes('/raw/');
        const isSafeLocalMediaPath =
          isSameLocalServiceOrigin(parsed, mediaOrigin) &&
          (pathnameLower.startsWith('/v1/media/public/atelier-public/') ||
            pathnameLower.startsWith('/v1/media/public/atelier-assets/') ||
            pathnameLower.startsWith('/v1/media/public/atelier-garments/previews/') ||
            pathnameLower.startsWith('/v1/media/public/atelier-garments/models3d/')) &&
          !pathnameLower.includes('/raw/');
        const isSafeLocalStorefrontPath =
          isSameLocalServiceOrigin(parsed, storefrontOrigin) &&
          (pathnameLower.startsWith('/storage/atelier-public/') ||
            pathnameLower.startsWith('/storage/atelier-assets/')) &&
          !pathnameLower.includes('/raw/');

        if (
          isSafeLocalMinioPath ||
          isSafeLocalMediaPath ||
          isSafeLocalStorefrontPath
        ) {
          return trimmed;
        }
      }

      throw new UnprocessableEntityException({
        code: errorCode,
        message: `${fieldLabel} bị chặn bởi cơ chế chống SSRF (không chấp nhận địa chỉ loopback, RFC1918 hoặc metadata).`,
      });
    }

    const allowedPublicOrigins = new Set<string>(DEFAULT_PUBLIC_STUDIO_ORIGINS);
    for (const candidate of [
      minioOrigin,
      mediaOrigin,
      storefrontOrigin,
      ...(opts.extraAllowedOrigins ?? []),
      ...(process.env.STUDIO_PUBLIC_ASSET_ORIGINS ?? '')
        .split(',')
        .map((s) => tryParseOrigin(s))
        .filter((s): s is string => Boolean(s)),
    ]) {
      if (candidate) {
        try {
          const u = new URL(candidate);
          if (!isBlockedPrivateOrMetadataHost(u.hostname)) {
            allowedPublicOrigins.add(u.origin);
          }
        } catch {
          // ignore malformed origin
        }
      }
    }

    if (allowedPublicOrigins.has(parsed.origin)) {
      return trimmed;
    }

    throw new UnprocessableEntityException({
      code: errorCode,
      message: `${fieldLabel} không nằm trong danh sách tên miền public studio được phép.`,
    });
  }

  throw new UnprocessableEntityException({
    code: errorCode,
    message: `${fieldLabel} phải là URL công khai hợp lệ thuộc danh sách cho phép (public studio origin, minio://atelier-public/..., minio://atelier-garments/..., /studio-looks/ hoặc /images/).`,
  });
}

export function extractUrlPathnameSafe(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('/')) {
    return trimmed.split(/[?#]/)[0] ?? null;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      return new URL(trimmed).pathname;
    } catch {
      return null;
    }
  }
  return null;
}

const LOCAL_MINIO_GLB_RE =
  /^https?:\/\/(?:(?:127\.0\.0\.1|localhost):9000|(?:atelier-minio|atelier_minio|tryvibe-minio|minio)(?::\d+)?)\/((?:atelier-public|atelier-assets|atelier-garments)\/.+)$/i;
const LOCAL_MEDIA_SVC_GLB_RE =
  /^https?:\/\/(?:(?:127\.0\.0\.1|localhost)(?::4003)?|(?:media-service|atelier-media)(?::\d+)?)\/v1\/media\/public\/((?:atelier-public|atelier-assets|atelier-garments)\/.+)$/i;
const MINIO_SCHEME_GLB_RE =
  /^minio:\/\/((?:atelier-public|atelier-assets|atelier-garments)\/.+)$/i;
const BARE_BUCKET_GLB_RE =
  /^\/((?:atelier-public|atelier-assets|atelier-garments)\/.+)$/i;

/**
 * Normalizes a product's `model_3d_url` into a browser- & HTTPS-tunnel-safe
 * `/storage/<bucket>/<key>.glb` (or verified public `.glb`) URL while rejecting
 * private buckets, traversal segments, and non-`.glb` paths.
 */
export function normalizePublicGlbStorageUrl(
  rawUrl: string | null | undefined,
): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  let decoded = trimmed;
  try {
    decoded = decodeURIComponent(trimmed);
  } catch {
    return null;
  }
  const decodedLower = decoded.toLowerCase();
  if (
    trimmed.includes('\0') ||
    decoded.includes('\0') ||
    trimmed.includes('..') ||
    decoded.includes('..') ||
    trimmed.includes('\\') ||
    decoded.includes('\\') ||
    trimmed.startsWith('//') ||
    decodedLower.includes('/raw/') ||
    decodedLower.includes('atelier-private-tryon') ||
    decodedLower.includes('atelier-documents')
  ) {
    return null;
  }

  let rewritten = trimmed;
  const minioSchemeMatch = MINIO_SCHEME_GLB_RE.exec(trimmed);
  if (minioSchemeMatch?.[1]) {
    rewritten = `/storage/${minioSchemeMatch[1]}`;
  } else {
    const localMinioMatch = LOCAL_MINIO_GLB_RE.exec(trimmed);
    if (localMinioMatch?.[1]) {
      rewritten = `/storage/${localMinioMatch[1]}`;
    } else {
      const mediaSvcMatch = LOCAL_MEDIA_SVC_GLB_RE.exec(trimmed);
      if (mediaSvcMatch?.[1]) {
        rewritten = `/storage/${mediaSvcMatch[1]}`;
      } else {
        const bareBucketMatch = BARE_BUCKET_GLB_RE.exec(trimmed);
        if (bareBucketMatch?.[1]) {
          rewritten = `/storage/${bareBucketMatch[1]}`;
        }
      }
    }
  }

  const pathname = (
    extractUrlPathnameSafe(rewritten) ??
    rewritten.split(/[?#]/)[0] ??
    ''
  ).toLowerCase();
  if (!pathname.endsWith('.glb')) {
    return null;
  }
  if (
    rewritten.startsWith('/storage/') ||
    rewritten.startsWith('/models/') ||
    rewritten.startsWith('/models3d/') ||
    /^https?:\/\//i.test(rewritten)
  ) {
    return rewritten;
  }
  return null;
}

export function validateSafeModel3dGlbUrl(
  rawUrl: string | null | undefined,
  opts: ValidateStudioAssetUrlOptions = {},
): string | null {
  if (rawUrl === null || rawUrl === undefined) return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  let decoded = trimmed;
  try {
    decoded = decodeURIComponent(trimmed);
  } catch {
    throw new BadRequestException({
      code: ErrorCode.VALIDATION_ERROR,
      message: 'model3dUrl chứa chuỗi mã hóa URL không hợp lệ.',
    });
  }
  const cleanPath = (
    extractUrlPathnameSafe(trimmed) ??
    trimmed.split(/[?#]/)[0] ??
    ''
  ).toLowerCase();
  const decodedLower = decoded.toLowerCase();
  if (
    trimmed.includes('\0') ||
    decoded.includes('\0') ||
    trimmed.includes('..') ||
    decoded.includes('..') ||
    trimmed.includes('\\') ||
    decoded.includes('\\') ||
    trimmed.startsWith('//') ||
    decodedLower.includes('/raw/') ||
    decodedLower.includes('atelier-private-tryon') ||
    decodedLower.includes('atelier-documents') ||
    !cleanPath.endsWith('.glb')
  ) {
    throw new BadRequestException({
      code: ErrorCode.VALIDATION_ERROR,
      message: 'model3dUrl phải kết thúc bằng .glb và không chứa path traversal hoặc bucket riêng tư.',
    });
  }
  if (
    trimmed.startsWith('/') &&
    (cleanPath.startsWith('/storage/atelier-garments/') ||
      cleanPath.startsWith('/models/') ||
      cleanPath.startsWith('/models3d/'))
  ) {
    return trimmed;
  }
  try {
    return validatePublicStudioAssetUrl(
      trimmed,
      'model3dUrl',
      ErrorCode.VALIDATION_ERROR,
      opts,
    );
  } catch {
    throw new BadRequestException({
      code: ErrorCode.VALIDATION_ERROR,
      message: 'model3dUrl phải là đường dẫn /storage/... hoặc URL MinIO/CDN dự án hợp lệ kết thúc bằng .glb.',
    });
  }
}

export function mediaUrlMatchesLockQuery(
  candidateUrl: string | null | undefined,
  query: { publicUrl: string | null; objectKey: string | null; assetId: string | null },
): boolean {
  if (!candidateUrl?.trim()) return false;
  const trimmed = candidateUrl.trim();
  const cleanCandidate = (trimmed.split(/[?#]/)[0] ?? trimmed).trim();
  const candidatePath = extractUrlPathnameSafe(cleanCandidate);

  if (query.publicUrl) {
    const cleanPublic = (query.publicUrl.split(/[?#]/)[0] ?? query.publicUrl).trim();
    if (trimmed === query.publicUrl || cleanCandidate === cleanPublic) {
      return true;
    }
    const targetPath = extractUrlPathnameSafe(cleanPublic);
    if (
      targetPath &&
      candidatePath &&
      targetPath.length >= 4 &&
      candidatePath === targetPath
    ) {
      return true;
    }
  }

  if (query.objectKey) {
    const cleanKey = query.objectKey.replace(/^\/+/, '');
    if (
      cleanKey.length > 0 &&
      (cleanCandidate === cleanKey ||
        cleanCandidate.endsWith(`/${cleanKey}`) ||
        (candidatePath !== null &&
          (candidatePath === `/${cleanKey}` ||
            candidatePath.endsWith(`/${cleanKey}`))))
    ) {
      return true;
    }
  }

  if (!query.publicUrl && !query.objectKey && query.assetId && query.assetId.length >= 8) {
    return cleanCandidate.includes(query.assetId);
  }

  return false;
}

export function isPgUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  if (code === '23505') return true;
  const msg = (error as { message?: unknown }).message;
  return typeof msg === 'string' && /duplicate key|unique constraint/i.test(msg);
}

export function resolveProductSlot(row: {
  outfit_slot: string | null;
  category_name?: string | null;
  category_slug?: string | null;
  name?: string | null;
  slug?: string | null;
  tryon_garment_category?: string | null;
}): OutfitSlot {
  const raw = row.outfit_slot?.trim().toUpperCase();
  if (raw && (ALL_OUTFIT_SLOTS as readonly string[]).includes(raw)) {
    return raw as OutfitSlot;
  }
  const combined = [
    row.category_name ?? '',
    row.category_slug ?? '',
    row.name ?? '',
    row.slug ?? '',
    row.tryon_garment_category === 'OVERALL'
      ? 'one piece'
      : row.tryon_garment_category === 'LOWER'
        ? 'bottom'
        : '',
  ]
    .filter(Boolean)
    .join(' ');
  return mapGarmentToOutfitSlot(combined);
}

export function resolveProductGenderAffinity(row: {
  gender_affinity: string | null;
  gender?: string | null;
  category_name?: string | null;
  category_slug?: string | null;
  name?: string | null;
  slug?: string | null;
}): GenderAffinity {
  const raw = row.gender_affinity?.trim().toUpperCase();
  if (
    raw === GenderAffinity.FEMALE ||
    raw === GenderAffinity.MALE ||
    raw === GenderAffinity.UNISEX
  ) {
    return raw;
  }
  return inferDefaultGenderAffinity({
    loaiTrangPhuc: row.category_name ?? row.category_slug ?? undefined,
    title: `${row.name ?? ''} ${row.slug ?? ''}`.trim(),
    existingGender: row.gender,
  });
}

export function collectSlotProductIds(slots: OutfitSlotAssignmentDto): string[] {
  const ids = new Set<string>();
  const directIds = [
    slots.headwearProductId,
    slots.topProductId,
    slots.bottomProductId,
    slots.onePieceProductId,
    slots.outerwearProductId,
    slots.socksProductId,
    slots.footwearProductId,
    slots.accessoryProductId,
    slots.companionProductId,
  ];
  for (const id of directIds) {
    if (id && isValidUuid(id.trim())) {
      ids.add(id.trim());
    }
  }
  if (Array.isArray(slots.items)) {
    for (const item of slots.items) {
      if (item.productId && isValidUuid(item.productId.trim())) {
        ids.add(item.productId.trim());
      }
    }
  }
  return Array.from(ids);
}

export function nonEmptyUrl(val: string | null | undefined): string | null {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function hasMainGarmentInSlots(slots: {
  topProductId?: string | null;
  bottomProductId?: string | null;
  onePieceProductId?: string | null;
  outerwearProductId?: string | null;
}): boolean {
  return Boolean(
    slots.topProductId?.trim() ||
      slots.bottomProductId?.trim() ||
      slots.onePieceProductId?.trim() ||
      slots.outerwearProductId?.trim(),
  );
}

export function resolveRenderGarmentCategory(
  tryonGarmentCategory: string | null | undefined,
  slot: OutfitSlot,
): string {
  const normalized = tryonGarmentCategory?.trim().toUpperCase();
  if (
    normalized === 'UPPER' ||
    normalized === 'LOWER' ||
    normalized === 'OVERALL'
  ) {
    return normalized;
  }
  switch (slot) {
    case OutfitSlot.ONE_PIECE:
      return 'OVERALL';
    case OutfitSlot.BOTTOM:
      return 'LOWER';
    case OutfitSlot.HEADWEAR:
    case OutfitSlot.SOCKS:
    case OutfitSlot.FOOTWEAR:
    case OutfitSlot.ACCESSORY:
    case OutfitSlot.COMPANION:
      return 'NONE';
    case OutfitSlot.TOP:
    case OutfitSlot.OUTERWEAR:
    default:
      return 'UPPER';
  }
}

export function normalizeSlotsAssignment(
  raw: OutfitSlotAssignmentDto | null | undefined,
): OutfitSlotAssignmentDto {
  const base: OutfitSlotAssignmentDto = {
    headwearProductId: raw?.headwearProductId ?? null,
    topProductId: raw?.topProductId ?? null,
    bottomProductId: raw?.bottomProductId ?? null,
    onePieceProductId: raw?.onePieceProductId ?? null,
    outerwearProductId: raw?.outerwearProductId ?? null,
    socksProductId: raw?.socksProductId ?? null,
    footwearProductId: raw?.footwearProductId ?? null,
    accessoryProductId: raw?.accessoryProductId ?? null,
    companionProductId: raw?.companionProductId ?? null,
    ...(raw?.defaultSkuIds ? { defaultSkuIds: raw.defaultSkuIds } : {}),
    ...(raw?.items ? { items: raw.items } : {}),
  };

  if (Array.isArray(raw?.items)) {
    for (const item of raw.items) {
      if (!item?.productId) continue;
      if (item.slot === OutfitSlot.HEADWEAR && !base.headwearProductId) {
        base.headwearProductId = item.productId;
      } else if (item.slot === OutfitSlot.TOP && !base.topProductId) {
        base.topProductId = item.productId;
      } else if (item.slot === OutfitSlot.BOTTOM && !base.bottomProductId) {
        base.bottomProductId = item.productId;
      } else if (item.slot === OutfitSlot.ONE_PIECE && !base.onePieceProductId) {
        base.onePieceProductId = item.productId;
      } else if (item.slot === OutfitSlot.OUTERWEAR && !base.outerwearProductId) {
        base.outerwearProductId = item.productId;
      } else if (item.slot === OutfitSlot.SOCKS && !base.socksProductId) {
        base.socksProductId = item.productId;
      } else if (item.slot === OutfitSlot.FOOTWEAR && !base.footwearProductId) {
        base.footwearProductId = item.productId;
      } else if (item.slot === OutfitSlot.ACCESSORY && !base.accessoryProductId) {
        base.accessoryProductId = item.productId;
      } else if (item.slot === OutfitSlot.COMPANION && !base.companionProductId) {
        base.companionProductId = item.productId;
      }
    }
  }

  return base;
}

export function resolveStudioModelFromList(
  models: readonly StudioModelDto[],
  idOrCode: string,
): StudioModelDto | undefined {
  const key = idOrCode.trim();
  return models.find(
    (m) => m.id === key || m.code.toLowerCase() === key.toLowerCase(),
  );
}

export function mapStudioModelRow(
  row: StudioModelRow,
  minioPublicBaseUrl: string,
): StudioModelDto {
  const poseKeypoints = parseJsonField<StudioModelPoseKeypoints | null>(
    row.pose_keypoints_jsonb,
    {},
  );
  const accessoryAnchors = parseJsonField<AccessoryAnchorsDto | null>(
    row.accessory_anchors_jsonb,
    {},
  );
  const gender = row.gender as ModelGender;
  const baseFrontImageUrl =
    normalizeModelStylingAssetUrl(row.base_front_image_url, {
      kind: 'model_front',
      gender,
      minioPublicBaseUrl,
    }) ?? DEFAULT_STUDIO_LOOK_ASSETS.maleFront;
  const baseBackImageUrl = normalizeModelStylingAssetUrl(
    row.base_back_image_url,
    {
      kind: 'model_back',
      gender,
      minioPublicBaseUrl,
    },
  );
  const foregroundHandMaskUrl = normalizeModelStylingAssetUrl(
    row.foreground_hand_mask_url,
    {
      kind: 'hand_mask',
      gender,
      minioPublicBaseUrl,
    },
  );
  return {
    id: row.id,
    code: row.code,
    displayNameVi: row.display_name_vi,
    gender,
    heightCm: Number(row.height_cm),
    weightKg: Number(row.weight_kg),
    statsLabelVi: row.stats_label_vi,
    baseFrontImageUrl,
    baseBackImageUrl,
    segformerMaskUrl: row.segformer_mask_url ?? null,
    poseKeypoints,
    foregroundHandMaskUrl,
    accessoryAnchors,
    defaultCompanionTopId: row.default_companion_top_id ?? null,
    defaultCompanionBottomId: row.default_companion_bottom_id ?? null,
    isDefault: Boolean(row.is_default),
    isActive: Boolean(row.is_active),
    sortOrder: Number(row.sort_order ?? 0),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

export function mapComboRow(
  row: ModelOutfitComboRow,
  minioPublicBaseUrl: string,
  hint?: {
    gender?: ModelGender | string | null;
    presetCode?: string | null;
    slug?: string | null;
    occasion?: string | null;
  },
): ModelOutfitComboDto {
  const hotspots = parseJsonField<OutfitHotspotPinDto[]>(
    row.hotspots_jsonb,
    [],
  );
  const frontImageUrl =
    normalizeModelStylingAssetUrl(row.front_image_url, {
      kind: 'combo_front',
      gender: hint?.gender,
      presetCode: hint?.presetCode,
      slug: hint?.slug,
      occasion: hint?.occasion,
      minioPublicBaseUrl,
    }) ?? DEFAULT_STUDIO_LOOK_ASSETS.malePoloGabardine;
  const backImageUrl = normalizeModelStylingAssetUrl(row.back_image_url, {
    kind: 'combo_back',
    gender: hint?.gender,
    presetCode: hint?.presetCode,
    slug: hint?.slug,
    occasion: hint?.occasion,
    minioPublicBaseUrl,
  });
  return {
    id: row.id,
    comboHash: row.combo_hash,
    studioModelId: row.studio_model_id,
    topProductId: row.top_product_id ?? null,
    bottomProductId: row.bottom_product_id ?? null,
    onePieceProductId: row.one_piece_product_id ?? null,
    outerwearProductId: row.outerwear_product_id ?? null,
    frontImageUrl,
    backImageUrl,
    hotspots,
    renderSource: row.render_source as ModelComboRenderSource,
    hitCount: Number(row.hit_count ?? 0),
    isVerified: Boolean(row.is_verified),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

export function toStudioModelRuntimeRef(
  model: StudioModelDto,
): StudioModelRuntimeRef {
  return {
    id: model.id,
    code: model.code,
    displayNameVi: model.displayNameVi,
    gender: model.gender,
    defaultCompanionTopId: model.defaultCompanionTopId ?? null,
    defaultCompanionBottomId: model.defaultCompanionBottomId ?? null,
    isDefault: model.isDefault,
    isActive: model.isActive,
    sortOrder: model.sortOrder,
  };
}

export function enrichSlotAssignment(
  slots: OutfitSlotAssignmentDto,
  hydratedProducts: ReadonlyMap<string, HydratedWardrobeCandidateDto>,
): OutfitSlotAssignmentDto {
  const slotPairs: ReadonlyArray<[OutfitSlot, string | null | undefined]> = [
    [OutfitSlot.HEADWEAR, slots.headwearProductId],
    [OutfitSlot.TOP, slots.topProductId],
    [OutfitSlot.BOTTOM, slots.bottomProductId],
    [OutfitSlot.ONE_PIECE, slots.onePieceProductId],
    [OutfitSlot.OUTERWEAR, slots.outerwearProductId],
    [OutfitSlot.SOCKS, slots.socksProductId],
    [OutfitSlot.FOOTWEAR, slots.footwearProductId],
    [OutfitSlot.ACCESSORY, slots.accessoryProductId],
    [OutfitSlot.COMPANION, slots.companionProductId],
  ];

  const existingItemBySlot = new Map<OutfitSlot, OutfitSlotItemRef>();
  if (Array.isArray(slots.items)) {
    for (const item of slots.items) {
      existingItemBySlot.set(item.slot, item);
    }
  }

  const defaultSkuIds: NonNullable<OutfitSlotAssignmentDto['defaultSkuIds']> = {
    ...(slots.defaultSkuIds ?? {}),
  };
  const items: OutfitSlotItemRef[] = [];

  for (const [slot, productId] of slotPairs) {
    if (!productId) continue;
    const prod = hydratedProducts.get(productId);
    const existing = existingItemBySlot.get(slot);
    const chosenSku =
      (existing?.skuId
        ? prod?.skus.find((s) => s.skuId === existing.skuId)
        : undefined) ??
      (prod?.defaultSkuId
        ? prod.skus.find((s) => s.skuId === prod.defaultSkuId)
        : undefined) ??
      prod?.skus[0];

    if (chosenSku?.skuId) {
      defaultSkuIds[slot] = chosenSku.skuId;
    }

    items.push({
      slot,
      productId,
      variantId: existing?.variantId ?? chosenSku?.variantId ?? null,
      skuId: existing?.skuId ?? chosenSku?.skuId ?? null,
      skuCode: existing?.skuCode ?? chosenSku?.skuCode ?? null,
      sizeCode: existing?.sizeCode ?? chosenSku?.sizeCode ?? null,
      colorName: existing?.colorName ?? chosenSku?.colorName ?? prod?.colorName ?? null,
      renderedColorName:
        prod?.renderedColorName ?? prod?.colorName ?? existing?.renderedColorName ?? null,
      colorHex: existing?.colorHex ?? chosenSku?.colorHex ?? prod?.colorHex ?? null,
      selectedForPurchase: existing?.selectedForPurchase ?? true,
      genderAffinity: prod?.genderAffinity ?? existing?.genderAffinity,
      garmentCategory: prod?.categoryName ?? existing?.garmentCategory ?? null,
      title: prod?.title ?? existing?.title ?? null,
      slug: prod?.slug ?? existing?.slug ?? null,
      priceVnd:
        chosenSku?.priceVnd ??
        prod?.salePriceVnd ??
        prod?.minPriceVnd ??
        existing?.priceVnd ??
        null,
      imageUrl: chosenSku?.imageUrl ?? prod?.imageUrl ?? existing?.imageUrl ?? null,
      inStock: chosenSku?.inStock ?? prod?.inStock ?? existing?.inStock,
      availableQty:
        chosenSku?.availableQty ??
        prod?.totalAvailableQty ??
        existing?.availableQty,
      isAutoFilled: existing?.isAutoFilled,
    });
  }

  return {
    headwearProductId: slots.headwearProductId ?? null,
    topProductId: slots.topProductId ?? null,
    bottomProductId: slots.bottomProductId ?? null,
    onePieceProductId: slots.onePieceProductId ?? null,
    outerwearProductId: slots.outerwearProductId ?? null,
    socksProductId: slots.socksProductId ?? null,
    footwearProductId: slots.footwearProductId ?? null,
    accessoryProductId: slots.accessoryProductId ?? null,
    companionProductId: slots.companionProductId ?? null,
    defaultSkuIds,
    items,
  };
}

export function buildSlotsStateMap(
  slots: OutfitSlotAssignmentDto,
  hydratedProducts: ReadonlyMap<string, HydratedWardrobeCandidateDto>,
): OutfitSlotsStateMap {
  const map: OutfitSlotsStateMap = {};
  const existingItemBySlot = new Map<OutfitSlot, OutfitSlotItemRef>();
  if (Array.isArray(slots.items)) {
    for (const item of slots.items) {
      existingItemBySlot.set(item.slot, item);
    }
  }

  const pairs: ReadonlyArray<[OutfitSlot, string | null | undefined]> = [
    [OutfitSlot.HEADWEAR, slots.headwearProductId],
    [OutfitSlot.TOP, slots.topProductId],
    [OutfitSlot.BOTTOM, slots.bottomProductId],
    [OutfitSlot.ONE_PIECE, slots.onePieceProductId],
    [OutfitSlot.OUTERWEAR, slots.outerwearProductId],
    [OutfitSlot.SOCKS, slots.socksProductId],
    [OutfitSlot.FOOTWEAR, slots.footwearProductId],
    [OutfitSlot.ACCESSORY, slots.accessoryProductId],
    [OutfitSlot.COMPANION, slots.companionProductId],
  ];

  for (const [slot, productId] of pairs) {
    if (!productId) continue;
    const prod = hydratedProducts.get(productId);
    const itemRef = existingItemBySlot.get(slot);
    if (prod) {
      map[slot] = {
        productId: prod.productId,
        slot,
        genderAffinity: prod.genderAffinity,
        garmentCategory: prod.categoryName,
        title: prod.title,
        isAutoFilled: itemRef?.isAutoFilled,
      };
    } else if (itemRef) {
      map[slot] = {
        productId,
        slot,
        genderAffinity: itemRef.genderAffinity ?? GenderAffinity.MALE,
        garmentCategory: itemRef.garmentCategory ?? null,
        title: itemRef.title ?? null,
        isAutoFilled: itemRef.isAutoFilled,
      };
    }
  }

  return map;
}

export async function hydrateModelStylingProductsByIds(
  db: AtelierDbClient,
  productIds: readonly string[],
  minioPublicBaseUrl: string,
): Promise<Map<string, HydratedWardrobeCandidateDto>> {
  const map = new Map<string, HydratedWardrobeCandidateDto>();
  const uniqueIds = Array.from(
    new Set(
      productIds
        .map((id) => id?.trim())
        .filter((id): id is string => Boolean(id && isValidUuid(id))),
    ),
  );
  if (uniqueIds.length === 0) {
    return map;
  }

  const [prodRes, skuRes] = await Promise.all([
    db.query<ProductHydrationRow>(
      `SELECT
         p.id,
         p.slug,
         p.name,
         p.subtitle,
         c.slug AS category_slug,
         c.name AS category_name,
         COALESCE(p.brand_id, bpl.brand_id) AS brand_id,
         b.slug AS brand_slug,
         COALESCE(NULLIF(BTRIM(b.name), ''), NULLIF(BTRIM(p.brand_name), ''), 'TryVibe Fashion Store') AS brand_name,
         p.outfit_slot,
         p.gender_affinity,
         p.gender,
         p.tryon_garment_category,
         p.min_price_vnd,
         p.stock_status_summary,
         p.fabric_composition,
         p.fabric_composition_vi,
         p.fabric_closeup_url,
         p.accessory_cutout_url,
         p.physical_width_cm,
         p.tryon_flat_asset_url,
         p.model_3d_url,
         p.product_line_id,
         p.occasion_slugs,
         p.season_slugs,
         p.status
       FROM products p
       JOIN categories c ON c.id = p.category_id
       LEFT JOIN brand_product_lines bpl ON bpl.id = p.product_line_id
       LEFT JOIN brands b ON b.id = COALESCE(p.brand_id, bpl.brand_id)
       WHERE p.id = ANY($1::uuid[])`,
      [uniqueIds],
    ),
    db.query<VariantSkuPublicRow>(
      `SELECT
         v.product_id,
         v.id AS variant_id,
         v.color_name,
         v.color_family,
         v.color_hex,
         v.lookbook_main_url,
         v.tryon_flat_preview_url,
         s.id AS sku_id,
         s.sku_code,
         s.size_code,
         s.base_price_vnd,
         s.sale_price_vnd,
         s.in_stock
       FROM product_variants v
       LEFT JOIN skus s
         ON s.variant_id = v.id
        AND COALESCE(s.is_active, TRUE) = TRUE
       WHERE v.product_id = ANY($1::uuid[])
       ORDER BY
         v.id ASC,
         CASE s.size_code
           WHEN 'XS' THEN 1
           WHEN 'S' THEN 2
           WHEN 'M' THEN 3
           WHEN 'L' THEN 4
           WHEN 'XL' THEN 5
           WHEN 'XXL' THEN 6
           ELSE 7
         END ASC`,
      [uniqueIds],
    ),
  ]);

  interface RawVariantBucket {
    variantId: string;
    colorName: string;
    colorHex: string;
    colorFamily: string | null;
    rawLookbookUrl: string | null;
    rawTryonFlatPreviewUrl: string | null;
    skus: HydratedWardrobeCandidateSkuDto[];
  }

  const extractComparableAssetBasename = (
    rawUrl: string | null | undefined,
  ): string | null => {
    if (!rawUrl) return null;
    const clean = (rawUrl.trim().split(/[?#]/)[0] ?? '').replace(/\/+$/, '');
    if (!clean) return null;
    const lastSlash = clean.lastIndexOf('/');
    const base = (lastSlash >= 0 ? clean.slice(lastSlash + 1) : clean).toLowerCase();
    return base.length > 0 ? base : null;
  };

  const variantsByProduct = new Map<string, Map<string, RawVariantBucket>>();

  for (const row of skuRes.rows) {
    let prodVariants = variantsByProduct.get(row.product_id);
    if (!prodVariants) {
      prodVariants = new Map<string, RawVariantBucket>();
      variantsByProduct.set(row.product_id, prodVariants);
    }

    let vBucket = prodVariants.get(row.variant_id);
    if (!vBucket) {
      vBucket = {
        variantId: row.variant_id,
        colorName: row.color_name,
        colorHex: row.color_hex,
        colorFamily:
          row.color_family?.trim() ||
          (row.color_name ? normalizeColorFamily(row.color_name).label : null),
        rawLookbookUrl: row.lookbook_main_url ?? null,
        rawTryonFlatPreviewUrl: row.tryon_flat_preview_url ?? null,
        skus: [],
      };
      prodVariants.set(row.variant_id, vBucket);
    } else {
      if (!vBucket.rawLookbookUrl && row.lookbook_main_url) {
        vBucket.rawLookbookUrl = row.lookbook_main_url;
      }
      if (!vBucket.rawTryonFlatPreviewUrl && row.tryon_flat_preview_url) {
        vBucket.rawTryonFlatPreviewUrl = row.tryon_flat_preview_url;
      }
    }

    if (row.sku_id && row.sku_code && row.size_code) {
      const basePrice = Number(row.base_price_vnd ?? 0);
      const rawSale =
        row.sale_price_vnd !== null && row.sale_price_vnd !== undefined
          ? Number(row.sale_price_vnd)
          : null;
      const effectivePrice =
        rawSale !== null && rawSale > 0 ? rawSale : basePrice;
      const inStock = Boolean(row.in_stock);
      const availableQty = inStock ? 10 : 0;

      vBucket.skus.push({
        skuId: row.sku_id,
        variantId: row.variant_id,
        skuCode: row.sku_code,
        sizeCode: row.size_code,
        colorName: row.color_name,
        colorHex: row.color_hex,
        basePriceVnd: basePrice,
        salePriceVnd: effectivePrice,
        priceVnd: effectivePrice,
        availableQty,
        inStock,
      });
    }
  }

  for (const row of prodRes.rows) {
    const outfitSlot = resolveProductSlot(row);
    const genderAffinity = resolveProductGenderAffinity(row);
    const rawVariants = Array.from(
      variantsByProduct.get(row.id)?.values() ?? [],
    );
    const targetFlatBasename = extractComparableAssetBasename(
      row.tryon_flat_asset_url,
    );
    const matchedVariant =
      targetFlatBasename !== null
        ? rawVariants.find(
            (v) =>
              extractComparableAssetBasename(v.rawTryonFlatPreviewUrl) ===
              targetFlatBasename,
          )
        : undefined;

    const orderedVariants = matchedVariant
      ? [
          matchedVariant,
          ...rawVariants.filter((v) => v.variantId !== matchedVariant.variantId),
        ]
      : rawVariants;

    const primaryVariant = orderedVariants[0] ?? null;

    const skus: HydratedWardrobeCandidateSkuDto[] = [];
    for (const v of orderedVariants) {
      const variantImageUrl = v.rawLookbookUrl
        ? normalizeModelStylingAssetUrl(v.rawLookbookUrl, {
            kind: 'product_image',
            slug: row.slug,
            gender: genderAffinity,
            minioPublicBaseUrl,
          })
        : null;
      const variantFlatUrl = v.rawTryonFlatPreviewUrl
        ? normalizeModelStylingAssetUrl(v.rawTryonFlatPreviewUrl, {
            kind: 'product_image',
            slug: row.slug,
            gender: genderAffinity,
            minioPublicBaseUrl,
          })
        : null;

      for (const s of v.skus) {
        skus.push({
          ...s,
          imageUrl: variantImageUrl,
          tryonFlatPreviewUrl: variantFlatUrl,
        });
      }
    }

    const primarySkus = primaryVariant
      ? skus.filter((s) => s.variantId === primaryVariant.variantId)
      : skus;
    const defaultSku =
      primarySkus.find((s) => s.inStock && s.sizeCode === 'M') ??
      primarySkus.find((s) => s.inStock) ??
      skus.find((s) => s.inStock && s.sizeCode === 'M') ??
      skus.find((s) => s.inStock) ??
      skus[0] ??
      null;

    const minPrice = Number(row.min_price_vnd ?? 0);
    const effectiveSalePrice =
      skus.length > 0
        ? Math.min(...skus.map((s) => s.salePriceVnd))
        : minPrice;
    const totalAvailableQty = skus.reduce((acc, s) => acc + s.availableQty, 0);
    const inStock =
      skus.length > 0
        ? skus.some((s) => s.inStock)
        : row.stock_status_summary !== 'OUT_OF_STOCK';

    const physicalWidthCm =
      row.physical_width_cm !== null && row.physical_width_cm !== undefined
        ? Number(row.physical_width_cm)
        : null;
    const brandName = row.brand_name?.trim() || 'TryVibe Fashion Store';
    const brandSlug =
      row.brand_slug?.trim() || (brandName ? slugifyVietnamese(brandName) : null);
    const rawPrimaryImageUrl =
      primaryVariant?.rawLookbookUrl ??
      orderedVariants.find((v) => Boolean(v.rawLookbookUrl))?.rawLookbookUrl ??
      null;
    const normalizedImageUrl = normalizeModelStylingAssetUrl(
      rawPrimaryImageUrl,
      {
        kind: 'product_image',
        slug: row.slug,
        gender: genderAffinity,
        minioPublicBaseUrl,
      },
    );
    const rawFlatAssetUrl =
      row.tryon_flat_asset_url ??
      primaryVariant?.rawTryonFlatPreviewUrl ??
      orderedVariants.find((v) => Boolean(v.rawTryonFlatPreviewUrl))
        ?.rawTryonFlatPreviewUrl ??
      null;
    const normalizedFlatAssetUrl = rawFlatAssetUrl
      ? normalizeModelStylingAssetUrl(rawFlatAssetUrl, {
          kind: 'product_image',
          slug: row.slug,
          gender: genderAffinity,
          minioPublicBaseUrl,
        })
      : null;
    const normalizedFabricCloseupUrl = normalizeModelStylingAssetUrl(
      row.fabric_closeup_url,
      {
        kind: 'fabric_closeup',
        slug: row.slug,
        gender: genderAffinity,
        minioPublicBaseUrl,
      },
    );
    const normalizedAccessoryCutoutUrl = normalizeModelStylingAssetUrl(
      row.accessory_cutout_url,
      {
        kind: 'accessory_cutout',
        slug: row.slug,
        gender: genderAffinity,
        minioPublicBaseUrl,
      },
    );

    map.set(row.id, {
      productId: row.id,
      slug: row.slug,
      title: row.name,
      subtitle: row.subtitle ?? null,
      categorySlug: row.category_slug,
      categoryName: row.category_name,
      brandId: row.brand_id ?? null,
      brandSlug,
      brandName,
      outfitSlot,
      genderAffinity,
      minPriceVnd: minPrice > 0 ? minPrice : effectiveSalePrice,
      salePriceVnd: effectiveSalePrice,
      imageUrl: normalizedImageUrl,
      flatAssetUrl: normalizedFlatAssetUrl,
      colorName: primaryVariant?.colorName ?? null,
      renderedColorName: primaryVariant?.colorName ?? null,
      renderedVariantId: primaryVariant?.variantId ?? null,
      colorHex: primaryVariant?.colorHex ?? null,
      colorFamily: primaryVariant?.colorFamily ?? null,
      fabricComposition: row.fabric_composition ?? null,
      fabricCompositionVi:
        row.fabric_composition_vi ?? row.fabric_composition ?? null,
      fabricCloseupUrl: normalizedFabricCloseupUrl,
      accessoryCutoutUrl: normalizedAccessoryCutoutUrl,
      model3dUrl: normalizePublicGlbStorageUrl(row.model_3d_url),
      physicalWidthCm,
      productLineId: row.product_line_id ?? null,
      occasionSlugs: parseJsonField<string[]>(row.occasion_slugs, []),
      seasonSlugs: parseJsonField<string[]>(row.season_slugs, []),
      defaultSkuId: defaultSku?.skuId ?? null,
      defaultSizeCode: defaultSku?.sizeCode ?? null,
      inStock,
      totalAvailableQty,
      isPrebakedWithActiveModel: outfitSlot === OutfitSlot.COMPANION,
      isInstantPrebaked: outfitSlot === OutfitSlot.COMPANION,
      isCompanionOnly: outfitSlot === OutfitSlot.COMPANION,
      triggersGenderSwitchTo: null,
      skus,
    });
  }

  return map;
}

export function buildStageOverlaysForSlots(params: {
  activeModel: StudioModelDto | null;
  slots: OutfitSlotAssignmentDto;
  hydratedProducts: ReadonlyMap<string, HydratedWardrobeCandidateDto>;
  minioPublicBaseUrl: string;
}): {
  stageOverlays: AccessoryOverlayLayerDto[];
  accessoryOverlay: AccessoryOverlayLayerDto | null;
} {
  const { activeModel, slots, hydratedProducts, minioPublicBaseUrl } = params;
  if (!activeModel) {
    return { stageOverlays: [], accessoryOverlay: null };
  }

  const validHandMaskUrl = normalizeModelStylingAssetUrl(
    activeModel.foregroundHandMaskUrl ?? null,
    {
      kind: 'hand_mask',
      gender: activeModel.gender,
      minioPublicBaseUrl,
    },
  );

  const bottomId = slots.bottomProductId?.trim() || null;
  const bottomProd = bottomId ? hydratedProducts.get(bottomId) : undefined;
  const bottomItem = slots.items?.find((i) => i.slot === OutfitSlot.BOTTOM);
  const hasLongBottom = Boolean(
    slots.onePieceProductId?.trim() ||
      (bottomId &&
        !isShortBottomGarment({
          title: bottomProd?.title ?? bottomItem?.title ?? null,
          slug: bottomProd?.slug ?? bottomItem?.slug ?? null,
          categoryName: bottomProd?.categoryName ?? null,
          categorySlug: bottomProd?.categorySlug ?? null,
          garmentCategory: bottomItem?.garmentCategory ?? null,
        })),
  );

  const hasOuterwear = Boolean(
    slots.outerwearProductId?.trim() ||
      slots.items?.some(
        (i) => i.slot === OutfitSlot.OUTERWEAR && Boolean(i.productId?.trim()),
      ),
  );

  const orderedEntries: ReadonlyArray<{
    slot: OutfitSlot;
    productId: string | null | undefined;
    zIndex: number;
    forcedZone: AccessoryAnchorZone | null;
  }> = [
    {
      slot: OutfitSlot.SOCKS,
      productId: slots.socksProductId,
      zIndex: STAGE_OVERLAY_Z_INDEX.SOCKS,
      forcedZone: AccessoryAnchorZone.ANKLE_SOCKS,
    },
    {
      slot: OutfitSlot.FOOTWEAR,
      productId: slots.footwearProductId,
      zIndex: STAGE_OVERLAY_Z_INDEX.FOOTWEAR,
      forcedZone: AccessoryAnchorZone.FEET,
    },
    {
      slot: OutfitSlot.ACCESSORY,
      productId: slots.accessoryProductId,
      zIndex: STAGE_OVERLAY_Z_INDEX.ACCESSORY,
      forcedZone: null,
    },
    {
      slot: OutfitSlot.HEADWEAR,
      productId: slots.headwearProductId,
      zIndex: STAGE_OVERLAY_Z_INDEX.HEADWEAR,
      forcedZone: AccessoryAnchorZone.HEAD_CAP,
    },
  ];

  const stageOverlays: AccessoryOverlayLayerDto[] = [];

  for (const entry of orderedEntries) {
    const pid = entry.productId?.trim();
    if (!pid) continue;
    const prod = hydratedProducts.get(pid);
    const itemRef = slots.items?.find((i) => i.slot === entry.slot);
    const validCutoutUrl = normalizeModelStylingAssetUrl(
      prod?.accessoryCutoutUrl ?? null,
      {
        kind: 'accessory_cutout',
        slug: prod?.slug ?? itemRef?.slug ?? null,
        minioPublicBaseUrl,
      },
    );
    if (!validCutoutUrl) continue;

    const resolvedZone = inferAccessoryAnchorZone({
      slot: entry.slot,
      title: prod?.title ?? itemRef?.title ?? null,
      garmentCategory: prod?.categoryName ?? itemRef?.garmentCategory ?? null,
      categoryName: prod?.categoryName ?? null,
      categorySlug: prod?.categorySlug ?? null,
      anchorZone: entry.forcedZone,
    });

    const hiddenByLongBottom =
      entry.slot === OutfitSlot.SOCKS ? hasLongBottom : false;
    const hiddenByOuterwear =
      resolvedZone === AccessoryAnchorZone.WAIST ? hasOuterwear : false;
    const statusNoteVi =
      entry.slot === OutfitSlot.SOCKS && hiddenByLongBottom
        ? 'Đang mang bên dưới gấu quần dài'
        : hiddenByOuterwear
          ? 'Đang đeo dưới lớp áo khoác'
          : null;

    stageOverlays.push(
      buildAccessoryOverlayLayer({
        studioModel: {
          ...activeModel,
          foregroundHandMaskUrl: validHandMaskUrl,
        },
        accessoryProduct: {
          productId: pid,
          slot: entry.slot,
          title: prod?.title ?? itemRef?.title ?? null,
          garmentCategory: prod?.categoryName ?? itemRef?.garmentCategory ?? null,
          categoryName: prod?.categoryName ?? null,
          categorySlug: prod?.categorySlug ?? null,
          accessoryCutoutUrl: validCutoutUrl,
          flatAssetUrl: null,
          imageUrl: null,
          physicalWidthCm: prod?.physicalWidthCm ?? null,
          anchorZone: resolvedZone,
          zIndex: entry.zIndex,
          hiddenByLongBottom,
          hiddenByOuterwear,
          statusNoteVi,
        },
      }),
    );
  }

  const accessoryOverlay =
    stageOverlays.find((o) => o.slot === OutfitSlot.ACCESSORY) ??
    stageOverlays.find((o) => !o.hiddenByLongBottom && !o.hiddenByOuterwear) ??
    stageOverlays[0] ??
    null;

  return { stageOverlays, accessoryOverlay };
}

export async function hydrateLookbookPresetRows(params: {
  db: AtelierDbClient;
  rows: readonly LookbookPresetRow[];
  modelsById: ReadonlyMap<string, StudioModelDto>;
  minioPublicBaseUrl: string;
}): Promise<HydratedLookbookPresetDto[]> {
  const { db, rows, modelsById, minioPublicBaseUrl } = params;
  const allProductIds = new Set<string>();
  const parsedSlotsList = rows.map((row) =>
    normalizeSlotsAssignment(
      parseJsonField<OutfitSlotAssignmentDto>(row.slots_jsonb, {}),
    ),
  );
  const parsedHotspotsList = rows.map((row) =>
    parseJsonField<OutfitHotspotPinDto[]>(row.hotspots_jsonb, []),
  );
  const parsedSwapsList = rows.map((row) =>
    parseJsonField<LookbookSuggestedSwapDto[]>(row.suggested_swaps_jsonb, []),
  );

  for (let i = 0; i < rows.length; i += 1) {
    for (const pid of collectSlotProductIds(parsedSlotsList[i]!)) {
      allProductIds.add(pid);
    }
    for (const swap of parsedSwapsList[i]!) {
      if (swap.productId && isValidUuid(swap.productId)) {
        allProductIds.add(swap.productId);
      }
    }
  }

  const hydratedProducts = await hydrateModelStylingProductsByIds(
    db,
    Array.from(allProductIds),
    minioPublicBaseUrl,
  );

  return rows.map((row, idx) => {
    const slots = parsedSlotsList[idx]!;
    const hotspots = parsedHotspotsList[idx]!;
    const swaps = parsedSwapsList[idx]!;
    const slotProductIds = collectSlotProductIds(slots);
    const resolvedProducts = slotProductIds
      .map((pid) => hydratedProducts.get(pid))
      .filter((p): p is HydratedWardrobeCandidateDto => Boolean(p))
      .map((p) => ({
        ...p,
        isPrebakedWithActiveModel: true,
        isInstantPrebaked: true,
      }));

    const totalPriceVnd = resolvedProducts.reduce(
      (sum, prod) => sum + (prod.salePriceVnd ?? prod.minPriceVnd),
      0,
    );

    const enrichedHotspots: OutfitHotspotPinDto[] = hotspots.map((pin) => {
      const prod = hydratedProducts.get(pin.productId);
      return {
        ...pin,
        slug: pin.slug ?? prod?.slug ?? null,
        priceVnd: pin.priceVnd ?? prod?.salePriceVnd ?? prod?.minPriceVnd ?? null,
        inStock: pin.inStock ?? prod?.inStock,
      };
    });

    const enrichedSwaps: LookbookSuggestedSwapDto[] = swaps.map((swap) => {
      const prod = hydratedProducts.get(swap.productId);
      return {
        ...swap,
        title: swap.title ?? prod?.title ?? null,
        slug: swap.slug ?? prod?.slug ?? null,
        priceVnd: swap.priceVnd ?? prod?.salePriceVnd ?? prod?.minPriceVnd ?? null,
        imageUrl: swap.imageUrl ?? prod?.imageUrl ?? null,
        inStock: swap.inStock ?? prod?.inStock,
      };
    });

    const enrichedSlots = enrichSlotAssignment(slots, hydratedProducts);
    const occasion = row.occasion_tag as OutfitOccasion;
    const studioModel = modelsById.get(row.studio_model_id) ?? null;
    const normalizedFrontImageUrl =
      normalizeModelStylingAssetUrl(row.front_image_url, {
        kind: 'preset_front',
        gender: row.model_gender,
        presetCode: row.preset_code,
        slug: row.slug,
        occasion,
        minioPublicBaseUrl,
      }) ?? DEFAULT_STUDIO_LOOK_ASSETS.malePoloGabardine;
    const normalizedBackImageUrl = normalizeModelStylingAssetUrl(
      row.back_image_url,
      {
        kind: 'preset_back',
        gender: row.model_gender,
        presetCode: row.preset_code,
        slug: row.slug,
        occasion,
        minioPublicBaseUrl,
      },
    );
    const normalizedThumbnailUrl = resolvePresetThumbnailUrl(
      normalizedFrontImageUrl,
    );
    const { stageOverlays, accessoryOverlay } = buildStageOverlaysForSlots({
      activeModel: studioModel,
      slots: enrichedSlots,
      hydratedProducts,
      minioPublicBaseUrl,
    });

    return {
      id: row.id,
      slug: row.slug,
      code: row.preset_code,
      presetCode: row.preset_code,
      titleVi: row.title_vi,
      subtitleVi: null,
      descriptionVi: row.description_vi ?? null,
      stylistNoteVi: null,
      occasion,
      occasionTag: occasion,
      outfitGroupId: row.outfit_group_id ?? null,
      seasonSlug: null,
      studioModelId: row.studio_model_id,
      studioModel,
      modelGender: row.model_gender as ModelGender,
      comboHash: row.combo_hash,
      heroImageUrl: normalizedFrontImageUrl,
      frontImageUrl: normalizedFrontImageUrl,
      backImageUrl: normalizedBackImageUrl,
      thumbnailUrl: normalizedThumbnailUrl,
      slots: enrichedSlots,
      hotspots: enrichedHotspots,
      suggestedSwaps: enrichedSwaps,
      badgeVi: OUTFIT_OCCASION_LABELS_VI[occasion] ?? null,
      totalPriceVnd,
      status: row.status as LookbookPresetStatus,
      isFeatured: Number(row.sort_order ?? 0) <= 4,
      sortOrder: Number(row.sort_order ?? 0),
      resolvedProducts,
      accessoryOverlay,
      stageOverlays,
      allInStock:
        resolvedProducts.length > 0
          ? resolvedProducts.every((p) => p.inStock)
          : true,
      createdAt: toIso(row.created_at),
      updatedAt: toIso(row.updated_at),
    };
  });
}

export async function queryWardrobeCandidates(params: {
  db: AtelierDbClient;
  filters: WardrobeCandidatesFilterInput;
  studioModels: readonly StudioModelDto[];
  minioPublicBaseUrl: string;
}): Promise<WardrobeCandidatesResponseDto> {
  const { db, filters, studioModels, minioPublicBaseUrl } = params;
  const page = Math.max(1, Math.trunc(filters.page ?? 1));
  const limit = Math.min(100, Math.max(1, Math.trunc(filters.limit ?? 20)));

  const conditions: string[] = [
    `p.status = 'PUBLISHED'`,
    `COALESCE(p.is_active, TRUE) = TRUE`,
    STOREFRONT_COPYRIGHT_VALID_SQL,
  ];
  const sqlParams: unknown[] = [];

  if (filters.slot) {
    sqlParams.push(filters.slot);
    conditions.push(`p.outfit_slot = $${sqlParams.length}`);
  }

  if (filters.genderAffinity && filters.genderAffinity !== 'ALL') {
    sqlParams.push(filters.genderAffinity);
    conditions.push(`p.gender_affinity = $${sqlParams.length}`);
  }

  if (filters.productLineId?.trim()) {
    const lineKey = filters.productLineId.trim();
    if (isValidUuid(lineKey)) {
      sqlParams.push(lineKey);
      conditions.push(`p.product_line_id = $${sqlParams.length}::uuid`);
    } else {
      sqlParams.push(expandYaMeLineSlugAliases(lineKey));
      conditions.push(`LOWER(bpl.slug) = ANY($${sqlParams.length}::text[])`);
    }
  }

  if (filters.minPriceVnd !== undefined && Number.isFinite(filters.minPriceVnd)) {
    sqlParams.push(Math.max(0, Math.trunc(filters.minPriceVnd)));
    conditions.push(`p.min_price_vnd >= $${sqlParams.length}`);
  }

  if (filters.maxPriceVnd !== undefined && Number.isFinite(filters.maxPriceVnd)) {
    sqlParams.push(Math.max(0, Math.trunc(filters.maxPriceVnd)));
    conditions.push(`p.min_price_vnd <= $${sqlParams.length}`);
  }

  if (filters.inStockOnly === true) {
    conditions.push(`p.stock_status_summary <> 'OUT_OF_STOCK'`);
  }

  const rowsRes = await db.query<{
    id: string;
    name: string;
    slug: string;
    subtitle: string | null;
    outfit_slot: string | null;
    category_slug: string;
    category_name: string;
    brand_id: string | null;
    brand_slug: string | null;
    brand_name: string | null;
    fabric_composition: string | null;
    fabric_composition_vi: string | null;
    occasion_slugs: string[] | string | null;
    min_price_vnd: number | string;
  }>(
    `SELECT
       p.id,
       p.name,
       p.slug,
       p.subtitle,
       p.outfit_slot,
       c.slug AS category_slug,
       c.name AS category_name,
       COALESCE(p.brand_id, bpl.brand_id) AS brand_id,
       b.slug AS brand_slug,
       COALESCE(NULLIF(BTRIM(b.name), ''), NULLIF(BTRIM(p.brand_name), ''), 'TryVibe Fashion Store') AS brand_name,
       p.fabric_composition,
       p.fabric_composition_vi,
       p.occasion_slugs,
       p.min_price_vnd
     FROM products p
     JOIN categories c ON c.id = p.category_id
     LEFT JOIN brand_product_lines bpl ON bpl.id = p.product_line_id
     LEFT JOIN brands b ON b.id = COALESCE(p.brand_id, bpl.brand_id)
     LEFT JOIN copyrights cp ON cp.id = bpl.license_id
     WHERE ${conditions.join(' AND ')}
     ORDER BY p.created_at DESC, p.name ASC`,
    sqlParams,
  );

  let candidateIds = rowsRes.rows.map((r) => r.id);

  const foldedQuery = filters.q?.trim() ? foldVietnamese(filters.q) : '';
  const targetBrandId = filters.brandId?.trim() || '';
  const targetBrandSlug = filters.brandSlug?.trim().toLowerCase() || '';
  const targetSubCategory = filters.subCategory;

  if (
    foldedQuery ||
    filters.occasion ||
    targetBrandId ||
    targetBrandSlug ||
    targetSubCategory
  ) {
    const occasionTarget = filters.occasion?.toLowerCase();
    const targetBrandIdLower = targetBrandId.toLowerCase();
    const targetBrandSlugFolded = targetBrandSlug
      ? foldVietnamese(targetBrandSlug)
      : '';

    candidateIds = rowsRes.rows
      .filter((row) => {
        if (targetBrandId || targetBrandSlug) {
          const effectiveBrandName =
            row.brand_name?.trim() || 'TryVibe Fashion Store';
          const effectiveBrandSlug =
            row.brand_slug?.trim().toLowerCase() ||
            slugifyVietnamese(effectiveBrandName);
          const syntheticBrandId = `brand-${effectiveBrandSlug}`;

          if (targetBrandId) {
            const matchesId =
              (row.brand_id &&
                row.brand_id.toLowerCase() === targetBrandIdLower) ||
              syntheticBrandId === targetBrandIdLower ||
              effectiveBrandSlug === targetBrandIdLower;
            if (!matchesId) {
              return false;
            }
          }

          if (targetBrandSlug) {
            const matchesSlug =
              effectiveBrandSlug === targetBrandSlug ||
              foldVietnamese(effectiveBrandName) === targetBrandSlugFolded;
            if (!matchesSlug) {
              return false;
            }
          }
        }

        if (targetSubCategory) {
          const subCatText = foldVietnamese(
            [
              row.name,
              row.slug,
              row.category_name,
              row.category_slug,
              row.subtitle ?? '',
            ].join(' '),
          ).replace(/[-_]+/g, ' ');
          const isFootwear =
            row.outfit_slot === OutfitSlot.FOOTWEAR ||
            FOOTWEAR_SUBCATEGORY_REGEX.test(subCatText);

          if (
            targetSubCategory === WardrobeSubCategory.SHOES ||
            targetSubCategory === WardrobeSubCategory.SHOES_SANDALS
          ) {
            if (!isFootwear) return false;
          } else if (targetSubCategory === WardrobeSubCategory.PERFUME) {
            if (!PERFUME_HINT_REGEX.test(subCatText)) return false;
          } else if (targetSubCategory === WardrobeSubCategory.BACKPACKS_BAGS) {
            if (!BACKPACKS_BAGS_HINT_REGEX.test(subCatText)) return false;
          } else if (targetSubCategory === WardrobeSubCategory.WALLETS_BELTS) {
            if (!WALLETS_BELTS_HINT_REGEX.test(subCatText)) return false;
          } else if (targetSubCategory === WardrobeSubCategory.CAPS_SOCKS_BOXERS) {
            if (!CAPS_SOCKS_BOXERS_HINT_REGEX.test(subCatText)) return false;
          } else if (
            targetSubCategory === WardrobeSubCategory.BAGS_ACCESSORIES
          ) {
            const resolvedSlot = resolveProductSlot(row);
            const isBagOrAcc =
              resolvedSlot === OutfitSlot.ACCESSORY ||
              BAGS_ACCESSORIES_HINT_REGEX.test(subCatText);
            if (isFootwear || !isBagOrAcc) return false;
          }
        }

        if (foldedQuery) {
          const haystack = foldVietnamese(
            [
              row.name,
              row.slug,
              row.subtitle ?? '',
              row.brand_name ?? '',
              row.fabric_composition ?? '',
              row.fabric_composition_vi ?? '',
            ].join(' '),
          );
          if (!haystack.includes(foldedQuery)) {
            return false;
          }
        }
        if (occasionTarget) {
          const occSlugs = parseJsonField<string[]>(row.occasion_slugs, []).map(
            (s) => s.toLowerCase(),
          );
          const matchesOcc = occSlugs.some((slug) => {
            if (occasionTarget === 'cong_so') return slug.includes('cong-so');
            if (occasionTarget === 'tiec_toi') {
              return slug.includes('tiec-toi') || slug.includes('da-tiec');
            }
            if (occasionTarget === 'dao_pho') {
              return slug.includes('cuoi-tuan') || slug.includes('dao-pho');
            }
            if (occasionTarget === 'resort') {
              return slug.includes('nghi-duong') || slug.includes('resort');
            }
            return true;
          });
          if (!matchesOcc) {
            return false;
          }
        }
        return true;
      })
      .map((r) => r.id);
  }

  if (filters.colorFamily?.trim() && candidateIds.length > 0) {
    const normalizedTarget = normalizeColorFamily(filters.colorFamily);
    const targetColorLabel = foldVietnamese(normalizedTarget.label);
    const targetColorSlug = normalizedTarget.slug;
    const targetRaw = foldVietnamese(filters.colorFamily);
    const colorRows = await db.query<{
      product_id: string;
      color_name: string;
      color_family: string | null;
    }>(
      `SELECT product_id, color_name, color_family
       FROM product_variants
       WHERE product_id = ANY($1::uuid[])`,
      [candidateIds],
    );
    const matchingColorProductIds = new Set<string>();
    for (const r of colorRows.rows) {
      const entry = normalizeColorFamily(r.color_family?.trim() || r.color_name);
      const cfLabel = foldVietnamese(r.color_family?.trim() || entry.label);
      if (
        entry.slug === targetColorSlug ||
        cfLabel === targetColorLabel ||
        cfLabel.includes(targetRaw)
      ) {
        matchingColorProductIds.add(r.product_id);
      }
    }
    candidateIds = candidateIds.filter((id) => matchingColorProductIds.has(id));
  }

  const total = candidateIds.length;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  const offset = (page - 1) * limit;
  const pageIds = candidateIds.slice(offset, offset + limit);

  let activeModel: StudioModelDto | null = null;
  if (filters.activeStudioModelId?.trim()) {
    activeModel =
      resolveStudioModelFromList(
        studioModels,
        filters.activeStudioModelId,
      ) ?? null;
  }
  if (!activeModel && filters.activeModelGender) {
    activeModel =
      studioModels.find(
        (m) => m.gender === filters.activeModelGender && m.isDefault,
      ) ??
      studioModels.find((m) => m.gender === filters.activeModelGender) ??
      null;
  }
  if (!activeModel) {
    activeModel =
      studioModels.find(
        (m) => m.gender === ModelGender.MALE && m.isDefault,
      ) ??
      studioModels[0] ??
      null;
  }

  const contextSlotsDto: OutfitSlotAssignmentDto = {
    topProductId: filters.topProductId ?? null,
    bottomProductId: filters.bottomProductId ?? null,
    onePieceProductId: filters.onePieceProductId ?? null,
    outerwearProductId: filters.outerwearProductId ?? null,
    accessoryProductId: null,
  };

  const hydrateIds = new Set<string>(pageIds);
  for (const cid of collectSlotProductIds(contextSlotsDto)) {
    hydrateIds.add(cid);
  }

  const hydratedMap = await hydrateModelStylingProductsByIds(
    db,
    Array.from(hydrateIds),
    minioPublicBaseUrl,
  );
  const pageCandidates = pageIds
    .map((id) => hydratedMap.get(id))
    .filter((p): p is HydratedWardrobeCandidateDto => Boolean(p));

  if (activeModel && pageCandidates.length > 0) {
    const availableRuntimeModels = studioModels.map((m) =>
      toStudioModelRuntimeRef(m),
    );
    const currentRuntimeModel = toStudioModelRuntimeRef(activeModel);
    const currentSlotsMap = buildSlotsStateMap(contextSlotsDto, hydratedMap);
    const mode = filters.genderSwitchMode ?? GenderSwitchMode.AUTO;

    const projectedHashesByProductId = new Map<string, string[]>();
    const candidateHashesToQuery = new Set<string>();
    const hasNoExplicitSlotContext =
      !filters.topProductId &&
      !filters.bottomProductId &&
      !filters.onePieceProductId;

    for (const candidate of pageCandidates) {
      const sim = resolveOutfitSlotAndGenderSwitch({
        currentStudioModel: currentRuntimeModel,
        availableModels: availableRuntimeModels,
        genderSwitchMode: mode,
        currentSlots: currentSlotsMap,
        action: {
          type: 'SELECT_GARMENT',
          garment: {
            productId: candidate.productId,
            slot: candidate.outfitSlot,
            genderAffinity: candidate.genderAffinity,
            garmentCategory: candidate.categoryName,
            title: candidate.title,
          },
        },
        allowAutoFill: true,
      });

      if (sim.autoSwitchedGender) {
        candidate.triggersGenderSwitchTo = sim.activeModelGender;
      } else if (sim.requiresGenderConfirm && sim.suggestedGender) {
        candidate.triggersGenderSwitchTo = sim.suggestedGender;
      } else {
        candidate.triggersGenderSwitchTo = null;
      }

      if (candidate.outfitSlot === OutfitSlot.COMPANION) {
        candidate.isCompanionOnly = true;
        candidate.isInstantPrebaked = true;
        candidate.isPrebakedWithActiveModel = true;
      } else if (NON_GPU_OVERLAY_OR_COMPANION_SLOTS.has(candidate.outfitSlot)) {
        const hasCutout = Boolean(candidate.accessoryCutoutUrl);
        candidate.isCompanionOnly = false;
        candidate.isInstantPrebaked = hasCutout;
        candidate.isPrebakedWithActiveModel = hasCutout;
      } else if (sim.applied) {
        const candidateHashes = [sim.comboHash];
        const targetModel =
          studioModels.find((m) => m.id === sim.activeStudioModelId) ??
          activeModel;
        if (
          hasNoExplicitSlotContext &&
          candidate.outfitSlot === OutfitSlot.OUTERWEAR &&
          targetModel.defaultCompanionTopId &&
          targetModel.defaultCompanionBottomId
        ) {
          candidateHashes.push(
            computeModelComboHash({
              studioModelId: targetModel.id,
              topProductId: targetModel.defaultCompanionTopId,
              bottomProductId: targetModel.defaultCompanionBottomId,
              outerwearProductId: candidate.productId,
            }),
          );
        }
        projectedHashesByProductId.set(candidate.productId, candidateHashes);
        for (const h of candidateHashes) {
          candidateHashesToQuery.add(h);
        }
      }
    }

    if (candidateHashesToQuery.size > 0) {
      const comboRes = await db.query<{ combo_hash: string }>(
        `SELECT combo_hash
         FROM model_outfit_combos
         WHERE combo_hash = ANY($1::text[])
           AND is_verified = TRUE`,
        [Array.from(candidateHashesToQuery)],
      );
      const existingHashes = new Set(comboRes.rows.map((r) => r.combo_hash));

      for (const candidate of pageCandidates) {
        if (NON_GPU_OVERLAY_OR_COMPANION_SLOTS.has(candidate.outfitSlot)) continue;
        const projected = projectedHashesByProductId.get(candidate.productId);
        const isPrebaked = Boolean(
          projected && projected.some((h) => existingHashes.has(h)),
        );
        candidate.isInstantPrebaked = isPrebaked;
        candidate.isPrebakedWithActiveModel = isPrebaked;
      }
    }
  }

  return {
    items: pageCandidates,
    total,
    page,
    limit,
    pageSize: limit,
    totalPages,
    activeStudioModelId: activeModel?.id ?? null,
    activeModelGender: activeModel?.gender ?? null,
  };
}

export async function syncPresetComboInDb(
  db: AtelierDbClient,
  preset: LookbookPresetRow,
  minioPublicBaseUrl: string,
): Promise<ModelOutfitComboDto> {
  const slots = normalizeSlotsAssignment(
    parseJsonField<OutfitSlotAssignmentDto>(preset.slots_jsonb, {}),
  );
  const hotspots = parseJsonField<OutfitHotspotPinDto[]>(
    preset.hotspots_jsonb,
    [],
  );
  const comboHash = computeModelComboHash({
    studioModelId: preset.studio_model_id,
    topProductId: slots.topProductId,
    bottomProductId: slots.bottomProductId,
    onePieceProductId: slots.onePieceProductId,
    outerwearProductId: slots.outerwearProductId,
  });

  const res = await db.query<ModelOutfitComboRow>(
    `INSERT INTO model_outfit_combos (
       id, combo_hash, studio_model_id, top_product_id, bottom_product_id,
       one_piece_product_id, outerwear_product_id, front_image_url, back_image_url,
       hotspots_jsonb, render_source, hit_count, is_verified, created_at, updated_at
     ) VALUES (
       $1::uuid, $2, $3::uuid, $4::uuid, $5::uuid,
       $6::uuid, $7::uuid, $8, $9,
       $10::jsonb, $11, 0, TRUE, NOW(), NOW()
     )
     ON CONFLICT (combo_hash) DO UPDATE SET
       front_image_url = EXCLUDED.front_image_url,
       back_image_url = COALESCE(EXCLUDED.back_image_url, model_outfit_combos.back_image_url),
       hotspots_jsonb = EXCLUDED.hotspots_jsonb,
       is_verified = TRUE,
       updated_at = NOW()
     RETURNING *`,
    [
      randomUUID(),
      comboHash,
      preset.studio_model_id,
      slots.topProductId ?? null,
      slots.bottomProductId ?? null,
      slots.onePieceProductId ?? null,
      slots.outerwearProductId ?? null,
      preset.front_image_url,
      preset.back_image_url ?? null,
      JSON.stringify(hotspots),
      ModelComboRenderSource.STUDIO_PHOTO,
    ],
  );

  return mapComboRow(res.rows[0]!, minioPublicBaseUrl);
}

export async function validatePresetPublishGateInDb(
  db: AtelierDbClient,
  params: {
    studioModel: StudioModelDto;
    slots: OutfitSlotAssignmentDto;
    frontImageUrl: string | null | undefined;
    hotspots: readonly OutfitHotspotPinDto[];
    minioPublicBaseUrl: string;
  },
): Promise<{ hotspots: OutfitHotspotPinDto[] }> {
  const { studioModel, slots, minioPublicBaseUrl } = params;

  const trimmedFrontUrl = params.frontImageUrl?.trim() ?? '';
  if (!trimmedFrontUrl) {
    throw new UnprocessableEntityException({
      code: 'PRESET_MISSING_FRONT_IMAGE',
      message:
        'Bộ phối mẫu bắt buộc phải có ảnh chính diện (front_image_url) hợp lệ trước khi xuất bản.',
    });
  }
  validatePublicStudioAssetUrl(
    trimmedFrontUrl,
    'front_image_url',
    'PRESET_MISSING_FRONT_IMAGE',
  );

  const slotPairs: Array<{ slot: OutfitSlot; productId: string }> = [];
  const rawSlotFields: ReadonlyArray<[OutfitSlot, string | null | undefined]> = [
    [OutfitSlot.TOP, slots.topProductId],
    [OutfitSlot.BOTTOM, slots.bottomProductId],
    [OutfitSlot.ONE_PIECE, slots.onePieceProductId],
    [OutfitSlot.OUTERWEAR, slots.outerwearProductId],
    [OutfitSlot.ACCESSORY, slots.accessoryProductId],
  ];
  for (const [slot, rawId] of rawSlotFields) {
    const trimmed = rawId?.trim();
    if (!trimmed) continue;
    if (!isValidUuid(trimmed)) {
      throw new UnprocessableEntityException({
        code: 'PRESET_PRODUCT_NOT_PUBLISHED',
        message: `Sản phẩm "${trimmed}" tại khe ${slot} không tồn tại hoặc chưa ở trạng thái PUBLISHED.`,
        details: { slot, productId: trimmed },
      });
    }
    slotPairs.push({ slot, productId: trimmed });
  }

  const uniqueProductIds = Array.from(
    new Set(slotPairs.map((pair) => pair.productId)),
  );

  const productRowsMap = new Map<
    string,
    {
      id: string;
      slug: string;
      name: string;
      status: string;
      is_active: boolean | null;
      category_slug: string;
      category_name: string;
      outfit_slot: string | null;
      gender_affinity: string | null;
      gender: string | null;
      tryon_garment_category: string | null;
      license_id: string | null;
      license_expires_at: Date | string | null;
      prod_cp_id: string | null;
      prod_cp_code: string | null;
      prod_cp_status: string | null;
      prod_cp_expires_at: Date | string | null;
      line_cp_id: string | null;
      line_cp_code: string | null;
      line_cp_status: string | null;
      line_cp_expires_at: Date | string | null;
    }
  >();

  if (uniqueProductIds.length > 0) {
    const prodRes = await db.query<{
      id: string;
      slug: string;
      name: string;
      status: string;
      is_active: boolean | null;
      category_slug: string;
      category_name: string;
      outfit_slot: string | null;
      gender_affinity: string | null;
      gender: string | null;
      tryon_garment_category: string | null;
      license_id: string | null;
      license_expires_at: Date | string | null;
      prod_cp_id: string | null;
      prod_cp_code: string | null;
      prod_cp_status: string | null;
      prod_cp_expires_at: Date | string | null;
      line_cp_id: string | null;
      line_cp_code: string | null;
      line_cp_status: string | null;
      line_cp_expires_at: Date | string | null;
    }>(
      `SELECT
         p.id,
         p.slug,
         p.name,
         p.status,
         p.is_active,
         c.slug AS category_slug,
         c.name AS category_name,
         p.outfit_slot,
         p.gender_affinity,
         p.gender,
         p.tryon_garment_category,
         p.license_id,
         p.license_expires_at,
         cp_prod.id AS prod_cp_id,
         cp_prod.code AS prod_cp_code,
         cp_prod.status AS prod_cp_status,
         cp_prod.ngay_het_han AS prod_cp_expires_at,
         cp_line.id AS line_cp_id,
         cp_line.code AS line_cp_code,
         cp_line.status AS line_cp_status,
         cp_line.ngay_het_han AS line_cp_expires_at
       FROM products p
       JOIN categories c ON c.id = p.category_id
       LEFT JOIN brand_product_lines bpl ON bpl.id = p.product_line_id
       LEFT JOIN copyrights cp_line ON cp_line.id = bpl.license_id
       LEFT JOIN copyrights cp_prod
         ON p.license_id IS NOT NULL
        AND (
          cp_prod.id::text = p.license_id
          OR UPPER(cp_prod.code) = UPPER(p.license_id)
        )
       WHERE p.id = ANY($1::uuid[])`,
      [uniqueProductIds],
    );
    for (const row of prodRes.rows) {
      productRowsMap.set(row.id, row);
    }
  }

  const nowMs = Date.now();
  const isExpiredTimestamp = (val: Date | string | null | undefined): boolean => {
    if (!val) return false;
    const ms = val instanceof Date ? val.getTime() : Date.parse(String(val));
    return Number.isFinite(ms) && ms <= nowMs;
  };

  const mainSlotsForGpu: GpuRenderSlotWithMeta[] = [];

  for (const pair of slotPairs) {
    const row = productRowsMap.get(pair.productId);
    if (!row || row.status !== 'PUBLISHED' || row.is_active === false) {
      throw new UnprocessableEntityException({
        code: 'PRESET_PRODUCT_NOT_PUBLISHED',
        message: row
          ? `Không thể xuất bản: sản phẩm "${row.name}" đang ở trạng thái ${row.status} (yêu cầu PUBLISHED).`
          : `Không thể xuất bản: sản phẩm "${pair.productId}" không tồn tại trong danh mục.`,
        details: {
          slot: pair.slot,
          productId: pair.productId,
          status: row?.status ?? 'MISSING',
          productName: row?.name ?? null,
        },
      });
    }

    const directExpired = isExpiredTimestamp(row.license_expires_at);
    const prodCpExpired =
      Boolean(row.prod_cp_id) &&
      (row.prod_cp_status === 'EXPIRED' ||
        row.prod_cp_status === 'REVOKED' ||
        isExpiredTimestamp(row.prod_cp_expires_at));
    const lineCpExpired =
      Boolean(row.line_cp_id) &&
      (row.line_cp_status === 'EXPIRED' ||
        row.line_cp_status === 'REVOKED' ||
        isExpiredTimestamp(row.line_cp_expires_at));

    if (directExpired || prodCpExpired || lineCpExpired) {
      throw new UnprocessableEntityException({
        code: 'LICENSE_EXPIRED_IN_PRESET',
        message: `Không thể xuất bản: sản phẩm "${row.name}" có bản quyền đã hết hạn hoặc bị thu hồi.`,
        details: {
          slot: pair.slot,
          productId: row.id,
          productName: row.name,
          licenseId: row.prod_cp_id ?? row.line_cp_id ?? row.license_id ?? null,
          licenseCode: row.prod_cp_code ?? row.line_cp_code ?? null,
          licenseExpiresAt:
            row.prod_cp_expires_at ??
            row.line_cp_expires_at ??
            row.license_expires_at ??
            null,
        },
      });
    }

    const affinity = resolveProductGenderAffinity(row);
    if (pair.slot === OutfitSlot.ACCESSORY) {
      if (
        affinity !== GenderAffinity.UNISEX &&
        affinity !== studioModel.gender
      ) {
        throw new UnprocessableEntityException({
          code: GpuRenderValidationErrorCode.MODEL_GARMENT_GENDER_MISMATCH,
          message: `Không thể xuất bản: phụ kiện "${row.name}" (${affinity}) trái giới tính với người mẫu ${studioModel.gender}.`,
          details: {
            offendingSlot: pair.slot,
            offendingProductId: row.id,
            studioModelGender: studioModel.gender,
            productGenderAffinity: affinity,
          },
        });
      }
    } else {
      mainSlotsForGpu.push({
        slot: pair.slot,
        productId: row.id,
        genderAffinity: affinity,
        title: row.name,
        garmentCategory: row.category_name,
      });
    }
  }

  const gpuValidation = validateModelComboForGpuRender({
    studioModelGender: studioModel.gender,
    slotsWithMeta: mainSlotsForGpu,
  });
  if (!gpuValidation.valid) {
    throw new UnprocessableEntityException({
      code: gpuValidation.code,
      message: gpuValidation.messageVi,
      details: {
        offendingSlot: gpuValidation.offendingSlot ?? null,
        offendingProductId: gpuValidation.offendingProductId ?? null,
        studioModelGender: studioModel.gender,
      },
    });
  }

  let effectiveHotspots: OutfitHotspotPinDto[] = Array.isArray(params.hotspots)
    ? [...params.hotspots]
    : [];
  if (effectiveHotspots.length === 0) {
    const hydratedMap = await hydrateModelStylingProductsByIds(
      db,
      uniqueProductIds,
      minioPublicBaseUrl,
    );
    effectiveHotspots = deriveDefaultOutfitHotspots({
      studioModel,
      slots,
      resolvedProducts: Array.from(hydratedMap.values()),
    });
  }

  return { hotspots: effectiveHotspots };
}

export async function listAdminCombosFromDb(params: {
  db: AtelierDbClient;
  models: readonly StudioModelDto[];
  minioPublicBaseUrl: string;
  filters?: {
    studioModelId?: string;
    renderSource?: string;
    isVerified?: boolean;
    sortBy?: string;
    page?: number;
    limit?: number;
  };
}): Promise<{
  combos: AdminHydratedModelOutfitComboDto[];
  items: AdminHydratedModelOutfitComboDto[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}> {
  const { db, models, minioPublicBaseUrl, filters = {} } = params;
  const modelsById = new Map(models.map((m) => [m.id, m]));

  const conditions: string[] = [];
  const sqlParams: unknown[] = [];

  if (filters.studioModelId?.trim()) {
    const resolvedModel = resolveStudioModelFromList(
      models,
      filters.studioModelId,
    );
    if (resolvedModel) {
      sqlParams.push(resolvedModel.id);
      conditions.push(`studio_model_id = $${sqlParams.length}::uuid`);
    } else if (isValidUuid(filters.studioModelId.trim())) {
      sqlParams.push(filters.studioModelId.trim());
      conditions.push(`studio_model_id = $${sqlParams.length}::uuid`);
    }
  }

  const normalizedSource = filters.renderSource?.trim().toUpperCase();
  if (normalizedSource && normalizedSource !== 'ALL') {
    sqlParams.push(normalizedSource);
    conditions.push(`render_source = $${sqlParams.length}`);
  }
  if (filters.isVerified !== undefined) {
    sqlParams.push(filters.isVerified);
    conditions.push(`is_verified = $${sqlParams.length}`);
  }

  const orderByClause =
    filters.sortBy?.trim().toLowerCase() === 'created_at_desc'
      ? 'ORDER BY created_at DESC, hit_count DESC'
      : 'ORDER BY hit_count DESC, updated_at DESC';

  const whereClause =
    conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const res = await db.query<ModelOutfitComboRow>(
    `SELECT *
     FROM model_outfit_combos
     ${whereClause}
     ${orderByClause}`,
    sqlParams,
  );

  const allCombos = res.rows.map((r) => mapComboRow(r, minioPublicBaseUrl));
  const page = Math.max(1, Math.trunc(filters.page ?? 1));
  const limit = Math.min(100, Math.max(1, Math.trunc(filters.limit ?? 50)));
  const offset = (page - 1) * limit;
  const pagedBase = allCombos.slice(offset, offset + limit);

  const productIds = new Set<string>();
  for (const combo of pagedBase) {
    if (combo.topProductId) productIds.add(combo.topProductId);
    if (combo.bottomProductId) productIds.add(combo.bottomProductId);
    if (combo.onePieceProductId) productIds.add(combo.onePieceProductId);
    if (combo.outerwearProductId) productIds.add(combo.outerwearProductId);
  }

  const hydratedProducts = await hydrateModelStylingProductsByIds(
    db,
    Array.from(productIds),
    minioPublicBaseUrl,
  );

  const paged: AdminHydratedModelOutfitComboDto[] = pagedBase.map((combo) => {
    const model = modelsById.get(combo.studioModelId) ?? null;
    const slotRefs: ReadonlyArray<[OutfitSlot, string | null]> = [
      [OutfitSlot.ONE_PIECE, combo.onePieceProductId],
      [OutfitSlot.TOP, combo.topProductId],
      [OutfitSlot.BOTTOM, combo.bottomProductId],
      [OutfitSlot.OUTERWEAR, combo.outerwearProductId],
    ];
    const productsSummary: AdminComboProductSummaryDto[] = [];
    const slotProductTitles: Partial<Record<OutfitSlot, string>> = {};
    for (const [slot, pid] of slotRefs) {
      if (!pid) continue;
      const prod = hydratedProducts.get(pid);
      if (prod) {
        productsSummary.push({
          slot,
          productId: prod.productId,
          title: prod.title,
          slug: prod.slug,
          imageUrl: prod.imageUrl ?? null,
        });
        slotProductTitles[slot] = prod.title;
      }
    }

    return {
      ...combo,
      studioModel: model
        ? {
            id: model.id,
            code: model.code,
            displayNameVi: model.displayNameVi,
            gender: model.gender,
            statsLabelVi: model.statsLabelVi,
          }
        : null,
      productsSummary,
      slotProductTitles,
    };
  });

  return {
    combos: paged,
    items: paged,
    total: allCombos.length,
    page,
    limit,
    totalPages: Math.max(1, Math.ceil(allCombos.length / limit)),
  };
}

export async function buildModelStylingRenderContext(params: {
  db: AtelierDbClient;
  query: ModelStylingRenderContextQueryInput;
  minioPublicBaseUrl: string;
  lookupExistingCombo: (
    comboHash: string,
  ) => Promise<{ hit: boolean; combo: ModelOutfitComboDto | null }>;
}): Promise<ModelStylingRenderContextResponseDto> {
  const { db, query, minioPublicBaseUrl, lookupExistingCombo } = params;
  const studioModelId = query.studioModelId?.trim();
  if (!studioModelId || !isValidUuid(studioModelId)) {
    throw new BadRequestException({
      code: ErrorCode.VALIDATION_ERROR,
      message: 'studioModelId là bắt buộc và phải là UUID hợp lệ.',
    });
  }

  const validateOptionalUuid = (
    val: string | null | undefined,
    fieldName: string,
  ): string | null => {
    const trimmed = val?.trim();
    if (!trimmed) return null;
    if (!isValidUuid(trimmed)) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: `${fieldName} phải là UUID hợp lệ.`,
      });
    }
    return trimmed;
  };

  const topProductId = validateOptionalUuid(query.topProductId, 'topProductId');
  const bottomProductId = validateOptionalUuid(
    query.bottomProductId,
    'bottomProductId',
  );
  const onePieceProductId = validateOptionalUuid(
    query.onePieceProductId,
    'onePieceProductId',
  );
  const outerwearProductId = validateOptionalUuid(
    query.outerwearProductId,
    'outerwearProductId',
  );
  const accessoryProductId = validateOptionalUuid(
    query.accessoryProductId,
    'accessoryProductId',
  );

  const modelRes = await db.query<StudioModelRow>(
    `SELECT * FROM studio_models WHERE id = $1::uuid LIMIT 1`,
    [studioModelId],
  );
  const modelRow = modelRes.rows[0];
  if (!modelRow) {
    throw new NotFoundException({
      code: ErrorCode.NOT_FOUND,
      message: `Không tìm thấy người mẫu studio "${studioModelId}".`,
    });
  }
  const studioModel = mapStudioModelRow(modelRow, minioPublicBaseUrl);

  const comboHash = computeModelComboHash({
    studioModelId: studioModel.id,
    topProductId,
    bottomProductId,
    onePieceProductId,
    outerwearProductId,
  });

  const requestedSlots: Array<{ slot: OutfitSlot; productId: string }> = [];
  if (topProductId) {
    requestedSlots.push({ slot: OutfitSlot.TOP, productId: topProductId });
  }
  if (bottomProductId) {
    requestedSlots.push({
      slot: OutfitSlot.BOTTOM,
      productId: bottomProductId,
    });
  }
  if (onePieceProductId) {
    requestedSlots.push({
      slot: OutfitSlot.ONE_PIECE,
      productId: onePieceProductId,
    });
  }
  if (outerwearProductId) {
    requestedSlots.push({
      slot: OutfitSlot.OUTERWEAR,
      productId: outerwearProductId,
    });
  }
  if (accessoryProductId) {
    requestedSlots.push({
      slot: OutfitSlot.ACCESSORY,
      productId: accessoryProductId,
    });
  }

  const uniqueProductIds = Array.from(
    new Set(requestedSlots.map((entry) => entry.productId)),
  );

  const [existingComboLookup, prodRowsRes, variantRowsRes, mediaRowsRes] =
    await Promise.all([
      lookupExistingCombo(comboHash),
      uniqueProductIds.length > 0
        ? db.query<{
            id: string;
            slug: string;
            name: string;
            category_slug: string;
            category_name: string;
            outfit_slot: string | null;
            gender_affinity: string | null;
            gender: string | null;
            tryon_garment_category: string | null;
            tryon_flat_asset_url: string | null;
            model_3d_url: string | null;
            accessory_cutout_url: string | null;
            physical_width_cm: number | string | null;
          }>(
            `SELECT
               p.id,
               p.slug,
               p.name,
               c.slug AS category_slug,
               c.name AS category_name,
               p.outfit_slot,
               p.gender_affinity,
               p.gender,
               p.tryon_garment_category,
               p.tryon_flat_asset_url,
               p.model_3d_url,
               p.accessory_cutout_url,
               p.physical_width_cm
             FROM products p
             JOIN categories c ON c.id = p.category_id
             WHERE p.id = ANY($1::uuid[])`,
            [uniqueProductIds],
          )
        : Promise.resolve({ rows: [] }),
      uniqueProductIds.length > 0
        ? db.query<{
            product_id: string;
            lookbook_main_url: string | null;
            tryon_flat_preview_url: string | null;
            studio_layer_url: string | null;
            rack_front_url: string | null;
          }>(
            `SELECT
               product_id,
               lookbook_main_url,
               tryon_flat_preview_url,
               studio_layer_url,
               rack_front_url
             FROM product_variants
             WHERE product_id = ANY($1::uuid[])
             ORDER BY id ASC`,
            [uniqueProductIds],
          )
        : Promise.resolve({ rows: [] }),
      uniqueProductIds.length > 0
        ? db.query<{
            product_id: string;
            media_type: string;
            url: string;
          }>(
            `SELECT
               product_id,
               media_type,
               url
             FROM product_media
             WHERE product_id = ANY($1::uuid[])
             ORDER BY sort_order ASC, created_at DESC`,
            [uniqueProductIds],
          )
        : Promise.resolve({ rows: [] }),
    ]);

  const productRowById = new Map(prodRowsRes.rows.map((r) => [r.id, r]));

  const variantAssetsByProduct = new Map<
    string,
    {
      lookbookMainUrl: string | null;
      tryonFlatPreviewUrl: string | null;
      studioLayerUrl: string | null;
      rackFrontUrl: string | null;
    }
  >();
  for (const v of variantRowsRes.rows) {
    let bucket = variantAssetsByProduct.get(v.product_id);
    if (!bucket) {
      bucket = {
        lookbookMainUrl: nonEmptyUrl(v.lookbook_main_url),
        tryonFlatPreviewUrl: nonEmptyUrl(v.tryon_flat_preview_url),
        studioLayerUrl: nonEmptyUrl(v.studio_layer_url),
        rackFrontUrl: nonEmptyUrl(v.rack_front_url),
      };
      variantAssetsByProduct.set(v.product_id, bucket);
    } else {
      bucket.lookbookMainUrl ??= nonEmptyUrl(v.lookbook_main_url);
      bucket.tryonFlatPreviewUrl ??= nonEmptyUrl(v.tryon_flat_preview_url);
      bucket.studioLayerUrl ??= nonEmptyUrl(v.studio_layer_url);
      bucket.rackFrontUrl ??= nonEmptyUrl(v.rack_front_url);
    }
  }

  const mediaByProduct = new Map<
    string,
    {
      flatLayUrl: string | null;
      productCleanUrl: string | null;
      lookbookUrl: string | null;
      anyUrl: string | null;
    }
  >();
  for (const m of mediaRowsRes.rows) {
    const url = nonEmptyUrl(m.url);
    if (!url) continue;
    let bucket = mediaByProduct.get(m.product_id);
    if (!bucket) {
      bucket = {
        flatLayUrl: null,
        productCleanUrl: null,
        lookbookUrl: null,
        anyUrl: url,
      };
      mediaByProduct.set(m.product_id, bucket);
    }
    const mediaType = m.media_type?.trim().toUpperCase() ?? '';
    if (
      mediaType === 'FLAT_LAY' ||
      mediaType === 'TRYON_FLAT' ||
      mediaType === 'FLAT'
    ) {
      bucket.flatLayUrl ??= url;
    } else if (
      mediaType === 'STUDIO_LAYER' ||
      mediaType === 'RACK_FRONT' ||
      mediaType === 'PRODUCT'
    ) {
      bucket.productCleanUrl ??= url;
    } else if (mediaType === 'LOOKBOOK') {
      bucket.lookbookUrl ??= url;
    }
  }

  const garments: ModelStylingRenderContextGarmentDto[] = [];
  let accessoryOverlay: AccessoryOverlayLayerDto | null = null;

  for (const entry of requestedSlots) {
    const pRow = productRowById.get(entry.productId);
    if (!pRow) {
      throw new NotFoundException({
        code: ErrorCode.NOT_FOUND,
        message: `Không tìm thấy sản phẩm "${entry.productId}".`,
      });
    }

    const vAssets = variantAssetsByProduct.get(pRow.id);
    const mAssets = mediaByProduct.get(pRow.id);
    const genderAffinity = resolveProductGenderAffinity(pRow);
    const accessoryCutoutUrl = normalizeModelStylingAssetUrl(
      nonEmptyUrl(pRow.accessory_cutout_url),
      {
        kind: 'accessory_cutout',
        slug: pRow.slug,
        gender: genderAffinity,
        minioPublicBaseUrl,
      },
    );
    const rawFlatLayImageUrl =
      nonEmptyUrl(pRow.tryon_flat_asset_url) ??
      vAssets?.tryonFlatPreviewUrl ??
      mAssets?.flatLayUrl ??
      vAssets?.studioLayerUrl ??
      vAssets?.rackFrontUrl ??
      mAssets?.productCleanUrl ??
      vAssets?.lookbookMainUrl ??
      mAssets?.lookbookUrl ??
      mAssets?.anyUrl ??
      accessoryCutoutUrl ??
      null;
    const flatLayImageUrl = rawFlatLayImageUrl
      ? normalizeModelStylingAssetUrl(rawFlatLayImageUrl, {
          kind: 'product_image',
          slug: pRow.slug,
          gender: genderAffinity,
          minioPublicBaseUrl,
        })
      : null;
    const rawImageUrl =
      vAssets?.lookbookMainUrl ??
      mAssets?.lookbookUrl ??
      mAssets?.anyUrl ??
      flatLayImageUrl ??
      null;
    const imageUrl = rawImageUrl
      ? normalizeModelStylingAssetUrl(rawImageUrl, {
          kind: 'product_image',
          slug: pRow.slug,
          gender: genderAffinity,
          minioPublicBaseUrl,
        })
      : null;
    const physicalWidthCm =
      pRow.physical_width_cm !== null && pRow.physical_width_cm !== undefined
        ? Number(pRow.physical_width_cm)
        : null;
    const garmentCategory = resolveRenderGarmentCategory(
      pRow.tryon_garment_category,
      entry.slot,
    );

    garments.push({
      slot: entry.slot,
      productId: pRow.id,
      title: pRow.name,
      garmentCategory,
      genderAffinity,
      flatLayImageUrl,
      imageUrl,
      accessoryCutoutUrl,
      model3dUrl: normalizePublicGlbStorageUrl(pRow.model_3d_url),
      physicalWidthCm,
    });

    if (entry.slot === OutfitSlot.ACCESSORY && accessoryCutoutUrl) {
      accessoryOverlay = buildAccessoryOverlayLayer({
        studioModel,
        accessoryProduct: {
          productId: pRow.id,
          title: pRow.name,
          garmentCategory: pRow.category_name,
          categoryName: pRow.category_name,
          categorySlug: pRow.category_slug,
          accessoryCutoutUrl,
          flatAssetUrl: null,
          imageUrl: null,
          physicalWidthCm,
        },
      });
    }
  }

  return {
    studioModel: {
      id: studioModel.id,
      code: studioModel.code,
      gender: studioModel.gender,
      displayNameVi: studioModel.displayNameVi,
      statsLabelVi: studioModel.statsLabelVi,
      baseFrontImageUrl: studioModel.baseFrontImageUrl,
      baseBackImageUrl: studioModel.baseBackImageUrl ?? null,
      segformerMaskUrl: studioModel.segformerMaskUrl ?? null,
      poseKeypoints: studioModel.poseKeypoints ?? null,
      foregroundHandMaskUrl: studioModel.foregroundHandMaskUrl ?? null,
      accessoryAnchors: studioModel.accessoryAnchors ?? null,
    },
    comboHash,
    existingCombo: existingComboLookup.combo,
    garments,
    accessoryOverlay,
  };
}

export async function upsertRenderedModelComboInDb(params: {
  db: AtelierDbClient;
  input: UpsertModelOutfitComboRequestDto;
  models: readonly StudioModelDto[];
  minioPublicBaseUrl: string;
  urlValidationOpts: ValidateStudioAssetUrlOptions;
}): Promise<{ combo: ModelOutfitComboDto }> {
  const { db, input, models, minioPublicBaseUrl, urlValidationOpts } = params;
  const studioModelKey = input.studioModelId?.trim();
  if (!studioModelKey) {
    throw new BadRequestException({
      code: ErrorCode.VALIDATION_ERROR,
      message: 'studioModelId là bắt buộc.',
    });
  }
  const frontImageUrl = input.frontImageUrl?.trim();
  if (!frontImageUrl) {
    throw new BadRequestException({
      code: ErrorCode.VALIDATION_ERROR,
      message: 'frontImageUrl là bắt buộc.',
    });
  }

  const validateOptionalUuid = (
    val: string | null | undefined,
    fieldName: string,
  ): string | null => {
    const trimmed = val?.trim();
    if (!trimmed) return null;
    if (!isValidUuid(trimmed)) {
      throw new BadRequestException({
        code: ErrorCode.VALIDATION_ERROR,
        message: `${fieldName} phải là UUID hợp lệ.`,
      });
    }
    return trimmed;
  };

  const topProductId = validateOptionalUuid(input.topProductId, 'topProductId');
  const bottomProductId = validateOptionalUuid(
    input.bottomProductId,
    'bottomProductId',
  );
  const onePieceProductId = validateOptionalUuid(
    input.onePieceProductId,
    'onePieceProductId',
  );
  const outerwearProductId = validateOptionalUuid(
    input.outerwearProductId,
    'outerwearProductId',
  );

  if (
    !hasMainGarmentInSlots({
      topProductId,
      bottomProductId,
      onePieceProductId,
      outerwearProductId,
    })
  ) {
    throw new BadRequestException({
      code: ErrorCode.VALIDATION_ERROR,
      message:
        'Cần ít nhất một sản phẩm trang phục chính (topProductId, bottomProductId, onePieceProductId hoặc outerwearProductId).',
    });
  }

  const studioModel = resolveStudioModelFromList(models, studioModelKey);
  if (!studioModel) {
    throw new NotFoundException({
      code: ErrorCode.NOT_FOUND,
      message: `Không tìm thấy người mẫu studio "${studioModelKey}".`,
    });
  }

  const canonicalHash = computeModelComboHash({
    studioModelId: studioModel.id,
    topProductId,
    bottomProductId,
    onePieceProductId,
    outerwearProductId,
  });

  if (input.comboHash && input.comboHash.toLowerCase() !== canonicalHash) {
    throw new BadRequestException({
      code: ErrorCode.VALIDATION_ERROR,
      message:
        'comboHash truyền lên không khớp với canonical hash của tổ hợp sản phẩm.',
    });
  }

  validatePublicStudioAssetUrl(
    frontImageUrl,
    'frontImageUrl',
    'INVALID_ASSET_URL',
    urlValidationOpts,
  );
  const validatedBackImageUrl = nonEmptyUrl(input.backImageUrl)
    ? validatePublicStudioAssetUrl(
        input.backImageUrl!,
        'backImageUrl',
        'INVALID_ASSET_URL',
        urlValidationOpts,
      )
    : null;

  let effectiveHotspots: OutfitHotspotPinDto[] = Array.isArray(input.hotspots)
    ? input.hotspots
    : [];
  if (effectiveHotspots.length === 0) {
    const mainProductIds = [
      topProductId,
      bottomProductId,
      onePieceProductId,
      outerwearProductId,
    ].filter((id): id is string => Boolean(id));
    const hydratedMap = await hydrateModelStylingProductsByIds(
      db,
      mainProductIds,
      minioPublicBaseUrl,
    );
    effectiveHotspots = deriveDefaultOutfitHotspots({
      studioModel,
      slots: {
        topProductId,
        bottomProductId,
        onePieceProductId,
        outerwearProductId,
      },
      resolvedProducts: Array.from(hydratedMap.values()),
    });
  }

  const id = input.id && isValidUuid(input.id) ? input.id : randomUUID();
  const renderSource =
    input.renderSource ?? ModelComboRenderSource.USER_ONDEMAND_CACHE;
  const isVerified =
    input.isVerified !== undefined ? Boolean(input.isVerified) : true;

  const res = await db.query<ModelOutfitComboRow>(
    `INSERT INTO model_outfit_combos (
       id, combo_hash, studio_model_id, top_product_id, bottom_product_id,
       one_piece_product_id, outerwear_product_id, front_image_url, back_image_url,
       hotspots_jsonb, render_source, hit_count, is_verified, created_at, updated_at
     ) VALUES (
       $1::uuid, $2, $3::uuid, $4::uuid, $5::uuid,
       $6::uuid, $7::uuid, $8, $9,
       $10::jsonb, $11, 0, $12, NOW(), NOW()
     )
     ON CONFLICT (combo_hash) DO UPDATE SET
       front_image_url = EXCLUDED.front_image_url,
       back_image_url = COALESCE(EXCLUDED.back_image_url, model_outfit_combos.back_image_url),
       hotspots_jsonb = EXCLUDED.hotspots_jsonb,
       render_source = EXCLUDED.render_source,
       is_verified = EXCLUDED.is_verified,
       updated_at = NOW()
     RETURNING *`,
    [
      id,
      canonicalHash,
      studioModel.id,
      topProductId,
      bottomProductId,
      onePieceProductId,
      outerwearProductId,
      frontImageUrl,
      validatedBackImageUrl,
      JSON.stringify(effectiveHotspots),
      renderSource,
      isVerified,
    ],
  );

  await syncPresetCoverFromRenderedCombo(
    db,
    studioModel.id,
    canonicalHash,
    frontImageUrl,
  );

  return { combo: mapComboRow(res.rows[0]!, minioPublicBaseUrl) };
}

export async function syncPresetCoverFromRenderedCombo(
  db: AtelierDbClient,
  studioModelId: string,
  comboHash: string,
  frontImageUrl: string,
): Promise<void> {
  if (!frontImageUrl.includes('atelier-assets/model-combos/')) {
    return;
  }
  await db.query(
    `UPDATE lookbook_presets
     SET front_image_url = $1,
         updated_at = NOW()
     WHERE studio_model_id = $2::uuid
       AND combo_hash = $3
       AND (
         front_image_url LIKE '/studio-looks/%'
         OR front_image_url LIKE '%atelier-assets/model-combos/%'
       )
       AND front_image_url IS DISTINCT FROM $1`,
    [frontImageUrl, studioModelId, comboHash],
  );
}
