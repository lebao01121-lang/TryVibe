import { createHash } from 'node:crypto';
import type { AtelierDbClient } from '@atelier/db-client';
import {
  computeModelComboHash,
  foldVietnamese,
  GenderAffinity,
  inferDefaultGenderAffinity,
  LookbookPresetStatus,
  mapGarmentToOutfitSlot,
  ModelComboRenderSource,
  ModelGender,
  OutfitOccasion,
  OutfitSlot,
  type AccessoryAnchorsDto,
  type OutfitHotspotPinDto,
  type OutfitSlotAssignmentDto,
} from '@atelier/contracts';

function deterministicUuid(seedKey: string): string {
  const hex = createHash('sha256')
    .update(`atelier-model-styling-v1:${seedKey}`)
    .digest('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `8${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-');
}

export const STUDIO_MODEL_MALE_CODE = 'ATELIER_MALE_01';
export const STUDIO_MODEL_MALE_02_CODE = 'ATELIER_MALE_02';

export const STUDIO_MODEL_MALE_ID = deterministicUuid(
  `studio_model:${STUDIO_MODEL_MALE_CODE}`,
);
export const STUDIO_MODEL_MALE_02_ID = deterministicUuid(
  `studio_model:${STUDIO_MODEL_MALE_02_CODE}`,
);

/**
 * Verified Male-only static assets present in `apps/storefront/public/studio-looks/`.
 */
export const EXISTING_STUDIO_LOOK_FILES: ReadonlySet<string> = new Set<string>([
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

export const DEFAULT_STUDIO_LOOK_ASSETS = {
  maleFront: '/studio-looks/model-male-base.webp',
  maleBack: '/studio-looks/model-male-back.webp',
  presetCongSo: '/studio-looks/preset-cong-so-ceo.webp',
  presetDaoPho: '/studio-looks/preset-dao-pho-weekend.webp',
  presetTheThao: '/studio-looks/preset-the-thao-active.webp',
  presetDuLich: '/studio-looks/preset-du-lich-outdoor.webp',
  maleCashmereTrench: '/studio-looks/preset-cong-so-ceo.webp',
  malePoloGabardine: '/studio-looks/preset-dao-pho-weekend.webp',
} as const;

export type ModelStylingAssetKind =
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

export interface NormalizeModelStylingAssetUrlOptions {
  kind: ModelStylingAssetKind;
  gender?: ModelGender | GenderAffinity | string | null;
  presetCode?: string | null;
  slug?: string | null;
  occasion?: string | null;
  minioPublicBaseUrl?: string | null;
}

const INTERNAL_MINIO_HOST_REGEX =
  /^https?:\/\/(?:minio|atelier-minio|atelier_minio|tryvibe-minio)(?::\d+)?(\/.*)?$/i;

const UNCUTOUT_LOOKBOOK_IMAGE_REGEX =
  /(?:-lookbook|-flat-preview)\.(?:webp|jpe?g|png|avif)$/i;

const PUBLIC_RELATIVE_ASSET_PREFIXES = [
  '/bff/v1/media/',
  '/v1/media/public/atelier-assets/',
  '/v1/media/public/atelier-public/',
  '/v1/media/public/atelier-garments/',
  '/storage/atelier-assets/',
  '/storage/atelier-public/',
  '/storage/atelier-garments/',
  '/atelier-assets/',
  '/atelier-public/',
  '/studio-alpha/',
  '/products/',
  '/campaigns/',
  '/images/',
  '/media/',
] as const;

function resolveMinioPublicBase(override?: string | null): string {
  const raw =
    (override && override.trim()) ||
    process.env.MINIO_PUBLIC_URL ||
    'http://127.0.0.1:9000';
  return raw.replace(/\/+$/, '');
}

function foldAssetHint(parts: ReadonlyArray<string | null | undefined>): string {
  return foldVietnamese(
    parts.filter((p): p is string => typeof p === 'string' && p.trim().length > 0).join(' '),
  );
}

function resolveMaleStudioLookFallback(
  options: NormalizeModelStylingAssetUrlOptions,
  rawUrl: string | null | undefined,
): string {
  const hint = foldAssetHint([
    options.presetCode,
    options.slug,
    options.occasion,
    rawUrl,
  ]);
  if (/(du-lich|resort|outdoor|khoac-gio|windbreaker)/.test(hint)) {
    return DEFAULT_STUDIO_LOOK_ASSETS.presetDuLich;
  }
  if (/(the-thao|active|gym|tiec|su-kien)/.test(hint)) {
    return DEFAULT_STUDIO_LOOK_ASSETS.presetTheThao;
  }
  if (/(blazer|trench|ceo|cong-so|cong_so|oxford)/.test(hint)) {
    return DEFAULT_STUDIO_LOOK_ASSETS.presetCongSo;
  }
  return DEFAULT_STUDIO_LOOK_ASSETS.presetDaoPho;
}

export function resolvePresetThumbnailUrl(frontImageUrl: string): string {
  const clean = (frontImageUrl.split(/[?#]/)[0] ?? frontImageUrl).trim();
  const match = /^\/studio-looks\/((?:look-\d{2}|preset)-[a-z0-9-]+)\.webp$/i.exec(clean);
  if (match?.[1]) {
    const thumbFile = `${match[1]}-thumb.webp`;
    if (EXISTING_STUDIO_LOOK_FILES.has(thumbFile)) {
      return `/studio-looks/${thumbFile}`;
    }
  }
  return frontImageUrl;
}

export function normalizeModelStylingAssetUrl(
  rawUrl: string | null | undefined,
  options: NormalizeModelStylingAssetUrlOptions,
): string | null {
  const kind = options.kind;
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : '';

  const resolveRequiredFallback = (): string | null => {
    switch (kind) {
      case 'model_front':
        return DEFAULT_STUDIO_LOOK_ASSETS.maleFront;
      case 'preset_front':
      case 'combo_front':
        return resolveMaleStudioLookFallback(options, trimmed);
      case 'preset_thumb':
        return resolvePresetThumbnailUrl(
          resolveMaleStudioLookFallback(options, trimmed),
        );
      default:
        return null;
    }
  };

  const lower = trimmed.toLowerCase();
  if (
    !trimmed ||
    trimmed.includes('\0') ||
    trimmed.includes('..') ||
    trimmed.includes('\\') ||
    lower.includes('atelier-private-tryon') ||
    lower.includes('atelier-documents')
  ) {
    return resolveRequiredFallback();
  }

  let normalized = trimmed;
  const minioSchemeMatch =
    /^minio:\/\/(atelier-public|atelier-assets|atelier-garments)\/(.+)$/i.exec(
      normalized,
    );
  if (minioSchemeMatch) {
    normalized = `${resolveMinioPublicBase(options.minioPublicBaseUrl)}/${minioSchemeMatch[1]}/${minioSchemeMatch[2]}`;
  }
  const internalMinioMatch = INTERNAL_MINIO_HOST_REGEX.exec(normalized);
  if (internalMinioMatch) {
    normalized = `${resolveMinioPublicBase(options.minioPublicBaseUrl)}${internalMinioMatch[1] ?? ''}`;
  }

  let pathname = normalized.split(/[?#]/)[0] ?? normalized;
  let isAbsoluteHttp = false;
  if (/^https?:\/\//i.test(normalized)) {
    try {
      pathname = new URL(normalized).pathname;
      isAbsoluteHttp = true;
    } catch {
      return resolveRequiredFallback();
    }
  }

  if (kind === 'accessory_cutout' || kind === 'hand_mask') {
    if (pathname.startsWith('/studio-looks/') || pathname.startsWith('/assets/')) {
      return null;
    }
    if (kind === 'accessory_cutout' && UNCUTOUT_LOOKBOOK_IMAGE_REGEX.test(pathname)) {
      return null;
    }
    if (
      isAbsoluteHttp ||
      PUBLIC_RELATIVE_ASSET_PREFIXES.some((prefix) => normalized.startsWith(prefix))
    ) {
      return normalized;
    }
    return null;
  }

  if (pathname.startsWith('/studio-looks/') || pathname.startsWith('/assets/')) {
    if (pathname.startsWith('/studio-looks/')) {
      const relative = pathname.slice('/studio-looks/'.length);
      if (relative && !relative.includes('/') && EXISTING_STUDIO_LOOK_FILES.has(relative)) {
        const canonicalStatic = `/studio-looks/${relative}`;
        return kind === 'preset_thumb'
          ? resolvePresetThumbnailUrl(canonicalStatic)
          : canonicalStatic;
      }
    }
    switch (kind) {
      case 'model_front':
        return DEFAULT_STUDIO_LOOK_ASSETS.maleFront;
      case 'model_back':
      case 'preset_back':
      case 'combo_back':
        return DEFAULT_STUDIO_LOOK_ASSETS.maleBack;
      case 'preset_front':
      case 'combo_front':
      case 'product_image':
        return resolveMaleStudioLookFallback(options, pathname);
      case 'preset_thumb':
        return resolvePresetThumbnailUrl(
          resolveMaleStudioLookFallback(options, pathname),
        );
      case 'fabric_closeup':
        return null;
    }
  }

  if (
    isAbsoluteHttp ||
    PUBLIC_RELATIVE_ASSET_PREFIXES.some((prefix) => normalized.startsWith(prefix))
  ) {
    return kind === 'preset_thumb'
      ? resolvePresetThumbnailUrl(normalized)
      : normalized;
  }

  return resolveRequiredFallback();
}

export const MALE_ACCESSORY_ANCHORS: AccessoryAnchorsDto = {
  pxPerCm: 6.1,
  headCap: { xPct: 50.0, yPct: 5.8, pxPerCm: 6.1, scale: 1, rotationDeg: 0 },
  handGrip: { xPct: 28.0, yPct: 55.0, pxPerCm: 6.1, scale: 1, rotationDeg: -4 },
  shoulder: { xPct: 63.0, yPct: 38.0, pxPerCm: 6.1, scale: 1, rotationDeg: -2 },
  backpack: { xPct: 62.5, yPct: 34.5, pxPerCm: 6.1, scale: 1, rotationDeg: -3 },
  waist: { xPct: 49.8, yPct: 39.7, pxPerCm: 5.69, scale: 1, rotationDeg: 0 },
  ankleSocks: { xPct: 50.0, yPct: 86.2, pxPerCm: 6.1, scale: 1, rotationDeg: 0 },
  feet: { xPct: 50.0, yPct: 92.4, pxPerCm: 6.1, scale: 1, rotationDeg: 0 },
};

const FALLBACK_CATEGORIES = [
  { slug: 'ao-thun', name: 'Áo Thun Nam', description: 'Áo thun Coolmax & Polo dệt kim nam YaMe.', sortOrder: 1 },
  { slug: 'ao-so-mi', name: 'Áo Sơ Mi Nam', description: 'Áo sơ mi Oxford chống nhăn & Linen cổ Cuban nam.', sortOrder: 2 },
  { slug: 'ao-khoac', name: 'Áo Khoác Nam', description: 'Áo khoác gió trượt nước, Bomber & Blazer nam.', sortOrder: 3 },
  { slug: 'quan-tay', name: 'Quần Tây Nam', description: 'Quần tây Smart-Trouser nam cạp ẩn size 29–36.', sortOrder: 4 },
  { slug: 'quan-jeans', name: 'Quần Jeans Nam', description: 'Quần Jeans Denim nam co giãn size 29–36.', sortOrder: 5 },
  { slug: 'giay-dep', name: 'Giày & Dép Nam', description: 'Giày Sneaker, Loafer da bò 39–44 & Dép EVA.', sortOrder: 6 },
  { slug: 'nuoc-hoa', name: 'Nước Hoa Nam EDP', description: 'Nước hoa nam Eau De Parfum 8ml & 50ml.', sortOrder: 7 },
  { slug: 'phu-kien', name: 'Phụ Kiện Nam', description: 'Balo Laptop, Ví da RFID, Thắt lưng da, Nón, Tất & Boxer.', sortOrder: 8 },
] as const;

interface FallbackProductDef {
  roleKey:
    | 'maleShirt'
    | 'malePolo'
    | 'maleTrouser'
    | 'maleJeans'
    | 'maleBlazer'
    | 'maleWindbreaker'
    | 'maleShoe'
    | 'accessoryBelt'
    | 'accessoryBackpack';
  slug: string;
  skuPrefix: string;
  categorySlug: string;
  name: string;
  subtitle: string;
  description: string;
  fabricComposition: string;
  physicalWidthCm: number | null;
  outfitSlot: OutfitSlot;
  tryonGarmentCategory: 'UPPER' | 'LOWER' | 'NONE';
  isTryonEnabled: boolean;
  basePriceVnd: number;
  salePriceVnd: number;
  colorName: string;
  colorFamily: string;
  colorHex: string;
  lookbookMainUrl: string;
  occasionSlugs: string[];
  sizes: readonly string[];
}

const FALLBACK_PRODUCTS: readonly FallbackProductDef[] = [
  {
    roleKey: 'maleShirt',
    slug: 'ao-so-mi-nam-oxford-tay-dai',
    skuPrefix: 'MSMT01',
    categorySlug: 'ao-so-mi',
    name: 'Áo Sơ Mi Nam Oxford Tay Dài Chống Nhăn',
    subtitle: 'Cotton Oxford Easy-Care · Phom F2 Slim Tailored',
    description: 'Áo sơ mi nam tay dài vải Oxford đứng phom, ít nhăn cho ngày làm việc công sở.',
    fabricComposition: '70% Cotton Oxford · 27% Cool-Poly · 3% Spandex 165gsm',
    physicalWidthCm: null,
    outfitSlot: OutfitSlot.TOP,
    tryonGarmentCategory: 'UPPER',
    isTryonEnabled: true,
    basePriceVnd: 297_000,
    salePriceVnd: 238_000,
    colorName: 'Trắng Sứ',
    colorFamily: 'Trắng',
    colorHex: '#F7F7F5',
    lookbookMainUrl: DEFAULT_STUDIO_LOOK_ASSETS.malePoloGabardine,
    occasionSlugs: ['cong-so-lich-lam', 'su-kien-gap-go'],
    sizes: ['S', 'M', 'L', 'XL', 'XXL'],
  },
  {
    roleKey: 'malePolo',
    slug: 'ao-polo-det-kim-bong-ai-cap',
    skuPrefix: 'AOPODE',
    categorySlug: 'ao-thun',
    name: 'Áo Polo Nam Dệt Kim Pique Bông Ai Cập',
    subtitle: 'Cotton Pique thoáng khí · Phom F3 Regular',
    description: 'Áo polo nam dệt kim mắt chim Pique sắc nét mặc đi làm và dạo phố.',
    fabricComposition: '95% Cotton Ai Cập Pique · 5% Spandex 225gsm',
    physicalWidthCm: null,
    outfitSlot: OutfitSlot.TOP,
    tryonGarmentCategory: 'UPPER',
    isTryonEnabled: true,
    basePriceVnd: 257_000,
    salePriceVnd: 206_000,
    colorName: 'Xanh Navy Đậm',
    colorFamily: 'Xanh Navy',
    colorHex: '#1E293B',
    lookbookMainUrl: DEFAULT_STUDIO_LOOK_ASSETS.malePoloGabardine,
    occasionSlugs: ['cong-so-lich-lam', 'mac-hang-ngay', 'dao-pho'],
    sizes: ['S', 'M', 'L', 'XL', 'XXL'],
  },
  {
    roleKey: 'maleTrouser',
    slug: 'quan-tay-nam-xep-ly-tailored',
    skuPrefix: 'MSMB01',
    categorySlug: 'quan-tay',
    name: 'Quần Tây Nam Smart-Trouser Chống Nhăn Giữ Ly',
    subtitle: 'Cạp ẩn tăng đơ linh hoạt 2cm · Phom F2 Slim Tailored',
    description: 'Quần tây nam công sở giữ nếp ly sắc nét suốt ngày dài.',
    fabricComposition: '72% Micro-Polyester · 24% Rayon · 4% Spandex 245gsm',
    physicalWidthCm: null,
    outfitSlot: OutfitSlot.BOTTOM,
    tryonGarmentCategory: 'LOWER',
    isTryonEnabled: true,
    basePriceVnd: 397_000,
    salePriceVnd: 318_000,
    colorName: 'Đen Công Sở',
    colorFamily: 'Đen',
    colorHex: '#1C1E22',
    lookbookMainUrl: DEFAULT_STUDIO_LOOK_ASSETS.malePoloGabardine,
    occasionSlugs: ['cong-so-lich-lam', 'su-kien-gap-go'],
    sizes: ['29', '30', '31', '32', '33', '34', '36'],
  },
  {
    roleKey: 'maleJeans',
    slug: 'quan-jeans-nam-slim-co-gian',
    skuPrefix: 'MSMJ01',
    categorySlug: 'quan-jeans',
    name: 'Quần Jeans Nam Denim Co Giãn 12oz Slim Fit',
    subtitle: 'Denim 12oz co giãn 2% · Phom F2 Slim',
    description: 'Quần Jeans nam phom gọn tôn dáng chân, dễ phối dạo phố cuối tuần.',
    fabricComposition: '98% Cotton Denim 12oz · 2% Elastane',
    physicalWidthCm: null,
    outfitSlot: OutfitSlot.BOTTOM,
    tryonGarmentCategory: 'LOWER',
    isTryonEnabled: true,
    basePriceVnd: 397_000,
    salePriceVnd: 318_000,
    colorName: 'Xanh Indigo Đậm',
    colorFamily: 'Xanh Navy',
    colorHex: '#1E2F4D',
    lookbookMainUrl: DEFAULT_STUDIO_LOOK_ASSETS.malePoloGabardine,
    occasionSlugs: ['dao-pho', 'cuoi-tuan', 'resort'],
    sizes: ['29', '30', '31', '32', '33', '34', '36'],
  },
  {
    roleKey: 'maleBlazer',
    slug: 'ao-blazer-linen-dang-suong',
    skuPrefix: 'AOBLLI',
    categorySlug: 'ao-khoac',
    name: 'Áo Khoác Blazer Nam Smart-Casual Dáng Suông',
    subtitle: 'Tropical Wool-Blend ít nhăn · Phom F3 Regular',
    description: 'Áo khoác Blazer nam hai khuy lịch lãm cho công sở và sự kiện.',
    fabricComposition: '68% Polyester · 29% Rayon · 3% Spandex 260gsm',
    physicalWidthCm: null,
    outfitSlot: OutfitSlot.OUTERWEAR,
    tryonGarmentCategory: 'UPPER',
    isTryonEnabled: true,
    basePriceVnd: 657_000,
    salePriceVnd: 547_000,
    colorName: 'Đen Charcoal',
    colorFamily: 'Đen',
    colorHex: '#23262A',
    lookbookMainUrl: DEFAULT_STUDIO_LOOK_ASSETS.maleCashmereTrench,
    occasionSlugs: ['cong-so-lich-lam', 'tiec-toi', 'su-kien-gap-go'],
    sizes: ['S', 'M', 'L', 'XL', 'XXL'],
  },
  {
    roleKey: 'maleWindbreaker',
    slug: 'ao-khoac-gio-nam-truot-nuoc',
    skuPrefix: 'MSMW01',
    categorySlug: 'ao-khoac',
    name: 'Áo Khoác Gió Nam 2 Lớp Trượt Nước UV50+',
    subtitle: 'Màng phủ Water-Repellent · Phom F3 Regular',
    description: 'Áo khoác gió nam đa năng trượt mưa nhẹ và chống tia UV50+.',
    fabricComposition: '100% Taslan Nylon Water-Repellent 140gsm',
    physicalWidthCm: null,
    outfitSlot: OutfitSlot.OUTERWEAR,
    tryonGarmentCategory: 'UPPER',
    isTryonEnabled: true,
    basePriceVnd: 397_000,
    salePriceVnd: 318_000,
    colorName: 'Đen Tech',
    colorFamily: 'Đen',
    colorHex: '#1A1C1E',
    lookbookMainUrl: DEFAULT_STUDIO_LOOK_ASSETS.maleCashmereTrench,
    occasionSlugs: ['dao-pho', 'resort'],
    sizes: ['S', 'M', 'L', 'XL', 'XXL'],
  },
  {
    roleKey: 'maleShoe',
    slug: 'giay-sneaker-nam-da-minimal',
    skuPrefix: 'MSMS01',
    categorySlug: 'giay-dep',
    name: 'Giày Sneaker Nam Da Microfiber Tối Giản Court',
    subtitle: 'Đế cao su khâu viền · Size EU 39–44',
    description: 'Giày Sneaker nam kiểu dáng Court tối giản dễ phối quần Jeans & Quần Tây.',
    fabricComposition: 'Da Microfiber chống bám bẩn · Đế cao su đúc',
    physicalWidthCm: 29.0,
    outfitSlot: OutfitSlot.FOOTWEAR,
    tryonGarmentCategory: 'NONE',
    isTryonEnabled: false,
    basePriceVnd: 657_000,
    salePriceVnd: 526_000,
    colorName: 'Trắng Tối Giản',
    colorFamily: 'Trắng',
    colorHex: '#F4F4F2',
    lookbookMainUrl: DEFAULT_STUDIO_LOOK_ASSETS.malePoloGabardine,
    occasionSlugs: ['dao-pho', 'cong-so-lich-lam'],
    sizes: ['39', '40', '41', '42', '43', '44'],
  },
  {
    roleKey: 'accessoryBelt',
    slug: 'that-lung-da-khoa-dong',
    skuPrefix: 'TLDKD',
    categorySlug: 'phu-kien',
    name: 'Thắt Lưng Da Bò Nam Khóa Kim Loại Xước Mờ',
    subtitle: '100% Da bò nguyên tấm bản 3.4cm',
    description: 'Thắt lưng da bò nam nguyên tấm phối cùng quần tây và quần Jeans.',
    fabricComposition: '100% Da bò nguyên tấm · Khóa hợp kim chống gỉ',
    physicalWidthCm: 3.4,
    outfitSlot: OutfitSlot.ACCESSORY,
    tryonGarmentCategory: 'NONE',
    isTryonEnabled: false,
    basePriceVnd: 297_000,
    salePriceVnd: 282_000,
    colorName: 'Đen Cổ Điển',
    colorFamily: 'Đen',
    colorHex: '#1C1917',
    lookbookMainUrl: DEFAULT_STUDIO_LOOK_ASSETS.malePoloGabardine,
    occasionSlugs: ['cong-so-lich-lam', 'tiec-toi'],
    sizes: ['FREESIZE'],
  },
  {
    roleKey: 'accessoryBackpack',
    slug: 'balo-laptop-nam-chong-tham-156',
    skuPrefix: 'MSBP01',
    categorySlug: 'phu-kien',
    name: 'Balo Nam Laptop 15.6 Inch Cordura Trượt Nước',
    subtitle: 'Ngăn chống sốc EVA · Bảo hành 365 ngày',
    description: 'Balo nam công sở & di chuyển hằng ngày bằng vải Cordura 900D.',
    fabricComposition: '100% Polyester Cordura 900D phủ PU chống thấm',
    physicalWidthCm: 30.0,
    outfitSlot: OutfitSlot.ACCESSORY,
    tryonGarmentCategory: 'NONE',
    isTryonEnabled: false,
    basePriceVnd: 497_000,
    salePriceVnd: 472_000,
    colorName: 'Đen Ballistic',
    colorFamily: 'Đen',
    colorHex: '#18191B',
    lookbookMainUrl: DEFAULT_STUDIO_LOOK_ASSETS.maleCashmereTrench,
    occasionSlugs: ['cong-so-lich-lam', 'dao-pho'],
    sizes: ['FREESIZE'],
  },
];

export interface ModelStylingSeedSummary {
  productsBackfilled: number;
  fallbackProductsInserted: number;
  studioModelsEnsured: number;
  presetsEnsured: number;
  combosEnsured: number;
  repairedAssetUrls: number;
  maleModelId: string;
  secondaryMaleModelId: string;
}

export async function repairLegacyModelStylingAssetUrls(
  db: AtelierDbClient,
  minioPublicBaseUrl?: string | null,
): Promise<number> {
  let repairedCount = 0;

  // Deactivate any legacy non-MALE studio models & archive non-MALE lookbook presets
  await db.query(
    `UPDATE studio_models
     SET is_active = FALSE, is_default = FALSE, updated_at = NOW()
     WHERE gender <> 'MALE' AND (is_active = TRUE OR is_default = TRUE)`,
  );
  await db.query(
    `UPDATE lookbook_presets
     SET status = 'ARCHIVED', updated_at = NOW()
     WHERE model_gender <> 'MALE' AND status <> 'ARCHIVED'`,
  );

  const modelsRes = await db.query<{
    id: string;
    gender: string;
    base_front_image_url: string | null;
    base_back_image_url: string | null;
    foreground_hand_mask_url: string | null;
  }>(
    `SELECT id, gender, base_front_image_url, base_back_image_url, foreground_hand_mask_url
     FROM studio_models`,
  );
  for (const row of modelsRes.rows) {
    const nextFront =
      normalizeModelStylingAssetUrl(row.base_front_image_url, {
        kind: 'model_front',
        gender: row.gender,
        minioPublicBaseUrl,
      }) ?? DEFAULT_STUDIO_LOOK_ASSETS.maleFront;
    const nextBack = normalizeModelStylingAssetUrl(row.base_back_image_url, {
      kind: 'model_back',
      gender: row.gender,
      minioPublicBaseUrl,
    });
    const nextMask = normalizeModelStylingAssetUrl(row.foreground_hand_mask_url, {
      kind: 'hand_mask',
      gender: row.gender,
      minioPublicBaseUrl,
    });

    if (
      nextFront !== row.base_front_image_url ||
      nextBack !== row.base_back_image_url ||
      nextMask !== row.foreground_hand_mask_url
    ) {
      await db.query(
        `UPDATE studio_models
         SET base_front_image_url = $2,
             base_back_image_url = $3,
             foreground_hand_mask_url = $4,
             updated_at = NOW()
         WHERE id = $1::uuid`,
        [row.id, nextFront, nextBack, nextMask],
      );
      repairedCount += 1;
    }
  }

  const presetsRes = await db.query<{
    id: string;
    slug: string;
    preset_code: string;
    occasion_tag: string;
    model_gender: string;
    front_image_url: string | null;
    back_image_url: string | null;
  }>(
    `SELECT id, slug, preset_code, occasion_tag, model_gender, front_image_url, back_image_url
     FROM lookbook_presets`,
  );
  for (const row of presetsRes.rows) {
    const nextFront =
      normalizeModelStylingAssetUrl(row.front_image_url, {
        kind: 'preset_front',
        gender: row.model_gender,
        presetCode: row.preset_code,
        slug: row.slug,
        occasion: row.occasion_tag,
        minioPublicBaseUrl,
      }) ?? DEFAULT_STUDIO_LOOK_ASSETS.malePoloGabardine;
    const nextBack = normalizeModelStylingAssetUrl(row.back_image_url, {
      kind: 'preset_back',
      gender: row.model_gender,
      presetCode: row.preset_code,
      slug: row.slug,
      occasion: row.occasion_tag,
      minioPublicBaseUrl,
    });
    if (nextFront !== row.front_image_url || nextBack !== row.back_image_url) {
      await db.query(
        `UPDATE lookbook_presets
         SET front_image_url = $2, back_image_url = $3, updated_at = NOW()
         WHERE id = $1::uuid`,
        [row.id, nextFront, nextBack],
      );
      repairedCount += 1;
    }
  }

  const combosRes = await db.query<{
    id: string;
    front_image_url: string | null;
    back_image_url: string | null;
    model_gender: string | null;
    preset_code: string | null;
    preset_slug: string | null;
    preset_occasion: string | null;
  }>(
    `SELECT
       c.id, c.front_image_url, c.back_image_url,
       sm.gender AS model_gender, lp.preset_code, lp.slug AS preset_slug, lp.occasion_tag AS preset_occasion
     FROM model_outfit_combos c
     LEFT JOIN studio_models sm ON sm.id = c.studio_model_id
     LEFT JOIN lookbook_presets lp ON lp.combo_hash = c.combo_hash`,
  );
  for (const row of combosRes.rows) {
    const nextFront =
      normalizeModelStylingAssetUrl(row.front_image_url, {
        kind: 'combo_front',
        gender: row.model_gender,
        presetCode: row.preset_code,
        slug: row.preset_slug,
        occasion: row.preset_occasion,
        minioPublicBaseUrl,
      }) ?? DEFAULT_STUDIO_LOOK_ASSETS.malePoloGabardine;
    const nextBack = normalizeModelStylingAssetUrl(row.back_image_url, {
      kind: 'combo_back',
      gender: row.model_gender,
      presetCode: row.preset_code,
      slug: row.preset_slug,
      occasion: row.preset_occasion,
      minioPublicBaseUrl,
    });
    if (nextFront !== row.front_image_url || nextBack !== row.back_image_url) {
      await db.query(
        `UPDATE model_outfit_combos
         SET front_image_url = $2, back_image_url = $3, updated_at = NOW()
         WHERE id = $1::uuid`,
        [row.id, nextFront, nextBack],
      );
      repairedCount += 1;
    }
  }

  const productsRes = await db.query<{
    id: string;
    slug: string;
    gender_affinity: string | null;
    accessory_cutout_url: string | null;
    fabric_closeup_url: string | null;
  }>(
    `SELECT id, slug, gender_affinity, accessory_cutout_url, fabric_closeup_url
     FROM products
     WHERE accessory_cutout_url IS NOT NULL OR fabric_closeup_url IS NOT NULL`,
  );
  for (const row of productsRes.rows) {
    const nextCutout = normalizeModelStylingAssetUrl(row.accessory_cutout_url, {
      kind: 'accessory_cutout',
      slug: row.slug,
      gender: row.gender_affinity,
      minioPublicBaseUrl,
    });
    const nextFabric = normalizeModelStylingAssetUrl(row.fabric_closeup_url, {
      kind: 'fabric_closeup',
      slug: row.slug,
      gender: row.gender_affinity,
      minioPublicBaseUrl,
    });
    if (nextCutout !== row.accessory_cutout_url || nextFabric !== row.fabric_closeup_url) {
      await db.query(
        `UPDATE products
         SET accessory_cutout_url = $2, fabric_closeup_url = $3, updated_at = NOW()
         WHERE id = $1::uuid`,
        [row.id, nextCutout, nextFabric],
      );
      repairedCount += 1;
    }
  }

  const variantsRes = await db.query<{
    id: string;
    lookbook_main_url: string | null;
    product_slug: string;
    gender_affinity: string | null;
    gender: string | null;
  }>(
    `SELECT v.id, v.lookbook_main_url, p.slug AS product_slug, p.gender_affinity, p.gender
     FROM product_variants v
     JOIN products p ON p.id = v.product_id
     WHERE v.lookbook_main_url IS NOT NULL`,
  );
  for (const row of variantsRes.rows) {
    const nextLookbook = normalizeModelStylingAssetUrl(row.lookbook_main_url, {
      kind: 'product_image',
      slug: row.product_slug,
      gender: row.gender_affinity ?? row.gender,
      minioPublicBaseUrl,
    });
    if (nextLookbook !== row.lookbook_main_url) {
      await db.query(`UPDATE product_variants SET lookbook_main_url = $2 WHERE id = $1::uuid`, [
        row.id,
        nextLookbook,
      ]);
      repairedCount += 1;
    }
  }

  return repairedCount;
}

export async function backfillProductModelStylingColumns(
  db: AtelierDbClient,
): Promise<number> {
  const res = await db.query<{
    id: string;
    name: string;
    slug: string;
    gender: string | null;
    fabric_composition: string | null;
    fabric_composition_vi: string | null;
    tryon_garment_category: string | null;
    category_slug: string | null;
    category_name: string | null;
  }>(
    `SELECT
       p.id, p.name, p.slug, p.gender, p.fabric_composition, p.fabric_composition_vi,
       p.tryon_garment_category, c.slug AS category_slug, c.name AS category_name
     FROM products p
     LEFT JOIN categories c ON c.id = p.category_id
     WHERE p.outfit_slot IS NULL`,
  );

  let updatedCount = 0;
  for (const row of res.rows) {
    const slotInput = [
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

    const outfitSlot = mapGarmentToOutfitSlot(slotInput);
    const genderAffinity = inferDefaultGenderAffinity({
      loaiTrangPhuc: row.category_name ?? row.category_slug ?? undefined,
      title: `${row.name ?? ''} ${row.slug ?? ''}`.trim(),
      existingGender: row.gender,
    });
    const fabricCompositionVi =
      row.fabric_composition_vi ??
      (row.fabric_composition ? row.fabric_composition.slice(0, 240) : null);

    await db.query(
      `UPDATE products
       SET outfit_slot = $2,
           gender_affinity = $3,
           fabric_composition_vi = COALESCE(fabric_composition_vi, $4),
           updated_at = NOW()
       WHERE id = $1::uuid AND outfit_slot IS NULL`,
      [row.id, outfitSlot, genderAffinity, fabricCompositionVi],
    );
    updatedCount += 1;
  }

  return updatedCount;
}

async function ensureFallbackCategoryId(
  db: AtelierDbClient,
  categorySlug: string,
): Promise<string> {
  const existing = await db.query<{ id: string }>(
    'SELECT id FROM categories WHERE slug = $1 LIMIT 1',
    [categorySlug],
  );
  if (existing.rows[0]) {
    return existing.rows[0].id;
  }
  const def =
    FALLBACK_CATEGORIES.find((c) => c.slug === categorySlug) ?? FALLBACK_CATEGORIES[0];
  const id = deterministicUuid(`category:${def.slug}`);
  await db.query(
    `INSERT INTO categories (id, slug, name, description, sort_order, is_active)
     VALUES ($1::uuid, $2, $3, $4, $5, TRUE)
     ON CONFLICT (slug) DO NOTHING`,
    [id, def.slug, def.name, def.description, def.sortOrder],
  );
  const resolved = await db.query<{ id: string }>(
    'SELECT id FROM categories WHERE slug = $1 LIMIT 1',
    [def.slug],
  );
  return resolved.rows[0]?.id ?? id;
}

async function ensureRoleProduct(
  db: AtelierDbClient,
  def: FallbackProductDef,
): Promise<{ productId: string; productName: string; inserted: boolean }> {
  const bySlug = await db.query<{ id: string; name: string }>(
    `SELECT id, name FROM products WHERE slug = $1 LIMIT 1`,
    [def.slug],
  );
  if (bySlug.rows[0]) {
    if (def.physicalWidthCm !== null || def.fabricComposition) {
      await db.query(
        `UPDATE products
         SET physical_width_cm = COALESCE(physical_width_cm, $2),
             fabric_composition_vi = COALESCE(fabric_composition_vi, $3),
             outfit_slot = COALESCE(outfit_slot, $4),
             gender_affinity = 'MALE',
             gender = 'MEN',
             status = 'PUBLISHED',
             is_active = TRUE
         WHERE id = $1::uuid`,
        [bySlug.rows[0].id, def.physicalWidthCm, def.fabricComposition, def.outfitSlot],
      );
    }
    return {
      productId: bySlug.rows[0].id,
      productName: bySlug.rows[0].name,
      inserted: false,
    };
  }

  const categoryId = await ensureFallbackCategoryId(db, def.categorySlug);
  const productId = deterministicUuid(`product:${def.slug}`);

  const insertProd = await db.query<{ id: string }>(
    `INSERT INTO products (
       id, category_id, slug, name, subtitle, brand_name, description,
       fabric_composition, fit_type, stretch_level, fabric_weight, gender,
       is_tryon_enabled, tryon_garment_category, min_price_vnd,
       stock_status_summary, status, is_active, occasion_slugs, season_slugs,
       outfit_slot, gender_affinity, fabric_composition_vi, physical_width_cm
     ) VALUES (
       $1::uuid, $2::uuid, $3, $4, $5, 'TryVibe Fashion Store', $6,
       $7::text, 'F3_REGULAR', 'LIGHT', 210, 'MEN',
       $8, $9, $10,
       'IN_STOCK', 'PUBLISHED', TRUE, $11::jsonb, '[]'::jsonb,
       $12, 'MALE', LEFT($7::text, 240), $13
     )
     ON CONFLICT (slug) DO NOTHING
     RETURNING id`,
    [
      productId,
      categoryId,
      def.slug,
      def.name,
      def.subtitle,
      def.description,
      def.fabricComposition,
      def.isTryonEnabled,
      def.tryonGarmentCategory,
      def.salePriceVnd,
      JSON.stringify(def.occasionSlugs),
      def.outfitSlot,
      def.physicalWidthCm,
    ],
  );

  const effectiveRow = await db.query<{ id: string; name: string }>(
    'SELECT id, name FROM products WHERE slug = $1 LIMIT 1',
    [def.slug],
  );
  const finalProductId = effectiveRow.rows[0]?.id ?? productId;
  const finalProductName = effectiveRow.rows[0]?.name ?? def.name;

  const variantId = deterministicUuid(`variant:${def.slug}:0`);
  await db.query(
    `INSERT INTO product_variants (
       id, product_id, color_name, color_family, color_hex, lookbook_main_url
     ) VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6)
     ON CONFLICT (id) DO NOTHING`,
    [
      variantId,
      finalProductId,
      def.colorName,
      def.colorFamily,
      def.colorHex,
      def.lookbookMainUrl,
    ],
  );

  for (const sizeCode of def.sizes) {
    const skuId = deterministicUuid(`sku:${def.slug}:0:${sizeCode}`);
    const skuCode = `AT-${def.skuPrefix}-C1-${sizeCode}`;
    await db.query(
      `INSERT INTO skus (
         id, variant_id, sku_code, size_code, base_price_vnd, sale_price_vnd,
         cost_price_vnd, weight_grams, in_stock, is_active, is_returnable,
         color_family, color_hex
       ) VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, 0, 320, TRUE, TRUE, TRUE, $7, $8)
       ON CONFLICT (sku_code) DO NOTHING`,
      [
        skuId,
        variantId,
        skuCode,
        sizeCode,
        def.basePriceVnd,
        def.salePriceVnd,
        def.colorFamily,
        def.colorHex,
      ],
    );
  }

  return {
    productId: finalProductId,
    productName: finalProductName,
    inserted: insertProd.rows.length > 0,
  };
}

/**
 * Seeds Male-only studio models (`ATELIER_MALE_01`, `ATELIER_MALE_02`),
 * 4 `PUBLISHED` Men's lookbook presets, and synced `model_outfit_combos` rows.
 */
export async function seedModelStylingDefaults(
  db: AtelierDbClient,
): Promise<ModelStylingSeedSummary> {
  const productsBackfilled = await backfillProductModelStylingColumns(db);

  const resolvedRoles = new Map<
    FallbackProductDef['roleKey'],
    { productId: string; productName: string }
  >();
  let fallbackProductsInserted = 0;

  for (const def of FALLBACK_PRODUCTS) {
    const res = await ensureRoleProduct(db, def);
    resolvedRoles.set(def.roleKey, {
      productId: res.productId,
      productName: res.productName,
    });
    if (res.inserted) {
      fallbackProductsInserted += 1;
    }
  }

  const maleShirt = resolvedRoles.get('maleShirt')!;
  const malePolo = resolvedRoles.get('malePolo')!;
  const maleTrouser = resolvedRoles.get('maleTrouser')!;
  const maleJeans = resolvedRoles.get('maleJeans')!;
  const maleBlazer = resolvedRoles.get('maleBlazer')!;
  const maleWindbreaker = resolvedRoles.get('maleWindbreaker')!;
  const accessoryBelt = resolvedRoles.get('accessoryBelt')!;
  const accessoryBackpack = resolvedRoles.get('accessoryBackpack')!;

  const openPoseMale = JSON.stringify({
    format: 'openpose-18',
    posture: 'standing-front-yame-male',
    left_shoulder: { xPct: 37, yPct: 20 },
    right_shoulder: { xPct: 63, yPct: 20 },
    left_hip: { xPct: 42, yPct: 47 },
    right_hip: { xPct: 58, yPct: 47 },
    left_knee: { xPct: 44, yPct: 73 },
    right_knee: { xPct: 56, yPct: 73 },
  });

  await db.query(
    `INSERT INTO studio_models (
       id, code, display_name_vi, gender, height_cm, weight_kg, stats_label_vi,
       base_front_image_url, base_back_image_url, pose_keypoints_jsonb,
       foreground_hand_mask_url, accessory_anchors_jsonb,
       default_companion_top_id, default_companion_bottom_id,
       is_default, is_active, sort_order
     ) VALUES (
       $1::uuid, $2, 'Người Mẫu Nam YaMe Chuẩn F3', $3, 178, 70, 'NGƯỜI MẪU NAM · 178 CM · 70 KG',
       $4, $5, $6::jsonb, NULL, $7::jsonb, $8::uuid, $9::uuid,
       TRUE, TRUE, 1
     )
     ON CONFLICT (code) DO UPDATE SET
       display_name_vi = EXCLUDED.display_name_vi,
       gender = 'MALE',
       stats_label_vi = EXCLUDED.stats_label_vi,
       base_front_image_url = EXCLUDED.base_front_image_url,
       base_back_image_url = EXCLUDED.base_back_image_url,
       accessory_anchors_jsonb = EXCLUDED.accessory_anchors_jsonb,
       default_companion_top_id = EXCLUDED.default_companion_top_id,
       default_companion_bottom_id = EXCLUDED.default_companion_bottom_id,
       is_default = TRUE,
       is_active = TRUE,
       sort_order = 1`,
    [
      STUDIO_MODEL_MALE_ID,
      STUDIO_MODEL_MALE_CODE,
      ModelGender.MALE,
      DEFAULT_STUDIO_LOOK_ASSETS.maleFront,
      DEFAULT_STUDIO_LOOK_ASSETS.maleBack,
      openPoseMale,
      JSON.stringify(MALE_ACCESSORY_ANCHORS),
      maleShirt.productId,
      maleTrouser.productId,
    ],
  );

  await db.query(
    `INSERT INTO studio_models (
       id, code, display_name_vi, gender, height_cm, weight_kg, stats_label_vi,
       base_front_image_url, base_back_image_url, pose_keypoints_jsonb,
       foreground_hand_mask_url, accessory_anchors_jsonb,
       default_companion_top_id, default_companion_bottom_id,
       is_default, is_active, sort_order
     ) VALUES (
       $1::uuid, $2, 'Người Mẫu Nam YaMe Gọn F2', $3, 173, 65, 'NGƯỜI MẪU NAM · 173 CM · 65 KG',
       $4, $5, $6::jsonb, NULL, $7::jsonb, $8::uuid, $9::uuid,
       FALSE, FALSE, 2
     )
     ON CONFLICT (code) DO UPDATE SET
       display_name_vi = EXCLUDED.display_name_vi,
       gender = 'MALE',
       stats_label_vi = EXCLUDED.stats_label_vi,
       base_front_image_url = EXCLUDED.base_front_image_url,
       base_back_image_url = EXCLUDED.base_back_image_url,
       default_companion_top_id = COALESCE(studio_models.default_companion_top_id, EXCLUDED.default_companion_top_id),
       default_companion_bottom_id = COALESCE(studio_models.default_companion_bottom_id, EXCLUDED.default_companion_bottom_id),
       is_default = FALSE,
       is_active = FALSE,
       sort_order = 2`,
    [
      STUDIO_MODEL_MALE_02_ID,
      STUDIO_MODEL_MALE_02_CODE,
      ModelGender.MALE,
      DEFAULT_STUDIO_LOOK_ASSETS.maleFront,
      DEFAULT_STUDIO_LOOK_ASSETS.maleBack,
      openPoseMale,
      JSON.stringify(MALE_ACCESSORY_ANCHORS),
      malePolo.productId,
      maleJeans.productId,
    ],
  );

  const modelsRes = await db.query<{ id: string; code: string }>(
    `SELECT id, code FROM studio_models WHERE code IN ($1, $2)`,
    [STUDIO_MODEL_MALE_CODE, STUDIO_MODEL_MALE_02_CODE],
  );
  const maleModelId =
    modelsRes.rows.find((m) => m.code === STUDIO_MODEL_MALE_CODE)?.id ??
    STUDIO_MODEL_MALE_ID;
  const secondaryMaleModelId =
    modelsRes.rows.find((m) => m.code === STUDIO_MODEL_MALE_02_CODE)?.id ??
    STUDIO_MODEL_MALE_02_ID;

  interface SeedPresetSpec {
    slug: string;
    presetCode: string;
    titleVi: string;
    descriptionVi: string;
    occasionTag: OutfitOccasion;
    outfitGroupId: string;
    studioModelId: string;
    frontImageUrl: string;
    slots: OutfitSlotAssignmentDto;
    hotspots: OutfitHotspotPinDto[];
    suggestedSwaps: Array<{ slot: OutfitSlot; productId: string; reasonVi: string }>;
    sortOrder: number;
  }

  const presetSpecs: readonly SeedPresetSpec[] = [
    {
      slug: 'cong-so-nam-so-mi-oxford-blazer',
      presetCode: 'PRESET_CONG_SO_NAM_01',
      titleVi: 'Công Sở Lịch Lãm · Sơ Mi Oxford & Quần Tây Smart-Casual',
      descriptionVi: 'Bản phối công sở nam gọn gàng với sơ mi Oxford chống nhăn phối cùng quần tây giữ ly tôn dáng.',
      occasionTag: OutfitOccasion.CONG_SO,
      outfitGroupId: 'grp-cong-so-nam',
      studioModelId: maleModelId,
      frontImageUrl: DEFAULT_STUDIO_LOOK_ASSETS.presetCongSo,
      slots: {
        topProductId: maleShirt.productId,
        bottomProductId: maleTrouser.productId,
        outerwearProductId: null,
        onePieceProductId: null,
        accessoryProductId: accessoryBelt.productId,
      },
      hotspots: [
        { slot: OutfitSlot.TOP, productId: maleShirt.productId, pinXPct: 50, pinYPct: 31, labelVi: maleShirt.productName },
        { slot: OutfitSlot.BOTTOM, productId: maleTrouser.productId, pinXPct: 51, pinYPct: 65, labelVi: maleTrouser.productName },
      ],
      suggestedSwaps: [
        { slot: OutfitSlot.TOP, productId: malePolo.productId, reasonVi: 'Đổi sang Polo dệt kim Pique cho ngày thứ Sáu năng động' },
        { slot: OutfitSlot.OUTERWEAR, productId: maleBlazer.productId, reasonVi: 'Khoác thêm Blazer dáng suông lịch lãm khi họp đối tác' },
      ],
      sortOrder: 1,
    },
    {
      slug: 'dao-pho-nam-polo-pique-jeans-slim',
      presetCode: 'PRESET_DAO_PHO_NAM_01',
      titleVi: 'Dạo Phố Cuối Tuần · Polo Dệt Kim & Jeans Co Giãn',
      descriptionVi: 'Set đồ nam gọn gàng thoải mái với áo Polo bông Ai Cập, quần Jeans Denim 12oz và Balo Cordura.',
      occasionTag: OutfitOccasion.DAO_PHO,
      outfitGroupId: 'grp-dao-pho-nam',
      studioModelId: maleModelId,
      frontImageUrl: DEFAULT_STUDIO_LOOK_ASSETS.presetDaoPho,
      slots: {
        topProductId: malePolo.productId,
        bottomProductId: maleJeans.productId,
        outerwearProductId: null,
        onePieceProductId: null,
        accessoryProductId: accessoryBackpack.productId,
      },
      hotspots: [
        { slot: OutfitSlot.TOP, productId: malePolo.productId, pinXPct: 50, pinYPct: 33, labelVi: malePolo.productName },
        { slot: OutfitSlot.BOTTOM, productId: maleJeans.productId, pinXPct: 51, pinYPct: 64, labelVi: maleJeans.productName },
      ],
      suggestedSwaps: [
        { slot: OutfitSlot.OUTERWEAR, productId: maleWindbreaker.productId, reasonVi: 'Khoác thêm áo gió trượt nước UV50+ khi ra ngoài trời' },
      ],
      sortOrder: 2,
    },
    {
      slug: 'the-thao-nang-dong-nam-polo-quan-dai',
      presetCode: 'PRESET_TIEC_TOI_NAM_01',
      titleVi: 'Thể Thao & Năng Động · Áo Thun Graphic & Quần Lưng Thun',
      descriptionVi: 'Bản phối nam năng động thoáng khí kèm Balo trượt nước cho nhịp sống di chuyển mỗi ngày.',
      occasionTag: OutfitOccasion.TIEC_TOI,
      outfitGroupId: 'grp-tiec-toi-nam',
      studioModelId: maleModelId,
      frontImageUrl: DEFAULT_STUDIO_LOOK_ASSETS.presetTheThao,
      slots: {
        topProductId: malePolo.productId,
        bottomProductId: maleTrouser.productId,
        outerwearProductId: maleBlazer.productId,
        onePieceProductId: null,
        accessoryProductId: accessoryBelt.productId,
      },
      hotspots: [
        { slot: OutfitSlot.TOP, productId: malePolo.productId, pinXPct: 50, pinYPct: 32, labelVi: malePolo.productName },
        { slot: OutfitSlot.BOTTOM, productId: maleTrouser.productId, pinXPct: 51, pinYPct: 65, labelVi: maleTrouser.productName },
        { slot: OutfitSlot.OUTERWEAR, productId: maleBlazer.productId, pinXPct: 63, pinYPct: 30, labelVi: maleBlazer.productName },
      ],
      suggestedSwaps: [],
      sortOrder: 3,
    },
    {
      slug: 'du-lich-nam-khoac-gio-polo-jeans',
      presetCode: 'PRESET_RESORT_NAM_01',
      titleVi: 'Du Lịch & Di Chuyển · Áo Khoác Gió UV50+ & Jeans',
      descriptionVi: 'Bản phối nam thực dụng chống nắng trượt mưa nhẹ cho những chuyến đi xa.',
      occasionTag: OutfitOccasion.RESORT,
      outfitGroupId: 'grp-resort-nam',
      studioModelId: maleModelId,
      frontImageUrl: DEFAULT_STUDIO_LOOK_ASSETS.presetDuLich,
      slots: {
        topProductId: malePolo.productId,
        bottomProductId: maleJeans.productId,
        outerwearProductId: maleWindbreaker.productId,
        onePieceProductId: null,
        accessoryProductId: accessoryBackpack.productId,
      },
      hotspots: [
        { slot: OutfitSlot.TOP, productId: malePolo.productId, pinXPct: 49, pinYPct: 33, labelVi: malePolo.productName },
        { slot: OutfitSlot.BOTTOM, productId: maleJeans.productId, pinXPct: 51, pinYPct: 64, labelVi: maleJeans.productName },
        { slot: OutfitSlot.OUTERWEAR, productId: maleWindbreaker.productId, pinXPct: 63, pinYPct: 29, labelVi: maleWindbreaker.productName },
      ],
      suggestedSwaps: [],
      sortOrder: 4,
    },
  ];

  let presetsEnsured = 0;
  let combosEnsured = 0;

  for (const spec of presetSpecs) {
    const comboHash = computeModelComboHash({
      studioModelId: spec.studioModelId,
      topProductId: spec.slots.topProductId ?? null,
      bottomProductId: spec.slots.bottomProductId ?? null,
      onePieceProductId: null,
      outerwearProductId: spec.slots.outerwearProductId ?? null,
    });

    const comboId = deterministicUuid(`model_outfit_combo:${comboHash}`);
    const comboUpsertRes = await db.query<{ front_image_url: string }>(
      `INSERT INTO model_outfit_combos (
         id, combo_hash, studio_model_id, top_product_id, bottom_product_id,
         one_piece_product_id, outerwear_product_id, front_image_url, back_image_url,
         hotspots_jsonb, render_source, hit_count, is_verified
       ) VALUES (
         $1::uuid, $2, $3::uuid, $4::uuid, $5::uuid,
         NULL, $6::uuid, $7, $8,
         $9::jsonb, $10, 0, TRUE
       )
       ON CONFLICT (combo_hash) DO UPDATE SET
         front_image_url = CASE
           WHEN model_outfit_combos.render_source IN ('ADMIN_PREBAKE', 'USER_ONDEMAND_CACHE')
             OR model_outfit_combos.front_image_url LIKE '%atelier-assets/model-combos/%'
           THEN model_outfit_combos.front_image_url
           ELSE EXCLUDED.front_image_url
         END,
         render_source = CASE
           WHEN model_outfit_combos.render_source IN ('ADMIN_PREBAKE', 'USER_ONDEMAND_CACHE')
             OR model_outfit_combos.front_image_url LIKE '%atelier-assets/model-combos/%'
           THEN model_outfit_combos.render_source
           ELSE EXCLUDED.render_source
         END,
         back_image_url = COALESCE(model_outfit_combos.back_image_url, EXCLUDED.back_image_url),
         hotspots_jsonb = EXCLUDED.hotspots_jsonb,
         is_verified = TRUE,
         updated_at = NOW()
       RETURNING front_image_url`,
      [
        comboId,
        comboHash,
        spec.studioModelId,
        spec.slots.topProductId ?? null,
        spec.slots.bottomProductId ?? null,
        spec.slots.outerwearProductId ?? null,
        spec.frontImageUrl,
        DEFAULT_STUDIO_LOOK_ASSETS.maleBack,
        JSON.stringify(spec.hotspots),
        ModelComboRenderSource.STUDIO_PHOTO,
      ],
    );
    combosEnsured += 1;

    const syncedComboFrontUrl = comboUpsertRes.rows[0]?.front_image_url;
    const effectivePresetFrontUrl =
      syncedComboFrontUrl &&
      syncedComboFrontUrl.includes('atelier-assets/model-combos/')
        ? syncedComboFrontUrl
        : spec.frontImageUrl;

    const presetId = deterministicUuid(`lookbook_preset:${spec.presetCode}`);
    await db.query(
      `INSERT INTO lookbook_presets (
         id, slug, preset_code, title_vi, description_vi, occasion_tag,
         outfit_group_id, studio_model_id, model_gender, front_image_url,
         back_image_url, slots_jsonb, hotspots_jsonb, suggested_swaps_jsonb,
         combo_hash, status, sort_order
       ) VALUES (
         $1::uuid, $2, $3, $4, $5, $6,
         $7, $8::uuid, 'MALE', $9,
         $10, $11::jsonb, $12::jsonb, $13::jsonb,
         $14, $15, $16
       )
       ON CONFLICT (preset_code) DO UPDATE SET
         title_vi = EXCLUDED.title_vi,
         description_vi = EXCLUDED.description_vi,
         studio_model_id = EXCLUDED.studio_model_id,
         model_gender = 'MALE',
         front_image_url = CASE
           WHEN EXCLUDED.front_image_url LIKE '%atelier-assets/model-combos/%'
           THEN EXCLUDED.front_image_url
           WHEN lookbook_presets.studio_model_id = EXCLUDED.studio_model_id
             AND lookbook_presets.combo_hash = EXCLUDED.combo_hash
             AND lookbook_presets.front_image_url LIKE '%atelier-assets/model-combos/%'
           THEN lookbook_presets.front_image_url
           ELSE EXCLUDED.front_image_url
         END,
         back_image_url = EXCLUDED.back_image_url,
         slots_jsonb = EXCLUDED.slots_jsonb,
         hotspots_jsonb = EXCLUDED.hotspots_jsonb,
         suggested_swaps_jsonb = EXCLUDED.suggested_swaps_jsonb,
         combo_hash = EXCLUDED.combo_hash,
         status = 'PUBLISHED',
         sort_order = EXCLUDED.sort_order,
         updated_at = NOW()`,
      [
        presetId,
        spec.slug,
        spec.presetCode,
        spec.titleVi,
        spec.descriptionVi,
        spec.occasionTag,
        spec.outfitGroupId,
        spec.studioModelId,
        effectivePresetFrontUrl,
        DEFAULT_STUDIO_LOOK_ASSETS.maleBack,
        JSON.stringify(spec.slots),
        JSON.stringify(spec.hotspots),
        JSON.stringify(spec.suggestedSwaps),
        comboHash,
        LookbookPresetStatus.PUBLISHED,
        spec.sortOrder,
      ],
    );
    presetsEnsured += 1;
  }

  const repairedAssetUrls = await repairLegacyModelStylingAssetUrls(db);

  return {
    productsBackfilled,
    fallbackProductsInserted,
    studioModelsEnsured: 2,
    presetsEnsured,
    combosEnsured,
    repairedAssetUrls,
    maleModelId,
    secondaryMaleModelId,
  };
}
