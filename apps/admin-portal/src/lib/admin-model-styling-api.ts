import {
  GenderAffinity,
  LookbookPresetStatus,
  ModelComboRenderSource,
  OutfitSlot,
  ProductStatus,
  inferDefaultGenderAffinity,
  mapGarmentToOutfitSlot,
  type AccessoryAnchorsDto,
  type AccessoryOverlayLayerDto,
  type AdminPrebakeBatchDto,
  type AdminPrebakeMatrixRequestDto,
  type LookbookPresetDto,
  type ModelComboRenderJobDto,
  type ModelGender,
  type ModelOutfitComboDto,
  type OutfitHotspotPinDto,
  type OutfitOccasion,
  type RequestModelComboRenderDto,
  type StudioModelDto,
  type UpsertLookbookPresetRequestDto,
  type UpsertStudioModelRequestDto,
} from '@atelier/contracts';
import {
  adminFetch,
  buildQueryString,
  extractList,
  getBffBaseUrl,
  normalizeAdminMediaUrl,
  type ApiFetchResult,
} from './api-client';
import {
  asFiniteNumber as toFiniteNumber,
  asNullableStr as toNonEmptyString,
  asRecord,
} from './admin-format';

export type StudioAssetPurpose =
  | 'studio_model_front'
  | 'studio_model_back'
  | 'lookbook_preset_front'
  | 'lookbook_preset_back'
  | 'fabric_closeup'
  | 'accessory_cutout'
  | 'foreground_hand_mask';

export interface UploadedStudioAssetDto {
  assetId: string;
  bucket: string;
  objectKey: string;
  url: string;
  width?: number | null;
  height?: number | null;
  hasAlpha?: boolean | null;
  byteSize?: number | null;
  contentType?: string | null;
}

export interface PresetLowOrZeroStockWarning {
  slot: string;
  productId: string;
  title: string;
  availableQty: number;
}

export interface AdminLookbookPresetDto extends LookbookPresetDto {
  outfitGroupId?: string | null;
  lowOrZeroStockWarnings?: PresetLowOrZeroStockWarning[];
}

export interface AdminComboProductSummary {
  slot?: string;
  productId: string;
  title?: string | null;
  slug?: string | null;
  imageUrl?: string | null;
}

export interface AdminModelOutfitComboDto extends ModelOutfitComboDto {
  studioModel?: StudioModelDto | null;
  productsSummary?: AdminComboProductSummary[];
}

export interface StudioCatalogProductItem {
  id: string;
  slug: string;
  title: string;
  categorySlug: string;
  categoryName: string;
  outfitSlot: OutfitSlot;
  genderAffinity: GenderAffinity;
  status: ProductStatus;
  imageUrl: string | null;
  fabricCloseupUrl: string | null;
  fabricCompositionVi: string | null;
  accessoryCutoutUrl: string | null;
  physicalWidthCm: number | null;
  availableQty: number;
  inStock: boolean;
  licenseExpiresAt: string | null;
  isLicenseExpired: boolean;
  isTryonEnabled: boolean;
  priceVnd: number;
  defaultSkuId: string | null;
}

export interface PreviewStudioAccessoryPayload {
  accessoryProductId?: string;
  accessoryCutoutUrl?: string | null;
  physicalWidthCm?: number;
  title?: string;
  garmentCategory?: string;
  anchorOverrides?: AccessoryAnchorsDto | null;
  renderCompositeImage?: boolean;
  format?: 'webp' | 'png';
}

export interface StudioCompositePreviewDto {
  contentType: string;
  width: number;
  height: number;
  byteSize: number;
  handOcclusionApplied: boolean;
  imageBase64: string;
}

export interface PreviewStudioAccessoryResponse {
  studioModel: StudioModelDto;
  accessoryOverlay: AccessoryOverlayLayerDto;
  compositePreview?: StudioCompositePreviewDto | null;
}

export interface ListLookbookPresetsQuery {
  occasion?: OutfitOccasion | string;
  gender?: ModelGender | string;
  studioModelId?: string;
  status?: LookbookPresetStatus | string;
  search?: string;
  page?: number;
  limit?: number;
}

export interface UpsertLookbookPresetPayload
  extends UpsertLookbookPresetRequestDto {
  outfitGroupId?: string | null;
}

export interface PublishLookbookPresetResponse {
  preset: AdminLookbookPresetDto;
  lowOrZeroStockWarnings: PresetLowOrZeroStockWarning[];
}

export interface ListModelOutfitCombosQuery {
  studioModelId?: string;
  renderSource?: ModelComboRenderSource | 'ALL';
  isVerified?: boolean;
  sortBy?: 'hit_count_desc' | 'created_at_desc';
  page?: number;
  limit?: number;
}

export interface UpdateModelOutfitComboPayload {
  hotspots?: OutfitHotspotPinDto[];
  backImageUrl?: string | null;
  frontImageUrl?: string;
  isVerified?: boolean;
}

export interface PromoteComboToPresetPayload {
  titleVi: string;
  occasionTag: OutfitOccasion;
  occasion?: OutfitOccasion;
  slug?: string | null;
  subtitleVi?: string | null;
  descriptionVi?: string | null;
  stylistNoteVi?: string | null;
  outfitGroupId?: string | null;
  badgeVi?: string | null;
  publishImmediately?: boolean;
  isFeatured?: boolean;
  sortOrder?: number;
}

export interface UploadStudioAssetPayload {
  assetPurpose: StudioAssetPurpose;
  fileName?: string;
  imageBase64: string;
}

const ADMIN_MODEL_STYLING_PREFIX = '/api/v1/admin/model-styling';

function parseOutfitSlot(
  raw: unknown,
  fallbackCategory: string,
  fallbackTitle: string,
): OutfitSlot {
  if (typeof raw === 'string') {
    const upper = raw.trim().toUpperCase();
    if (
      upper === OutfitSlot.TOP ||
      upper === OutfitSlot.BOTTOM ||
      upper === OutfitSlot.ONE_PIECE ||
      upper === OutfitSlot.OUTERWEAR ||
      upper === OutfitSlot.FOOTWEAR ||
      upper === OutfitSlot.ACCESSORY
    ) {
      return upper;
    }
  }
  return mapGarmentToOutfitSlot(`${fallbackCategory} ${fallbackTitle}`);
}

function parseGenderAffinity(
  raw: unknown,
  rawGender: unknown,
  fallbackCategory: string,
  fallbackTitle: string,
): GenderAffinity {
  if (typeof raw === 'string') {
    const upper = raw.trim().toUpperCase();
    if (upper === GenderAffinity.UNISEX) {
      return GenderAffinity.UNISEX;
    }
    if (upper === GenderAffinity.MALE) {
      return GenderAffinity.MALE;
    }
  }
  return inferDefaultGenderAffinity({
    existingGender: typeof rawGender === 'string' ? rawGender : null,
    loaiTrangPhuc: fallbackCategory,
    title: fallbackTitle,
  });
}

function parseProductStatus(raw: unknown): ProductStatus {
  if (typeof raw === 'string') {
    const upper = raw.trim().toUpperCase();
    if (
      upper === ProductStatus.DRAFT ||
      upper === ProductStatus.PUBLISHED ||
      upper === ProductStatus.ARCHIVED
    ) {
      return upper;
    }
  }
  return ProductStatus.DRAFT;
}

export function resolveStudioAssetUrl(url: string | null | undefined): string {
  const trimmed = toNonEmptyString(url);
  if (!trimmed) return '';
  if (trimmed.startsWith('data:') || trimmed.startsWith('blob:')) {
    return trimmed;
  }
  if (
    trimmed.startsWith('http://') ||
    trimmed.startsWith('https://') ||
    trimmed.startsWith('/storage/') ||
    trimmed.startsWith('/studio-looks/') ||
    trimmed.startsWith('/campaigns/') ||
    trimmed.startsWith('/products/')
  ) {
    return normalizeAdminMediaUrl(trimmed) || trimmed;
  }
  if (
    trimmed.startsWith('/atelier-assets/') ||
    trimmed.startsWith('/atelier-public/') ||
    trimmed.startsWith('/atelier-garments/')
  ) {
    const minioBase = (
      process.env.NEXT_PUBLIC_MINIO_PUBLIC_URL || 'http://127.0.0.1:9000'
    ).replace(/\/+$/, '');
    return (
      normalizeAdminMediaUrl(`${minioBase}${trimmed}`) || `${minioBase}${trimmed}`
    );
  }
  if (trimmed.startsWith('/api/') || trimmed.startsWith('/bff/')) {
    return `${getBffBaseUrl()}${trimmed}`;
  }
  return trimmed;
}

function unwrapSingle<T>(
  data: unknown,
  keys: readonly string[],
): T | null {
  if (!data) return null;
  const rec = asRecord(data);
  if (rec) {
    for (const key of keys) {
      if (rec[key] !== undefined && rec[key] !== null) {
        return rec[key] as T;
      }
    }
  }
  return data as T;
}

// ============================================================================
// 1. Studio Models & Accessory Anchors
// ============================================================================

export async function listStudioModels(
  signal?: AbortSignal,
): Promise<ApiFetchResult<StudioModelDto[]>> {
  const res = await adminFetch<unknown>(
    `${ADMIN_MODEL_STYLING_PREFIX}/studio-models`,
    {
      method: 'GET',
      signal,
    },
  );
  if (!res.ok) {
    return { ...res, data: null };
  }
  const items = extractList<StudioModelDto>(res.data, [
    'studioModels',
    'models',
    'items',
  ]);
  return { ...res, data: items };
}

export async function createStudioModel(
  payload: UpsertStudioModelRequestDto,
): Promise<ApiFetchResult<StudioModelDto>> {
  const res = await adminFetch<unknown>(
    `${ADMIN_MODEL_STYLING_PREFIX}/studio-models`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
  );
  if (!res.ok) {
    return { ...res, data: null };
  }
  return {
    ...res,
    data: unwrapSingle<StudioModelDto>(res.data, ['studioModel', 'model']),
  };
}

export async function updateStudioModel(
  id: string,
  payload: Partial<UpsertStudioModelRequestDto>,
): Promise<ApiFetchResult<StudioModelDto>> {
  const res = await adminFetch<unknown>(
    `${ADMIN_MODEL_STYLING_PREFIX}/studio-models/${encodeURIComponent(id)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(payload),
    },
  );
  if (!res.ok) {
    return { ...res, data: null };
  }
  return {
    ...res,
    data: unwrapSingle<StudioModelDto>(res.data, ['studioModel', 'model']),
  };
}

export async function previewStudioAccessory(
  modelId: string,
  payload: PreviewStudioAccessoryPayload,
): Promise<ApiFetchResult<PreviewStudioAccessoryResponse>> {
  return adminFetch<PreviewStudioAccessoryResponse>(
    `${ADMIN_MODEL_STYLING_PREFIX}/studio-models/${encodeURIComponent(modelId)}/preview-accessory`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: 15_000,
    },
  );
}

// ============================================================================
// 2. Lookbook Presets CRUD + Publish Gate
// ============================================================================

export async function listLookbookPresets(
  query?: ListLookbookPresetsQuery,
  signal?: AbortSignal,
): Promise<ApiFetchResult<AdminLookbookPresetDto[]>> {
  const qs = query
    ? buildQueryString({
        occasion: query.occasion,
        gender: query.gender,
        studioModelId: query.studioModelId,
        status: query.status,
        search: query.search,
        page: query.page,
        limit: query.limit,
      })
    : '';
  const res = await adminFetch<unknown>(
    `${ADMIN_MODEL_STYLING_PREFIX}/presets${qs}`,
    {
      method: 'GET',
      signal,
    },
  );
  if (!res.ok) {
    return { ...res, data: null };
  }
  const items = extractList<AdminLookbookPresetDto>(res.data, [
    'presets',
    'items',
  ]);
  return { ...res, data: items };
}

export async function createLookbookPreset(
  payload: UpsertLookbookPresetPayload,
): Promise<ApiFetchResult<AdminLookbookPresetDto>> {
  const res = await adminFetch<unknown>(
    `${ADMIN_MODEL_STYLING_PREFIX}/presets`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
    },
  );
  if (!res.ok) {
    return { ...res, data: null };
  }
  return {
    ...res,
    data: unwrapSingle<AdminLookbookPresetDto>(res.data, ['preset']),
  };
}

export async function updateLookbookPreset(
  id: string,
  payload: Partial<UpsertLookbookPresetPayload>,
): Promise<ApiFetchResult<AdminLookbookPresetDto>> {
  const res = await adminFetch<unknown>(
    `${ADMIN_MODEL_STYLING_PREFIX}/presets/${encodeURIComponent(id)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(payload),
    },
  );
  if (!res.ok) {
    return { ...res, data: null };
  }
  return {
    ...res,
    data: unwrapSingle<AdminLookbookPresetDto>(res.data, ['preset']),
  };
}

export async function deleteLookbookPreset(
  id: string,
): Promise<ApiFetchResult<{ deleted: boolean; id: string }>> {
  return adminFetch<{ deleted: boolean; id: string }>(
    `${ADMIN_MODEL_STYLING_PREFIX}/presets/${encodeURIComponent(id)}`,
    {
      method: 'DELETE',
    },
  );
}

export async function publishLookbookPreset(
  id: string,
): Promise<ApiFetchResult<PublishLookbookPresetResponse>> {
  const res = await adminFetch<unknown>(
    `${ADMIN_MODEL_STYLING_PREFIX}/presets/${encodeURIComponent(id)}/publish`,
    {
      method: 'POST',
      body: JSON.stringify({}),
    },
  );
  if (!res.ok) {
    return { ...res, data: null };
  }
  const rec = asRecord(res.data);
  const preset = unwrapSingle<AdminLookbookPresetDto>(res.data, ['preset']);
  if (!preset) {
    return { ...res, data: null };
  }
  const warningsRaw =
    (Array.isArray(rec?.lowOrZeroStockWarnings)
      ? rec.lowOrZeroStockWarnings
      : preset.lowOrZeroStockWarnings) ?? [];
  return {
    ...res,
    data: {
      preset,
      lowOrZeroStockWarnings: warningsRaw as PresetLowOrZeroStockWarning[],
    },
  };
}

export async function unpublishLookbookPreset(
  id: string,
): Promise<ApiFetchResult<AdminLookbookPresetDto>> {
  const res = await adminFetch<unknown>(
    `${ADMIN_MODEL_STYLING_PREFIX}/presets/${encodeURIComponent(id)}/unpublish`,
    {
      method: 'POST',
      body: JSON.stringify({}),
    },
  );
  if (!res.ok) {
    return { ...res, data: null };
  }
  return {
    ...res,
    data: unwrapSingle<AdminLookbookPresetDto>(res.data, ['preset']),
  };
}

// ============================================================================
// 3. Model Outfit Combos Cache & Promote to Preset
// ============================================================================

export async function listModelOutfitCombos(
  query?: ListModelOutfitCombosQuery,
  signal?: AbortSignal,
): Promise<ApiFetchResult<AdminModelOutfitComboDto[]>> {
  const qs = query
    ? buildQueryString({
        studioModelId: query.studioModelId,
        renderSource:
          query.renderSource && query.renderSource !== 'ALL'
            ? query.renderSource
            : undefined,
        isVerified: query.isVerified,
        sortBy: query.sortBy,
        page: query.page,
        limit: query.limit,
      })
    : '';
  const res = await adminFetch<unknown>(
    `${ADMIN_MODEL_STYLING_PREFIX}/combos${qs}`,
    {
      method: 'GET',
      signal,
    },
  );
  if (!res.ok) {
    return { ...res, data: null };
  }
  const items = extractList<AdminModelOutfitComboDto>(res.data, [
    'combos',
    'items',
  ]);
  return { ...res, data: items };
}

export async function updateModelOutfitCombo(
  id: string,
  payload: UpdateModelOutfitComboPayload,
): Promise<ApiFetchResult<AdminModelOutfitComboDto>> {
  const res = await adminFetch<unknown>(
    `${ADMIN_MODEL_STYLING_PREFIX}/combos/${encodeURIComponent(id)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(payload),
    },
  );
  if (!res.ok) {
    return { ...res, data: null };
  }
  return {
    ...res,
    data: unwrapSingle<AdminModelOutfitComboDto>(res.data, ['combo']),
  };
}

export async function promoteComboToPreset(
  comboId: string,
  payload: PromoteComboToPresetPayload,
): Promise<ApiFetchResult<AdminLookbookPresetDto>> {
  const res = await adminFetch<unknown>(
    `${ADMIN_MODEL_STYLING_PREFIX}/combos/${encodeURIComponent(comboId)}/promote-to-preset`,
    {
      method: 'POST',
      body: JSON.stringify({
        ...payload,
        occasion: payload.occasion ?? payload.occasionTag,
      }),
    },
  );
  if (!res.ok) {
    return { ...res, data: null };
  }
  return {
    ...res,
    data: unwrapSingle<AdminLookbookPresetDto>(res.data, ['preset']),
  };
}

// ============================================================================
// 4. Admin Render Preview (P3) & Pre-bake Matrix Batches
// ============================================================================

export async function triggerAdminRenderPreview(
  payload: RequestModelComboRenderDto,
): Promise<ApiFetchResult<ModelComboRenderJobDto>> {
  const res = await adminFetch<unknown>(
    `${ADMIN_MODEL_STYLING_PREFIX}/render-preview`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: 25_000,
    },
  );
  if (!res.ok) {
    return { ...res, data: null };
  }
  return {
    ...res,
    data: unwrapSingle<ModelComboRenderJobDto>(res.data, ['job', 'renderJob']),
  };
}

export async function createPrebakeBatch(
  payload: AdminPrebakeMatrixRequestDto,
): Promise<ApiFetchResult<AdminPrebakeBatchDto>> {
  const res = await adminFetch<unknown>(
    `${ADMIN_MODEL_STYLING_PREFIX}/prebake-batches`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: 20_000,
    },
  );
  if (!res.ok) {
    return { ...res, data: null };
  }
  return {
    ...res,
    data: unwrapSingle<AdminPrebakeBatchDto>(res.data, ['batch']),
  };
}

export async function getPrebakeBatch(
  batchId: string,
  signal?: AbortSignal,
): Promise<ApiFetchResult<AdminPrebakeBatchDto>> {
  const res = await adminFetch<unknown>(
    `${ADMIN_MODEL_STYLING_PREFIX}/prebake-batches/${encodeURIComponent(batchId)}`,
    {
      method: 'GET',
      signal,
      timeoutMs: 12_000,
    },
  );
  if (!res.ok) {
    return { ...res, data: null };
  }
  return {
    ...res,
    data: unwrapSingle<AdminPrebakeBatchDto>(res.data, ['batch']),
  };
}

// ============================================================================
// 5. Studio Asset Upload (-> MinIO atelier-assets)
// ============================================================================

export async function uploadStudioAsset(
  payload: UploadStudioAssetPayload,
): Promise<ApiFetchResult<UploadedStudioAssetDto>> {
  const res = await adminFetch<unknown>(
    `${ADMIN_MODEL_STYLING_PREFIX}/assets/upload`,
    {
      method: 'POST',
      body: JSON.stringify(payload),
      timeoutMs: 35_000,
    },
  );
  if (!res.ok) {
    return { ...res, data: null };
  }
  return {
    ...res,
    data: unwrapSingle<UploadedStudioAssetDto>(res.data, ['asset', 'upload']),
  };
}

// ============================================================================
// 6. Catalog Products Normalized for Model Styling Pickers
// ============================================================================

function normalizeCatalogProductForStyling(
  raw: unknown,
): StudioCatalogProductItem | null {
  const rec = asRecord(raw);
  if (!rec) return null;

  const id = toNonEmptyString(rec.id ?? rec.productId);
  if (!id) return null;

  const title =
    toNonEmptyString(rec.title ?? rec.name) ?? `Sản phẩm #${id.slice(0, 8)}`;
  const slug = toNonEmptyString(rec.slug) ?? id;
  const categoryObj = asRecord(rec.category);
  const categorySlug =
    toNonEmptyString(rec.categorySlug ?? categoryObj?.slug) ?? 'khac';
  const categoryName =
    toNonEmptyString(rec.categoryName ?? categoryObj?.name) ?? categorySlug;

  const outfitSlot = parseOutfitSlot(
    rec.outfitSlot ?? rec.outfit_slot ?? rec.tryonGarmentCategory,
    `${categoryName} ${categorySlug}`,
    title,
  );
  const genderAffinity = parseGenderAffinity(
    rec.genderAffinity ?? rec.gender_affinity,
    rec.gender,
    `${categoryName} ${categorySlug}`,
    title,
  );
  const status = parseProductStatus(rec.status);

  const rawImages = Array.isArray(rec.images) ? rec.images : [];
  const firstImgObj = asRecord(rawImages[0]);
  const primaryImgFromList =
    typeof rawImages[0] === 'string'
      ? toNonEmptyString(rawImages[0])
      : toNonEmptyString(firstImgObj?.url ?? firstImgObj?.imageUrl);

  const rawVariants = Array.isArray(rec.variants) ? rec.variants : [];
  const firstVariantObj = asRecord(rawVariants[0]);
  const primaryVariantImg = toNonEmptyString(
    firstVariantObj?.lookbookMainUrl ??
      firstVariantObj?.rackImageUrl ??
      firstVariantObj?.tryonFlatPreviewUrl,
  );

  const rawImageUrl =
    toNonEmptyString(
      rec.imageUrl ??
        rec.heroImageUrl ??
        rec.lookbookUrl ??
        rec.thumbnailUrl ??
        rec.flatAssetUrl,
    ) ??
    primaryImgFromList ??
    primaryVariantImg;
  const imageUrl = rawImageUrl ? resolveStudioAssetUrl(rawImageUrl) || rawImageUrl : null;

  const rawFabricUrl = toNonEmptyString(
    rec.fabricCloseupUrl ?? rec.fabric_closeup_url,
  );
  const fabricCloseupUrl = rawFabricUrl
    ? resolveStudioAssetUrl(rawFabricUrl) || rawFabricUrl
    : null;
  const fabricCompositionVi = toNonEmptyString(
    rec.fabricCompositionVi ??
      rec.fabric_composition_vi ??
      rec.fabricComposition,
  );
  const rawCutoutUrl = toNonEmptyString(
    rec.accessoryCutoutUrl ?? rec.accessory_cutout_url ?? rec.flatAssetUrl,
  );
  const accessoryCutoutUrl = rawCutoutUrl
    ? resolveStudioAssetUrl(rawCutoutUrl) || rawCutoutUrl
    : null;
  const physicalWidthCm = toFiniteNumber(
    rec.physicalWidthCm ?? rec.physical_width_cm,
  );

  // Compute availableQty across nested variants/skus or top-level summary
  let availableQty = 0;
  let defaultSkuId: string | null = toNonEmptyString(rec.defaultSkuId);
  let minPriceVnd =
    toFiniteNumber(
      rec.salePriceVnd ?? rec.minPriceVnd ?? rec.basePriceVnd ?? rec.priceVnd,
    ) ?? 0;

  const directQty = toFiniteNumber(rec.availableQty ?? rec.totalAvailableQty);
  if (directQty !== null) {
    availableQty = Math.max(0, Math.round(directQty));
  } else {
    const skuList: Record<string, unknown>[] = [];
    if (Array.isArray(rec.skus)) {
      for (const s of rec.skus) {
        const sr = asRecord(s);
        if (sr) skuList.push(sr);
      }
    }
    if (Array.isArray(rec.variants)) {
      for (const v of rec.variants) {
        const vr = asRecord(v);
        if (!vr) continue;
        if (Array.isArray(vr.skus)) {
          for (const s of vr.skus) {
            const sr = asRecord(s);
            if (sr) skuList.push(sr);
          }
        } else {
          skuList.push(vr);
        }
      }
    }

    if (skuList.length > 0) {
      let sumQty = 0;
      for (const sku of skuList) {
        const sid = toNonEmptyString(sku.skuId ?? sku.id);
        if (!defaultSkuId && sid) defaultSkuId = sid;
        const qty =
          toFiniteNumber(
            sku.availableQty ?? sku.available ?? sku.stockQty ?? sku.quantity,
          ) ?? 0;
        sumQty += Math.max(0, Math.round(qty));
        const price = toFiniteNumber(
          sku.salePriceVnd ?? sku.priceVnd ?? sku.basePriceVnd,
        );
        if (price !== null && price > 0 && (minPriceVnd === 0 || price < minPriceVnd)) {
          minPriceVnd = Math.round(price);
        }
      }
      availableQty = sumQty;
    } else if (rec.inStock === true || rec.stockStatus === 'IN_STOCK') {
      availableQty = 1;
    }
  }

  const licenseExpiresAt = toNonEmptyString(
    rec.licenseExpiresAt ?? rec.license_expires_at,
  );
  let isLicenseExpired = false;
  if (licenseExpiresAt) {
    const parsedTime = Date.parse(licenseExpiresAt);
    if (Number.isFinite(parsedTime) && parsedTime < Date.now()) {
      isLicenseExpired = true;
    }
  }

  return {
    id,
    slug,
    title,
    categorySlug,
    categoryName,
    outfitSlot,
    genderAffinity,
    status,
    imageUrl,
    fabricCloseupUrl,
    fabricCompositionVi,
    accessoryCutoutUrl,
    physicalWidthCm,
    availableQty,
    inStock: availableQty > 0,
    licenseExpiresAt,
    isLicenseExpired,
    isTryonEnabled:
      typeof rec.isTryonEnabled === 'boolean'
        ? rec.isTryonEnabled
        : typeof rec.choPhepThuDo === 'boolean'
          ? rec.choPhepThuDo
          : true,
    priceVnd: Math.max(0, Math.round(minPriceVnd)),
    defaultSkuId,
  };
}

export async function listCatalogProductsForStyling(
  signal?: AbortSignal,
): Promise<ApiFetchResult<StudioCatalogProductItem[]>> {
  const res = await adminFetch<unknown>(
    '/api/v1/admin/products?page=1&limit=200&pageSize=200',
    {
      method: 'GET',
      signal,
    },
  );
  if (!res.ok) {
    return { ...res, data: null };
  }
  const rawItems = extractList<unknown>(res.data, ['items', 'products']);
  const normalized: StudioCatalogProductItem[] = [];
  for (const item of rawItems) {
    const parsed = normalizeCatalogProductForStyling(item);
    if (parsed) normalized.push(parsed);
  }
  return { ...res, data: normalized };
}
