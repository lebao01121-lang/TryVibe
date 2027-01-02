import {
  AccessoryAnchorZone,
  GenderAffinity,
  GpuRenderValidationErrorCode,
  OutfitSlot,
  YAME_DESIGN_LINES,
  foldVietnamese,
  inferAccessoryAnchorZone,
  inferDefaultGenderAffinity,
  mapGarmentToOutfitSlot,
  resolveCanonicalYaMeLineSlug,
  type BrandProductLineDto,
  type CategoryDto,
  type MediaAssetDto,
  type ProductSpuDto,
} from '@atelier/contracts';

export interface ProductStylingMetaFields {
  outfitSlot?: OutfitSlot | null;
  genderAffinity?: GenderAffinity | null;
  fabricCloseupUrl?: string | null;
  fabricCompositionVi?: string | null;
  accessoryCutoutUrl?: string | null;
  physicalWidthCm?: number | null;
}

export type CatalogProductWithStylingMeta = ProductSpuDto &
  ProductStylingMetaFields;

export interface SuggestProductStylingMetaInput {
  categoryId?: string | null;
  categorySlug?: string | null;
  categoryName?: string | null;
  productName?: string | null;
  existingGender?: string | null;
}

export interface SuggestedProductStylingMeta {
  outfitSlot: OutfitSlot;
  genderAffinity: GenderAffinity;
  suggestedPhysicalWidthCm: number | null;
}

export interface OutfitSlotBadgeInfo {
  slot: OutfitSlot | null;
  labelVi: string;
  toneCls: string;
  isConfigured: boolean;
}

export interface GenderAffinityBadgeInfo {
  genderAffinity: GenderAffinity | null;
  labelVi: string;
  optionLabelVi: string;
  toneCls: string;
  isConfigured: boolean;
}

export interface MediaLockReferenceItem {
  entityType: 'STUDIO_MODEL' | 'LOOKBOOK_PRESET' | 'PRODUCT' | string;
  entityTypeLabelVi: string;
  entityId: string;
  labelVi: string;
  field: string | null;
  fieldLabelVi: string | null;
}

export interface MediaReferenceLockErrorInfo {
  code: 'MEDIA_ASSET_IN_USE';
  titleVi: string;
  summaryVi: string;
  guidanceVi: string;
  references: MediaLockReferenceItem[];
  assetId: string | null;
  objectKey: string | null;
}

export interface ApiErrorLike {
  code?: string;
  message?: string;
  details?: unknown;
}

export const OUTFIT_SLOT_SELECT_OPTIONS: ReadonlyArray<{
  value: OutfitSlot;
  labelVi: string;
  hintVi: string;
}> = [
  {
    value: OutfitSlot.TOP,
    labelVi: 'Áo Nam',
    hintVi: 'Áo thun cổ tròn, polo, henley, ba lỗ, sơ mi nam',
  },
  {
    value: OutfitSlot.BOTTOM,
    labelVi: 'Quần Nam',
    hintVi: 'Quần jeans, quần tây, quần dài kaki, quần short',
  },
  {
    value: OutfitSlot.ONE_PIECE,
    labelVi: 'Bộ phối / Set Nam',
    hintVi: 'Set thể thao nam, bộ đồ phối sẵn đồng bộ',
  },
  {
    value: OutfitSlot.OUTERWEAR,
    labelVi: 'Áo khoác Nam',
    hintVi: 'Áo khoác gió, bomber, blazer, cardigan nam',
  },
  {
    value: OutfitSlot.FOOTWEAR,
    labelVi: 'Giày & Dép Nam',
    hintVi: 'Giày lười da, giày thể thao 39–45, dép nam 40-41..44-45',
  },
  {
    value: OutfitSlot.ACCESSORY,
    labelVi: 'Phụ kiện Nam',
    hintVi: 'Balo, túi đeo chéo, ví da, thắt lưng da, nón',
  },
];

export const GENDER_AFFINITY_SELECT_OPTIONS: ReadonlyArray<{
  value: GenderAffinity;
  shortLabelVi: string;
  optionLabelVi: string;
}> = [
  {
    value: GenderAffinity.MALE,
    shortLabelVi: '♂ Nam',
    optionLabelVi: 'Người mẫu Nam',
  },
  {
    value: GenderAffinity.UNISEX,
    shortLabelVi: '⚥ Unisex',
    optionLabelVi: 'Phi giới tính (Unisex)',
  },
];

const EXPLICIT_TOP_NAME_KEYWORDS: readonly string[] = [
  'so mi',
  'somi',
  'ao thun',
  'ao phong',
  'ao ba lo',
  'polo',
  'henley',
  'ao len',
  'shirt',
  't shirt',
  'tshirt',
  'sweater',
  'knit',
  'pullover',
  'hoodie',
  'sweatshirt',
  'tank top',
  'tee',
  'dress shirt',
];

const SCARF_KEYWORDS: readonly string[] = [
  'khan',
  'khan choang',
  'scarf',
];

const CLUTCH_WALLET_KEYWORDS: readonly string[] = [
  'vi cam tay',
  'vi da',
  'vi tien',
  'vi',
  'clutch',
  'wallet',
  'purse',
  'mini bag',
];

const MEDIA_LOCK_ENTITY_LABELS_VI: Readonly<Record<string, string>> = {
  STUDIO_MODEL: 'Hồ sơ Người mẫu',
  LOOKBOOK_PRESET: 'Bộ Lookbook đang xuất bản (PUBLISHED)',
  PRODUCT: 'Sản phẩm đang mở bán',
};

const MEDIA_LOCK_FIELD_LABELS_VI: Readonly<Record<string, string>> = {
  base_front_image_url: 'Ảnh mặt trước người mẫu',
  baseFrontImageUrl: 'Ảnh mặt trước người mẫu',
  base_back_image_url: 'Ảnh mặt sau người mẫu',
  baseBackImageUrl: 'Ảnh mặt sau người mẫu',
  segformer_mask_url: 'Mask phân tách cơ thể',
  segformerMaskUrl: 'Mask phân tách cơ thể',
  foreground_hand_mask_url: 'Mask bàn tay tiền cảnh',
  foregroundHandMaskUrl: 'Mask bàn tay tiền cảnh',
  front_image_url: 'Ảnh Lookbook mặt trước',
  frontImageUrl: 'Ảnh Lookbook mặt trước',
  hero_image_url: 'Ảnh Lookbook mặt trước',
  heroImageUrl: 'Ảnh Lookbook mặt trước',
  back_image_url: 'Ảnh Lookbook mặt sau',
  backImageUrl: 'Ảnh Lookbook mặt sau',
  fabric_closeup_url: 'Ảnh cận cảnh thớ vải (Soi vải)',
  fabricCloseupUrl: 'Ảnh cận cảnh thớ vải (Soi vải)',
  accessory_cutout_url: 'Ảnh phụ kiện tách nền',
  accessoryCutoutUrl: 'Ảnh phụ kiện tách nền',
};

function normalizeViText(raw: string | null | undefined): string {
  if (!raw) return '';
  return foldVietnamese(raw)
    .replace(/[_-]+/g, ' ')
    .replace(/[^a-z0-9'\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesAnyKeyword(
  normalized: string,
  keywords: readonly string[],
): boolean {
  if (!normalized) return false;
  return keywords.some((kw) =>
    new RegExp(`(?:^|\\s)${escapeRegExp(kw)}(?:\\s|$)`).test(normalized),
  );
}

function nonEmptyTrimmed(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isValidOutfitSlot(value: unknown): value is OutfitSlot {
  return (
    value === OutfitSlot.TOP ||
    value === OutfitSlot.BOTTOM ||
    value === OutfitSlot.ONE_PIECE ||
    value === OutfitSlot.OUTERWEAR ||
    value === OutfitSlot.FOOTWEAR ||
    value === OutfitSlot.ACCESSORY
  );
}

function resolveSuggestedAccessoryWidthCm(
  input: SuggestProductStylingMetaInput,
): number {
  const anchorZone = inferAccessoryAnchorZone({
    title: input.productName ?? undefined,
    categoryName: input.categoryName ?? undefined,
    categorySlug: input.categorySlug ?? undefined,
    garmentCategory: input.categoryId ?? undefined,
  });

  const normalized = normalizeViText(
    [
      input.categoryName ?? '',
      input.categorySlug ?? '',
      input.categoryId ?? '',
      input.productName ?? '',
    ]
      .filter(Boolean)
      .join(' '),
  );

  if (anchorZone === AccessoryAnchorZone.WAIST) {
    return 32;
  }
  if (anchorZone === AccessoryAnchorZone.FEET) {
    return 25;
  }
  if (anchorZone === AccessoryAnchorZone.SHOULDER) {
    return matchesAnyKeyword(normalized, SCARF_KEYWORDS) ? 30 : 28;
  }
  if (matchesAnyKeyword(normalized, CLUTCH_WALLET_KEYWORDS)) {
    return 24;
  }
  return 28;
}

/**
 * Pure smart suggestion for Admin product styling metadata (`outfitSlot`, `genderAffinity`,
 * and `suggestedPhysicalWidthCm` when `outfitSlot === 'ACCESSORY'`).
 * Delegates canonical garment/gender classification to `@atelier/contracts`.
 */
function inferMensExplicitOutfitSlot(raw: string): OutfitSlot | null {
  const lower = raw.toLowerCase();
  if (/(giày|giay|dép|dep|loafer|sneaker|sandal|shoe)/.test(lower)) return OutfitSlot.FOOTWEAR;
  if (/(balo|túi|vi-da|ví da|ví cầm|thắt lưng|that-lung|nón|tất|vớ|boxer|nước hoa|nuoc-hoa|perfume|edp|wallet|belt|backpack|cap)/.test(lower)) return OutfitSlot.ACCESSORY;
  if (/(áo khoác|ao-khoac|blazer|bomber|cardigan|jacket|trench|coat)/.test(lower)) return OutfitSlot.OUTERWEAR;
  if (/(quần|quan-|jeans|denim|trouser|chino|short|culotte|pant)/.test(lower)) return OutfitSlot.BOTTOM;
  if (/(set bộ|bộ phối|jumpsuit)/.test(lower)) return OutfitSlot.ONE_PIECE;
  if (/(áo thun|ao-thun|áo sơ mi|ao-so-mi|sơ mi|polo|henley|tank top|áo len|hoodie|sweater)/.test(lower)) return OutfitSlot.TOP;
  return null;
}

export function suggestProductStylingMeta(
  input: SuggestProductStylingMetaInput,
): SuggestedProductStylingMeta {
  const categoryContext = [
    input.categoryName,
    input.categorySlug,
    input.categoryId,
  ]
    .map(nonEmptyTrimmed)
    .filter((s): s is string => Boolean(s))
    .join(' ');
  const nameContext = nonEmptyTrimmed(input.productName) ?? '';
  const combinedContext = [categoryContext, nameContext]
    .filter(Boolean)
    .join(' ');

  let outfitSlot: OutfitSlot;
  const explicitMensSlot =
    inferMensExplicitOutfitSlot(nameContext) ??
    inferMensExplicitOutfitSlot(combinedContext);
  if (explicitMensSlot) {
    outfitSlot = explicitMensSlot;
  } else if (nameContext) {
    const slotFromName = mapGarmentToOutfitSlot(nameContext);
    const normalizedName = normalizeViText(nameContext);
    const nameHasExplicitTop = matchesAnyKeyword(
      normalizedName,
      EXPLICIT_TOP_NAME_KEYWORDS,
    );
    if (slotFromName !== OutfitSlot.TOP || nameHasExplicitTop) {
      outfitSlot = slotFromName;
    } else {
      outfitSlot = mapGarmentToOutfitSlot(combinedContext || nameContext);
    }
  } else {
    outfitSlot = mapGarmentToOutfitSlot(categoryContext);
  }

  const rawAffinity = inferDefaultGenderAffinity({
    loaiTrangPhuc: categoryContext || undefined,
    title: nameContext || undefined,
    existingGender: input.existingGender ?? undefined,
  });
  const genderAffinity =
    rawAffinity === GenderAffinity.UNISEX
      ? GenderAffinity.UNISEX
      : GenderAffinity.MALE;

  const suggestedPhysicalWidthCm =
    outfitSlot === OutfitSlot.ACCESSORY || outfitSlot === OutfitSlot.FOOTWEAR
      ? resolveSuggestedAccessoryWidthCm(input)
      : null;

  return {
    outfitSlot,
    genderAffinity,
    suggestedPhysicalWidthCm,
  };
}

/**
 * Returns localized Vietnamese reasons explaining which styling/fabric fields are missing.
 */
export function getProductMissingStylingReasonsVi(
  product: ProductStylingMetaFields | null | undefined,
): string[] {
  if (!product) return ['Chưa cấu hình phối đồ'];
  const reasons: string[] = [];

  if (!isValidOutfitSlot(product.outfitSlot)) {
    reasons.push('Thiếu vị trí trang phục trên mẫu');
  }

  if (!nonEmptyTrimmed(product.fabricCloseupUrl)) {
    reasons.push('Thiếu ảnh Soi vải cận cảnh');
  }

  if (
    product.outfitSlot === OutfitSlot.ACCESSORY ||
    product.outfitSlot === OutfitSlot.FOOTWEAR
  ) {
    if (!nonEmptyTrimmed(product.accessoryCutoutUrl)) {
      reasons.push('Thiếu ảnh phụ kiện tách nền (PNG/WebP alpha)');
    }
    const widthCm = product.physicalWidthCm;
    if (
      typeof widthCm !== 'number' ||
      !Number.isFinite(widthCm) ||
      widthCm <= 0 ||
      widthCm > 200
    ) {
      reasons.push('Thiếu chiều rộng thực tế (cm)');
    }
  }

  return reasons;
}

/**
 * Determines whether a product is missing required Model Styling / Fabric Macro metadata:
 * - Missing `outfitSlot`
 * - Missing `fabricCloseupUrl`
 * - `ACCESSORY` missing `accessoryCutoutUrl` or valid positive `physicalWidthCm`
 */
export function isProductMissingStylingOrFabric(
  product: ProductStylingMetaFields | null | undefined,
): boolean {
  return getProductMissingStylingReasonsVi(product).length > 0;
}

export function getOutfitSlotBadgeVi(
  slot: OutfitSlot | string | null | undefined,
): OutfitSlotBadgeInfo {
  switch (slot) {
    case OutfitSlot.TOP:
      return {
        slot: OutfitSlot.TOP,
        labelVi: 'Áo Nam',
        toneCls:
          'border-sky-300/70 bg-sky-50 text-sky-900 dark:border-sky-400/40 dark:bg-sky-950/50 dark:text-sky-200',
        isConfigured: true,
      };
    case OutfitSlot.BOTTOM:
      return {
        slot: OutfitSlot.BOTTOM,
        labelVi: 'Quần Nam',
        toneCls:
          'border-indigo-300/70 bg-indigo-50 text-indigo-900 dark:border-indigo-400/40 dark:bg-indigo-950/50 dark:text-indigo-200',
        isConfigured: true,
      };
    case OutfitSlot.ONE_PIECE:
      return {
        slot: OutfitSlot.ONE_PIECE,
        labelVi: 'Bộ phối Nam',
        toneCls:
          'border-emerald-300/70 bg-emerald-50 text-emerald-900 dark:border-emerald-400/40 dark:bg-emerald-950/50 dark:text-emerald-200',
        isConfigured: true,
      };
    case OutfitSlot.OUTERWEAR:
      return {
        slot: OutfitSlot.OUTERWEAR,
        labelVi: 'Áo khoác Nam',
        toneCls:
          'border-amber-400/60 bg-amber-50 text-amber-900 dark:border-amber-400/40 dark:bg-amber-950/50 dark:text-amber-200',
        isConfigured: true,
      };
    case OutfitSlot.FOOTWEAR:
      return {
        slot: OutfitSlot.FOOTWEAR,
        labelVi: 'Giày & Dép Nam',
        toneCls:
          'border-teal-300/70 bg-teal-50 text-teal-900 dark:border-teal-400/40 dark:bg-teal-950/50 dark:text-teal-200',
        isConfigured: true,
      };
    case OutfitSlot.ACCESSORY:
      return {
        slot: OutfitSlot.ACCESSORY,
        labelVi: 'Phụ kiện Nam',
        toneCls:
          'border-violet-300/70 bg-violet-50 text-violet-900 dark:border-violet-400/40 dark:bg-violet-950/50 dark:text-violet-200',
        isConfigured: true,
      };
    default:
      return {
        slot: null,
        labelVi: 'Chưa gán khe',
        toneCls:
          'border-stone-300 bg-stone-100 text-stone-600 dark:border-stone-600/50 dark:bg-stone-900/60 dark:text-stone-300',
        isConfigured: false,
      };
  }
}

export function getGenderAffinityBadgeVi(
  gender: GenderAffinity | string | null | undefined,
): GenderAffinityBadgeInfo {
  switch (gender) {
    case GenderAffinity.MALE:
      return {
        genderAffinity: GenderAffinity.MALE,
        labelVi: '♂ Nam',
        optionLabelVi: 'Người mẫu Nam',
        toneCls:
          'border-blue-300/70 bg-blue-50 text-blue-900 dark:border-blue-400/40 dark:bg-blue-950/50 dark:text-blue-200',
        isConfigured: true,
      };
    case GenderAffinity.UNISEX:
      return {
        genderAffinity: GenderAffinity.UNISEX,
        labelVi: '⚥ Unisex',
        optionLabelVi: 'Phi giới tính (Unisex)',
        toneCls:
          'border-teal-300/70 bg-teal-50 text-teal-900 dark:border-teal-400/40 dark:bg-teal-950/50 dark:text-teal-200',
        isConfigured: true,
      };
    default:
      return {
        genderAffinity: null,
        labelVi: 'Chưa gán mẫu',
        optionLabelVi: 'Chưa xác định',
        toneCls:
          'border-stone-300 bg-stone-100 text-stone-600 dark:border-stone-600/50 dark:bg-stone-900/60 dark:text-stone-300',
        isConfigured: false,
      };
  }
}

/**
 * Formats backend `PATCH /api/v1/admin/model-styling/products/:productId/styling-meta`
 * errors into clear Vietnamese feedback, with explicit messaging for 422 `MODEL_GARMENT_GENDER_MISMATCH`.
 */
export function formatStylingMetaErrorVi(
  status: number,
  error: ApiErrorLike | null | undefined,
): string {
  const details =
    error?.details &&
    typeof error.details === 'object' &&
    !Array.isArray(error.details)
      ? (error.details as Record<string, unknown>)
      : null;
  const effectiveCode =
    (typeof details?.code === 'string' && details.code) || error?.code || '';

  if (
    effectiveCode === GpuRenderValidationErrorCode.MODEL_GARMENT_GENDER_MISMATCH ||
    effectiveCode === 'MODEL_GARMENT_GENDER_MISMATCH'
  ) {
    const serverMsg = nonEmptyTrimmed(error?.message);
    return serverMsg
      ? `[MODEL_GARMENT_GENDER_MISMATCH] ${serverMsg} Vui lòng chọn giới tính Nam (MALE) hoặc Phi giới tính (UNISEX).`
      : '[MODEL_GARMENT_GENDER_MISMATCH] Sản phẩm chưa khớp giới tính Người mẫu Nam (MALE). Vui lòng chọn Nam (MALE) hoặc Phi giới tính (UNISEX).';
  }

  if (effectiveCode === 'INVALID_ASSET_URL') {
    return (
      nonEmptyTrimmed(error?.message) ||
      'Đường dẫn ảnh không hợp lệ (không được dùng kho ảnh riêng tư). Vui lòng tải trực tiếp tệp ảnh công khai.'
    );
  }

  if (effectiveCode === 'INVALID_PHYSICAL_WIDTH_CM') {
    return (
      nonEmptyTrimmed(error?.message) ||
      'Chiều rộng thực tế (cm) của phụ kiện phải lớn hơn 0 và không vượt quá 200 cm.'
    );
  }

  if (status === 422) {
    return (
      nonEmptyTrimmed(error?.message) ||
      'Dữ liệu cấu hình phối đồ không hợp lệ theo quy tắc nghiệp vụ (HTTP 422).'
    );
  }

  return (
    nonEmptyTrimmed(error?.message) ||
    'Không thể lưu cấu hình Phối đồ & Soi vải cho sản phẩm này.'
  );
}

/**
 * Parses `409 Conflict` (`MEDIA_ASSET_IN_USE`) response from `DELETE /api/v1/admin/media/:assetId`
 * and formats a clear Vietnamese warning listing the exact Studio Models / PUBLISHED Lookbook Presets
 * / Published Products locking that media file.
 */
export function formatMediaReferenceLockErrorVi(
  status: number,
  error: ApiErrorLike | null | undefined,
): MediaReferenceLockErrorInfo | null {
  if (!error) return null;

  const details =
    error.details &&
    typeof error.details === 'object' &&
    !Array.isArray(error.details)
      ? (error.details as Record<string, unknown>)
      : null;

  const detailsCode =
    typeof details?.code === 'string' ? details.code.trim() : '';
  const topCode = typeof error.code === 'string' ? error.code.trim() : '';

  const isExplicitMediaLock =
    topCode === 'MEDIA_ASSET_IN_USE' || detailsCode === 'MEDIA_ASSET_IN_USE';
  const hasReferencesArray =
    status === 409 &&
    Array.isArray(details?.references) &&
    topCode !== 'ASSET_IN_ACTIVE_CAMPAIGN' &&
    detailsCode !== 'ASSET_IN_ACTIVE_CAMPAIGN';

  if (!isExplicitMediaLock && !hasReferencesArray) {
    return null;
  }

  const rawRefs = Array.isArray(details?.references) ? details.references : [];
  const references: MediaLockReferenceItem[] = [];

  for (const item of rawRefs) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const entityType =
      nonEmptyTrimmed(
        typeof rec.entityType === 'string' ? rec.entityType : null,
      ) ?? 'REFERENCE';
    const entityId =
      nonEmptyTrimmed(
        typeof rec.entityId === 'string'
          ? rec.entityId
          : typeof rec.id === 'string'
            ? rec.id
            : null,
      ) ?? '';
    const labelVi =
      nonEmptyTrimmed(
        typeof rec.labelVi === 'string'
          ? rec.labelVi
          : typeof rec.displayNameVi === 'string'
            ? rec.displayNameVi
            : typeof rec.titleVi === 'string'
              ? rec.titleVi
              : typeof rec.name === 'string'
                ? rec.name
                : null,
      ) ?? (entityId || 'Bản ghi đang tham chiếu');
    const field = nonEmptyTrimmed(
      typeof rec.field === 'string' ? rec.field : null,
    );
    const entityTypeLabelVi =
      MEDIA_LOCK_ENTITY_LABELS_VI[entityType] ?? entityType;
    const fieldLabelVi = field
      ? (MEDIA_LOCK_FIELD_LABELS_VI[field] ?? field)
      : null;

    references.push({
      entityType,
      entityTypeLabelVi,
      entityId,
      labelVi,
      field,
      fieldLabelVi,
    });
  }

  const modelLabels = references
    .filter((r) => r.entityType === 'STUDIO_MODEL')
    .map((r) => r.labelVi);
  const presetLabels = references
    .filter((r) => r.entityType === 'LOOKBOOK_PRESET')
    .map((r) => r.labelVi);
  const productLabels = references
    .filter((r) => r.entityType === 'PRODUCT')
    .map((r) => r.labelVi);
  const otherLabels = references
    .filter(
      (r) =>
        r.entityType !== 'STUDIO_MODEL' &&
        r.entityType !== 'LOOKBOOK_PRESET' &&
        r.entityType !== 'PRODUCT',
    )
    .map((r) => `${r.entityTypeLabelVi}: ${r.labelVi}`);

  const summaryParts: string[] = [];
  if (modelLabels.length > 0) {
    summaryParts.push(`Hồ sơ Người mẫu: ${modelLabels.join(', ')}`);
  }
  if (presetLabels.length > 0) {
    summaryParts.push(
      `Bộ Lookbook PUBLISHED: ${presetLabels.join(', ')}`,
    );
  }
  if (productLabels.length > 0) {
    summaryParts.push(`Sản phẩm đang mở bán: ${productLabels.join(', ')}`);
  }
  if (otherLabels.length > 0) {
    summaryParts.push(otherLabels.join(', '));
  }

  const summaryVi =
    summaryParts.length > 0
      ? `Không thể xóa tệp ảnh vì đang bị khóa tham chiếu bởi ${summaryParts.join(' · ')}.`
      : nonEmptyTrimmed(error.message) ||
        'Không thể xóa tệp ảnh vì đang được gắn trên Hồ sơ Người mẫu hoặc Bộ Lookbook đang xuất bản (PUBLISHED).';

  const assetId =
    nonEmptyTrimmed(
      typeof details?.assetId === 'string' ? details.assetId : null,
    ) ?? null;
  const objectKey =
    nonEmptyTrimmed(
      typeof details?.objectKey === 'string' ? details.objectKey : null,
    ) ?? null;

  return {
    code: 'MEDIA_ASSET_IN_USE',
    titleVi:
      'Không thể xóa tệp đang khóa bởi Hồ sơ Người mẫu / Bộ Lookbook PUBLISHED',
    summaryVi,
    guidanceVi:
      'Vui lòng mở trang Phối Đồ Người Mẫu để thay ảnh mới trên Hồ sơ Người mẫu hoặc chuyển Bộ Lookbook về trạng thái bản nháp trước khi xóa tệp khỏi kho lưu trữ ảnh.',
    references,
    assetId,
    objectKey,
  };
}

/**
 * Checks whether a MediaAsset belongs to the public Model Styling bucket `atelier-assets`.
 */
export function isAtelierAssetsBucket(
  asset: Pick<MediaAssetDto, 'bucketName' | 'originalKey' | 'publicUrl'> | null | undefined,
): boolean {
  if (!asset) return false;
  const bucket = (asset.bucketName ?? '').trim().toLowerCase();
  if (bucket === 'atelier-assets') return true;
  const url = (asset.publicUrl ?? '').toLowerCase();
  if (url.includes('/atelier-assets/')) return true;
  const key = (asset.originalKey ?? '').toLowerCase();
  return (
    key.startsWith('studio-assets/') ||
    key.startsWith('model-combos/') ||
    key.startsWith('studio-alpha/')
  );
}

export type AdminCategoryWithCount = CategoryDto & {
  productCount?: number;
};

export interface OrderedCategoryHierarchyRow {
  category: AdminCategoryWithCount;
  depth: number;
  parentId: string | null;
  parentSlug: string | null;
  parentName: string | null;
  productCount: number;
  childCount: number;
  selectLabel: string;
}

export interface OrderedCategoryHierarchySummary {
  rows: OrderedCategoryHierarchyRow[];
  roots: OrderedCategoryHierarchyRow[];
  rootCount: number;
  childCount: number;
  totalProductCount: number;
  bySlug: Map<string, OrderedCategoryHierarchyRow>;
}

export function buildOrderedCategoryHierarchy(
  categories: readonly AdminCategoryWithCount[],
): OrderedCategoryHierarchySummary {
  const byId = new Map<string, AdminCategoryWithCount>();
  const byRawSlug = new Map<string, AdminCategoryWithCount>();
  for (const c of categories) {
    byId.set(c.id, c);
    byRawSlug.set(c.slug, c);
  }

  const resolveParent = (c: AdminCategoryWithCount): AdminCategoryWithCount | null => {
    if (c.parentId && byId.has(c.parentId)) return byId.get(c.parentId)!;
    if (c.parentSlug && byRawSlug.has(c.parentSlug)) return byRawSlug.get(c.parentSlug)!;
    return null;
  };

  const childrenByParentId = new Map<string, AdminCategoryWithCount[]>();
  const rootNodes: AdminCategoryWithCount[] = [];
  for (const c of categories) {
    const parent = resolveParent(c);
    if (parent && parent.id !== c.id) {
      const list = childrenByParentId.get(parent.id) ?? [];
      list.push(c);
      childrenByParentId.set(parent.id, list);
    } else {
      rootNodes.push(c);
    }
  }

  const sortCats = (a: AdminCategoryWithCount, b: AdminCategoryWithCount) =>
    a.sortOrder !== b.sortOrder
      ? a.sortOrder - b.sortOrder
      : a.name.localeCompare(b.name, 'vi');

  rootNodes.sort(sortCats);
  const rows: OrderedCategoryHierarchyRow[] = [];
  const visited = new Set<string>();

  const toCount = (val: unknown): number | null =>
    typeof val === 'number' && Number.isFinite(val) && val >= 0
      ? Math.round(val)
      : null;

  const visit = (
    node: AdminCategoryWithCount,
    depth: number,
    parent: AdminCategoryWithCount | null,
  ) => {
    if (visited.has(node.id)) return;
    visited.add(node.id);
    const kids = [...(childrenByParentId.get(node.id) ?? [])].sort(sortCats);
    const directCount = toCount(node.productCount);
    const kidsSum = kids.reduce((acc, k) => acc + (toCount(k.productCount) ?? 0), 0);
    const productCount = directCount ?? kidsSum;
    const parentSlug = node.parentSlug ?? parent?.slug ?? null;
    const parentName = parent?.name ?? null;
    const prefix = depth > 0 ? `${'↳ '.repeat(depth)}` : '';
    rows.push({
      category: node,
      depth,
      parentId: parent?.id ?? node.parentId ?? null,
      parentSlug,
      parentName,
      productCount,
      childCount: kids.length,
      selectLabel: `${prefix}${node.name} (/${node.slug}) · ${productCount} SPU`,
    });
    for (const kid of kids) visit(kid, depth + 1, node);
  };

  for (const r of rootNodes) visit(r, 0, null);
  for (const c of categories) {
    if (!visited.has(c.id)) visit(c, 0, resolveParent(c));
  }

  const roots = rows.filter((r) => r.depth === 0);
  const children = rows.filter((r) => r.depth > 0);
  const totalProductCount =
    children.length > 0
      ? children.reduce((sum, r) => sum + r.productCount, 0)
      : roots.reduce((sum, r) => sum + r.productCount, 0);

  const bySlug = new Map<string, OrderedCategoryHierarchyRow>();
  for (const row of rows) bySlug.set(row.category.slug, row);

  return {
    rows,
    roots,
    rootCount: roots.length,
    childCount: children.length,
    totalProductCount,
    bySlug,
  };
}

export function sortDesignLinesCanonically<
  T extends Pick<BrandProductLineDto, 'slug' | 'nameVi'>,
>(lines: readonly T[]): T[] {
  const rankBySlug = new Map<string, number>();
  YAME_DESIGN_LINES.forEach((item, idx) => rankBySlug.set(item.slug, idx));
  return [...lines].sort((a, b) => {
    const slugA = resolveCanonicalYaMeLineSlug(a.slug) || a.slug;
    const slugB = resolveCanonicalYaMeLineSlug(b.slug) || b.slug;
    const rankA = rankBySlug.get(slugA) ?? 999;
    const rankB = rankBySlug.get(slugB) ?? 999;
    if (rankA !== rankB) return rankA - rankB;
    return a.nameVi.localeCompare(b.nameVi, 'vi');
  });
}
