import {
  RMA_CUSTOMER_NOTE_MAX_LEN,
  RmaExchangeMode,
  RmaReasonCode,
  RmaType,
  truncateRmaCustomerNote,
  type ProductSpuDto,
} from '@atelier/contracts';
import { sanitizeSafeMediaUrl } from '@/lib/media-url';

export const RMA_TYPE_LABELS_VI: Record<RmaType, string> = {
  [RmaType.SIZE_EXCHANGE]: 'Đổi kích cỡ',
  [RmaType.COLOR_EXCHANGE]: 'Đổi màu sắc',
  [RmaType.RETURN_REFUND]: 'Trả & Hoàn tiền',
  [RmaType.WARRANTY_REPAIR]: 'Bảo hành sửa chữa 365 ngày',
};

export const RMA_UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const CANONICAL_SIZE_ORDER = [
  'XS',
  'S',
  'M',
  'L',
  'XL',
  'XXL',
  '28',
  '29',
  '30',
  '31',
  '32',
  '33',
  '34',
  '35',
  '36',
  '39',
  '40',
  '41',
  '42',
  '43',
  '44',
  '45',
  '38-39',
  '40-41',
  '42-43',
  '44-45',
  '8ML',
  '50ML',
  '100ML',
  'COMBO_3',
  'COMBO_5',
  'FREESIZE',
] as const;

const MAX_RMA_EVIDENCE_URLS = 6;

export interface ExchangeSkuInput {
  id: string;
  skuCode: string;
  sizeCode?: string;
  sizeName?: string;
  colorName: string;
  colorHex?: string | null;
  variantId?: string;
  salePriceVnd?: number;
  basePriceVnd?: number;
  unitPriceVnd?: number;
  inStock?: boolean;
  availableQty?: number | null;
  isActive?: boolean;
}

export interface EligibleExchangeSku {
  id: string;
  skuCode: string;
  sizeCode: string;
  sizeName: string;
  colorName: string;
  colorHex: string | null;
  variantId?: string;
  unitPriceVnd: number;
  inStock: boolean;
  availableQty: number | null;
  priceDiffVnd: number;
  matchesStrictPreference: boolean;
}

export interface FilterExchangeSkusOptions {
  currentColorName?: string | null;
  currentVariantId?: string | null;
  currentSizeCode?: string | null;
  currentUnitPriceVnd?: number | null;
}

export interface BuildCreateRmaPayloadInput {
  orderItemId: string;
  qty?: number;
  type: RmaType;
  exchangeMode?: RmaExchangeMode;
  reasonCode?: RmaReasonCode;
  targetSkuId?: string | null;
  customerNote?: string | null;
  evidencePhotoUrls?: readonly string[];
}

export interface CreateRmaRequestPayload {
  orderItemId: string;
  qty: number;
  type: RmaType;
  exchangeMode: RmaExchangeMode;
  reasonCode: RmaReasonCode;
  targetSkuId?: string;
  customerNote: string;
  evidencePhotoUrls: string[];
}

export type BuildCreateRmaPayloadResult =
  | { ok: true; payload: CreateRmaRequestPayload }
  | { ok: false; error: string };

export function isValidRmaUuid(value: unknown): value is string {
  return typeof value === 'string' && RMA_UUID_REGEX.test(value.trim());
}

export function requiresTargetSku(type: RmaType): boolean {
  return type === RmaType.SIZE_EXCHANGE || type === RmaType.COLOR_EXCHANGE;
}

function normalizeColorKey(raw: string | null | undefined): string {
  if (!raw) return '';
  return raw.normalize('NFC').trim().toLowerCase().replace(/\s+/g, ' ');
}

function resolveSkuUnitPriceVnd(sku: ExchangeSkuInput | undefined): number {
  if (!sku) return 0;
  if (
    typeof sku.salePriceVnd === 'number' &&
    Number.isFinite(sku.salePriceVnd) &&
    sku.salePriceVnd > 0
  ) {
    return Math.round(sku.salePriceVnd);
  }
  if (
    typeof sku.unitPriceVnd === 'number' &&
    Number.isFinite(sku.unitPriceVnd) &&
    sku.unitPriceVnd > 0
  ) {
    return Math.round(sku.unitPriceVnd);
  }
  if (
    typeof sku.basePriceVnd === 'number' &&
    Number.isFinite(sku.basePriceVnd) &&
    sku.basePriceVnd >= 0
  ) {
    return Math.round(sku.basePriceVnd);
  }
  return 0;
}

function getSizeSortRank(sizeCode: string): number {
  const normalized = sizeCode.trim().toUpperCase();
  const idx = CANONICAL_SIZE_ORDER.indexOf(
    normalized as (typeof CANONICAL_SIZE_ORDER)[number],
  );
  return idx === -1 ? CANONICAL_SIZE_ORDER.length : idx;
}

export function extractProductSkusForExchange(
  product: ProductSpuDto,
  availabilityBySkuId?: Record<
    string,
    { availableQty?: number | null; inStock?: boolean }
  >,
): ExchangeSkuInput[] {
  const out: ExchangeSkuInput[] = [];
  for (const variant of product.variants ?? []) {
    for (const sku of variant.skus ?? []) {
      const avail = availabilityBySkuId?.[sku.id];
      const hasKnownQty =
        typeof avail?.availableQty === 'number' &&
        Number.isFinite(avail.availableQty);
      const availableQty = hasKnownQty
        ? Math.max(0, Math.floor(avail.availableQty as number))
        : sku.inStock === false
          ? 0
          : null;
      const inStock =
        availableQty !== null
          ? availableQty > 0
          : typeof avail?.inStock === 'boolean'
            ? avail.inStock
            : Boolean(sku.inStock);

      out.push({
        id: sku.id,
        skuCode: sku.skuCode,
        sizeCode: sku.sizeCode,
        sizeName: sku.sizeCode,
        colorName: variant.colorName,
        colorHex: variant.colorHex ?? sku.colorHex ?? null,
        variantId: variant.id,
        salePriceVnd: sku.salePriceVnd,
        basePriceVnd: sku.basePriceVnd,
        inStock,
        availableQty,
        isActive: true,
      });
    }
  }
  return out;
}

export function filterEligibleExchangeSkus(
  skus: readonly ExchangeSkuInput[],
  currentSkuId: string,
  type: RmaType,
  options?: FilterExchangeSkusOptions,
): EligibleExchangeSku[] {
  if (!requiresTargetSku(type)) {
    return [];
  }

  const normalizedCurrentSkuId = currentSkuId.trim();
  const currentSku = skus.find((sku) => sku.id.trim() === normalizedCurrentSkuId);

  const referenceColor = normalizeColorKey(
    options?.currentColorName ?? currentSku?.colorName,
  );
  const referenceVariantId = (
    options?.currentVariantId ??
    currentSku?.variantId ??
    ''
  ).trim();
  const referenceSize = (
    options?.currentSizeCode ??
    currentSku?.sizeCode ??
    currentSku?.sizeName ??
    ''
  )
    .trim()
    .toUpperCase();

  const hasExplicitReferencePrice =
    typeof options?.currentUnitPriceVnd === 'number' &&
    Number.isFinite(options.currentUnitPriceVnd);
  const hasReferencePrice = hasExplicitReferencePrice || Boolean(currentSku);
  const referencePriceVnd = hasExplicitReferencePrice
    ? Math.max(0, Math.round(options!.currentUnitPriceVnd as number))
    : resolveSkuUnitPriceVnd(currentSku);

  const seenIds = new Set<string>();
  const allCandidates: Array<{
    sku: EligibleExchangeSku;
    strictMatch: boolean;
  }> = [];

  for (const raw of skus) {
    if (raw.isActive === false) continue;
    const id = raw.id.trim();
    if (!isValidRmaUuid(id) || id === normalizedCurrentSkuId || seenIds.has(id)) {
      continue;
    }
    seenIds.add(id);

    const sizeCode = (raw.sizeCode ?? raw.sizeName ?? '').trim() || 'FREESIZE';
    const sizeName = (raw.sizeName ?? raw.sizeCode ?? '').trim() || sizeCode;
    const colorName = (raw.colorName ?? '').trim() || 'Mặc định';
    const unitPriceVnd = resolveSkuUnitPriceVnd(raw);
    const priceDiffVnd = hasReferencePrice ? unitPriceVnd - referencePriceVnd : 0;

    const availableQty =
      typeof raw.availableQty === 'number' && Number.isFinite(raw.availableQty)
        ? Math.max(0, Math.floor(raw.availableQty))
        : raw.inStock === false
          ? 0
          : null;
    const inStock =
      availableQty !== null
        ? availableQty > 0 && raw.inStock !== false
        : raw.inStock !== false;

    const candidateVariantId = raw.variantId?.trim() || '';
    const candidateColor = normalizeColorKey(colorName);
    const hasColorReference = Boolean(referenceVariantId || referenceColor);
    const isSameColor =
      (Boolean(referenceVariantId) &&
        Boolean(candidateVariantId) &&
        candidateVariantId === referenceVariantId) ||
      (Boolean(referenceColor) &&
        Boolean(candidateColor) &&
        candidateColor === referenceColor);

    let strictMatch = true;
    if (hasColorReference) {
      strictMatch =
        type === RmaType.SIZE_EXCHANGE ? isSameColor : !isSameColor;
    }

    allCandidates.push({
      sku: {
        id,
        skuCode: raw.skuCode.trim(),
        sizeCode,
        sizeName,
        colorName,
        colorHex: raw.colorHex ?? null,
        variantId: candidateVariantId || undefined,
        unitPriceVnd,
        inStock,
        availableQty,
        priceDiffVnd,
        matchesStrictPreference: strictMatch,
      },
      strictMatch,
    });
  }

  const strictList = allCandidates
    .filter((entry) => entry.strictMatch)
    .map((entry) => entry.sku);

  const selected =
    strictList.length > 0
      ? strictList
      : allCandidates.map((entry) => ({
          ...entry.sku,
          matchesStrictPreference: false,
        }));

  return selected.sort((a, b) => {
    if (a.inStock !== b.inStock) {
      return a.inStock ? -1 : 1;
    }
    if (type === RmaType.COLOR_EXCHANGE && referenceSize) {
      const aSameSize = a.sizeCode.trim().toUpperCase() === referenceSize;
      const bSameSize = b.sizeCode.trim().toUpperCase() === referenceSize;
      if (aSameSize !== bSameSize) {
        return aSameSize ? -1 : 1;
      }
    }
    const rankA = getSizeSortRank(a.sizeCode);
    const rankB = getSizeSortRank(b.sizeCode);
    if (rankA !== rankB) return rankA - rankB;
    const colorCmp = a.colorName.localeCompare(b.colorName, 'vi');
    if (colorCmp !== 0) return colorCmp;
    return a.skuCode.localeCompare(b.skuCode);
  });
}

export function pickDefaultTargetSkuId(
  eligible: readonly EligibleExchangeSku[],
): string {
  const firstInStock = eligible.find((sku) => sku.inStock);
  return firstInStock?.id ?? '';
}

export function formatExchangePriceDiffVi(priceDiffVnd: number): string {
  if (!Number.isFinite(priceDiffVnd) || Math.round(priceDiffVnd) === 0) {
    return 'Không đổi giá';
  }
  const rounded = Math.round(priceDiffVnd);
  const formatted = new Intl.NumberFormat('vi-VN').format(Math.abs(rounded));
  return rounded > 0 ? `+${formatted}₫` : `-${formatted}₫`;
}

export function formatExchangeStockVi(
  sku: Pick<EligibleExchangeSku, 'inStock' | 'availableQty'>,
): string {
  if (!sku.inStock || sku.availableQty === 0) {
    return 'Hết hàng';
  }
  if (typeof sku.availableQty === 'number' && sku.availableQty > 0) {
    return `Còn ${sku.availableQty} sp`;
  }
  return 'Còn hàng';
}

export function formatExchangeSkuOptionLabel(sku: EligibleExchangeSku): string {
  return `Size ${sku.sizeName} · ${sku.colorName} · ${sku.skuCode} · ${formatExchangeStockVi(sku)} · ${formatExchangePriceDiffVi(sku.priceDiffVnd)}`;
}

export function buildCreateRmaPayload(
  input: BuildCreateRmaPayloadInput,
): BuildCreateRmaPayloadResult {
  const orderItemId = input.orderItemId.trim();
  if (!orderItemId) {
    return {
      ok: false,
      error: 'Vui lòng chọn thiết kế trong đơn hàng cần đổi / trả.',
    };
  }

  const qty =
    typeof input.qty === 'number' && Number.isInteger(input.qty) && input.qty > 0
      ? input.qty
      : 1;

  const needsTargetSku = requiresTargetSku(input.type);
  const normalizedTargetSkuId =
    typeof input.targetSkuId === 'string' ? input.targetSkuId.trim() : '';

  if (needsTargetSku) {
    if (!normalizedTargetSkuId) {
      return {
        ok: false,
        error:
          'Vui lòng chọn size / màu muốn đổi trước khi gửi yêu cầu đổi hàng.',
      };
    }
    if (!isValidRmaUuid(normalizedTargetSkuId)) {
      return {
        ok: false,
        error:
          'Phiên bản (SKU) muốn đổi không hợp lệ. Vui lòng chọn lại size / màu khả dụng.',
      };
    }
  }

  const isNonExchangeRma =
    input.type === RmaType.RETURN_REFUND ||
    input.type === RmaType.WARRANTY_REPAIR;
  const exchangeMode = isNonExchangeRma
    ? RmaExchangeMode.STANDARD_QC
    : (input.exchangeMode ?? RmaExchangeMode.INSTANT_2WAY);
  const reasonCode =
    input.type === RmaType.WARRANTY_REPAIR &&
    input.reasonCode !== RmaReasonCode.LOI_SAN_XUAT &&
    input.reasonCode !== RmaReasonCode.KHAC
      ? RmaReasonCode.LOI_SAN_XUAT
      : (input.reasonCode ?? RmaReasonCode.LOI_SAN_XUAT);

  const customerNote = truncateRmaCustomerNote(
    input.customerNote,
    RMA_CUSTOMER_NOTE_MAX_LEN,
  );

  const evidencePhotoUrls = Array.from(
    new Set(
      (input.evidencePhotoUrls ?? [])
        .map((url) => sanitizeSafeMediaUrl(url))
        .filter((url): url is string => url !== null),
    ),
  ).slice(0, MAX_RMA_EVIDENCE_URLS);

  const payload: CreateRmaRequestPayload = {
    orderItemId,
    qty,
    type: input.type,
    exchangeMode,
    reasonCode,
    ...(needsTargetSku ? { targetSkuId: normalizedTargetSkuId } : {}),
    customerNote,
    evidencePhotoUrls,
  };

  return { ok: true, payload };
}
