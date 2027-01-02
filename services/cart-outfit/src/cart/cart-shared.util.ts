import { randomBytes, randomUUID } from 'node:crypto';
import { HttpStatus } from '@nestjs/common';
import {
  ErrorCode,
  isValidUuid,
  OutfitSlot,
  OutfitSlotSchema,
  toIso,
  type CartDto,
  type CartItemDto,
} from '@atelier/contracts';
import type { AtelierDbExecutor } from '@atelier/db-client';
import type {
  CatalogSkuSnapshot,
  UpstreamClientService,
} from '../clients/upstream.client';
import { CartApiException } from '../common/cart-api.exception';
import { computeCartTotals } from './pricing';

const SHARE_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export interface CartOwnerTarget {
  ownerKey: string;
  redisKey: string;
  userId: string | null;
  guestSessionId: string | null;
}

export interface PersistedCartItem {
  id: string;
  skuId: string;
  productId: string;
  variantId: string;
  slot: OutfitSlot | null;
  qty: number;
  bundleGroupId: string | null;
  fromAiTryon: boolean;
  createdAt: string;
}

export interface PersistedCartState {
  cartId: string | null;
  ownerKey: string;
  userId: string | null;
  guestSessionId: string | null;
  packagingOptionId: string | null;
  giftNote: string;
  items: PersistedCartItem[];
  updatedAt: string;
}

export interface CartRow {
  id: string;
  owner_key: string;
  user_id: string | null;
  guest_session_id: string | null;
  packaging_option_id: string | null;
  gift_note: string | null;
  updated_at: Date | string;
}

export interface CartItemRow {
  id: string;
  cart_id: string;
  sku_id: string;
  product_id: string;
  variant_id: string;
  slot: string | null;
  qty: number;
  bundle_group_id: string | null;
  from_ai_tryon: boolean;
  created_at: Date | string;
}

export interface CartItemWithSnapshotRow extends CartItemRow {
  unit_price_vnd_snapshot: number | null;
  title_snapshot: string | null;
  size_code_snapshot: string | null;
  color_name_snapshot: string | null;
  image_url_snapshot: string | null;
}

export interface ResolvedSkuAndStockBatch {
  catalogReachable: boolean;
  skus: Map<string, CatalogSkuSnapshot>;
  inventoryReachable: boolean;
  availability: Map<
    string,
    { availableQty: number; inStock: boolean; lowStockWarning: boolean }
  >;
}

export function generateOutfitShareCode(prefix: 'ATEL' | 'STYL'): string {
  const bytes = randomBytes(6);
  let suffix = '';
  for (let i = 0; i < 6; i += 1) {
    suffix += SHARE_CODE_ALPHABET[bytes[i]! % SHARE_CODE_ALPHABET.length];
  }
  return `${prefix}${suffix}`;
}

export function normalizeCartSlot(
  raw: string | null | undefined,
  allowNull = false,
): OutfitSlot | null {
  if (!raw) {
    return allowNull ? null : OutfitSlot.TOP;
  }
  const parsed = OutfitSlotSchema.safeParse(raw);
  return parsed.success ? parsed.data : OutfitSlot.TOP;
}

export function buildEmptyPersistedCartState(owner: CartOwnerTarget): PersistedCartState {
  return {
    cartId: null,
    ownerKey: owner.ownerKey,
    userId: owner.userId,
    guestSessionId: owner.guestSessionId,
    packagingOptionId: null,
    giftNote: '',
    items: [],
    updatedAt: new Date().toISOString(),
  };
}

export function mapCartItemRowToPersisted(row: CartItemRow): PersistedCartItem {
  return {
    id: row.id,
    skuId: row.sku_id,
    productId: row.product_id,
    variantId: row.variant_id,
    slot: normalizeCartSlot(row.slot, true),
    qty: Number(row.qty),
    bundleGroupId: row.bundle_group_id ?? null,
    fromAiTryon: Boolean(row.from_ai_tryon),
    createdAt: toIso(row.created_at),
  };
}

export async function ensureLockedCartRow(
  tx: AtelierDbExecutor,
  owner: CartOwnerTarget,
): Promise<CartRow> {
  const existing = await tx.query<CartRow>(
    `
    SELECT id, owner_key, user_id, guest_session_id, packaging_option_id, gift_note, updated_at
    FROM carts
    WHERE owner_key = $1
    FOR UPDATE
    `,
    [owner.ownerKey],
  );
  if (existing.rows[0]) {
    return existing.rows[0];
  }

  const cartId = randomUUID();
  const inserted = await tx.query<CartRow>(
    `
    INSERT INTO carts (id, owner_key, user_id, guest_session_id, packaging_option_id, gift_note, updated_at)
    VALUES ($1, $2, $3, $4, NULL, '', NOW())
    ON CONFLICT (owner_key) DO UPDATE SET updated_at = NOW()
    RETURNING id, owner_key, user_id, guest_session_id, packaging_option_id, gift_note, updated_at
    `,
    [cartId, owner.ownerKey, owner.userId, owner.guestSessionId],
  );
  return inserted.rows[0]!;
}

export async function loadPersistedCartStateFromDb(
  executor: AtelierDbExecutor,
  owner: CartOwnerTarget,
): Promise<PersistedCartState | null> {
  const cartRes = await executor.query<CartRow>(
    `
    SELECT id, owner_key, user_id, guest_session_id, packaging_option_id, gift_note, updated_at
    FROM carts
    WHERE owner_key = $1
    LIMIT 1
    `,
    [owner.ownerKey],
  );
  const cartRow = cartRes.rows[0];
  if (!cartRow) {
    return null;
  }

  const itemsRes = await executor.query<CartItemRow>(
    `
    SELECT id, cart_id, sku_id, product_id, variant_id, slot, qty, bundle_group_id, from_ai_tryon, created_at
    FROM cart_items
    WHERE cart_id = $1
    ORDER BY created_at ASC, id ASC
    `,
    [cartRow.id],
  );

  return {
    cartId: cartRow.id,
    ownerKey: cartRow.owner_key,
    userId: cartRow.user_id ?? owner.userId,
    guestSessionId: cartRow.guest_session_id ?? owner.guestSessionId,
    packagingOptionId: cartRow.packaging_option_id ?? null,
    giftNote: cartRow.gift_note ?? '',
    items: itemsRes.rows.map(mapCartItemRowToPersisted),
    updatedAt: toIso(cartRow.updated_at),
  };
}

export async function resolveUpstreamSkuAndStock(
  upstream: UpstreamClientService,
  skuIds: readonly string[],
  correlationId: string,
  traceparent?: string,
): Promise<ResolvedSkuAndStockBatch> {
  const uniqueIds = Array.from(new Set(skuIds.filter(Boolean)));
  const [skuRes, availRes, flashPrices] = await Promise.all([
    upstream.fetchSkusSnapshot(uniqueIds, correlationId, traceparent),
    upstream.fetchBatchAvailability(uniqueIds, correlationId, traceparent),
    uniqueIds.length > 0 && typeof upstream.fetchActiveFlashPrices === 'function'
      ? upstream.fetchActiveFlashPrices(correlationId, traceparent)
      : new Map<string, number>(),
  ]);
  for (const snap of skuRes.map.values()) {
    snap.effectivePriceVnd = Math.min(
      snap.effectivePriceVnd,
      flashPrices.get(snap.skuId) ?? Infinity,
    );
  }

  const availability = new Map<
    string,
    { availableQty: number; inStock: boolean; lowStockWarning: boolean }
  >();

  for (const skuId of uniqueIds) {
    const live = availRes.map.get(skuId);
    if (live) {
      const availableQty = Math.max(0, Math.trunc(Number(live.availableQty ?? 0)));
      availability.set(skuId, {
        availableQty,
        inStock: Boolean(live.inStock && availableQty > 0),
        lowStockWarning: Boolean(
          live.lowStockWarning || (availableQty > 0 && availableQty <= 3),
        ),
      });
    } else {
      const snap = skuRes.map.get(skuId);
      const fallbackInStock = snap ? snap.inStock : true;
      availability.set(skuId, {
        availableQty: fallbackInStock ? 20 : 0,
        inStock: fallbackInStock,
        lowStockWarning: false,
      });
    }
  }

  return {
    catalogReachable: skuRes.reachable,
    skus: skuRes.map,
    inventoryReachable: availRes.reachable,
    availability,
  };
}

export function assertAuthoritativeCatalogSku(
  skuId: string,
  snap: CatalogSkuSnapshot | undefined,
  catalogReachable: boolean,
  fallbackProductId?: string,
  fallbackVariantId?: string,
): { productId: string; variantId: string } {
  if (snap) {
    return { productId: snap.productId, variantId: snap.variantId };
  }
  if (catalogReachable) {
    throw new CartApiException(
      HttpStatus.NOT_FOUND,
      ErrorCode.NOT_FOUND,
      `Không tìm thấy SKU "${skuId}" trong danh mục sản phẩm. / SKU not found in catalog.`,
      { skuId },
    );
  }
  if (isValidUuid(fallbackProductId) && isValidUuid(fallbackVariantId)) {
    return { productId: fallbackProductId, variantId: fallbackVariantId };
  }
  throw new CartApiException(
    HttpStatus.SERVICE_UNAVAILABLE,
    ErrorCode.DEPENDENCY_UNAVAILABLE,
    'Dịch vụ danh mục tạm thời không khả dụng để xác thực SKU. / Catalog service unavailable to resolve SKU.',
    { skuId },
  );
}

export async function hydratePersistedCartToDto(params: {
  upstream: UpstreamClientService;
  state: PersistedCartState;
  owner: CartOwnerTarget;
  freeShipThresholdVnd: number;
  correlationId: string;
  traceparent?: string;
}): Promise<CartDto> {
  const { upstream, state, owner, freeShipThresholdVnd, correlationId, traceparent } = params;
  const skuIds = state.items.map((item) => item.skuId);
  const [resolved, packagingInfo] = await Promise.all([
    resolveUpstreamSkuAndStock(upstream, skuIds, correlationId, traceparent),
    upstream.resolvePackagingOption(state.packagingOptionId, correlationId, traceparent),
  ]);

  const hydratedItems: CartItemDto[] = state.items.map((item) => {
    const snap = resolved.skus.get(item.skuId);
    const stock = resolved.availability.get(item.skuId) ?? {
      availableQty: snap?.inStock === false ? 0 : 20,
      inStock: snap?.inStock !== false,
      lowStockWarning: false,
    };
    const unitPriceVnd = snap ? snap.effectivePriceVnd : 0;
    return {
      id: item.id,
      skuId: item.skuId,
      productId: snap?.productId || item.productId,
      variantId: snap?.variantId || item.variantId,
      slug: snap?.productSlug || item.productId,
      productName: snap?.productName || 'Thiết kế TryVibe',
      colorName: snap?.colorName || 'Mặc định',
      colorHex: snap?.colorHex || '#1C1410',
      sizeCode: snap?.sizeCode || 'M',
      imageUrl: snap?.imageUrl ?? null,
      slot: item.slot,
      unitPriceVnd,
      qty: item.qty,
      lineTotalVnd: unitPriceVnd * item.qty,
      bundleGroupId: item.bundleGroupId,
      fromAiTryon: item.fromAiTryon,
      availableQty: stock.availableQty,
      inStock: stock.inStock,
      lowStockWarning: stock.lowStockWarning,
    };
  });

  const packagingPriceVnd = packagingInfo ? packagingInfo.priceVnd : 0;
  const totals = computeCartTotals(hydratedItems, packagingPriceVnd, freeShipThresholdVnd);

  return {
    cartKey: owner.redisKey,
    items: hydratedItems,
    packagingOptionId: state.packagingOptionId,
    packagingName: packagingInfo ? packagingInfo.name : null,
    packagingPriceVnd,
    giftNote: state.giftNote || null,
    subtotalVnd: totals.subtotalVnd,
    comboDiscountPct: totals.comboDiscountPct,
    comboDiscountVnd: totals.comboDiscountVnd,
    totalVnd: totals.totalVnd,
    totalQty: totals.totalQty,
    freeShipThresholdVnd: totals.freeShipThresholdVnd,
    remainingForFreeShipVnd: totals.remainingForFreeShipVnd,
    updatedAt: state.updatedAt,
  };
}

export function mapSnapshotRowsToPricingCartItems(
  rows: readonly CartItemWithSnapshotRow[],
  catalogSnapMap: ReadonlyMap<string, CatalogSkuSnapshot>,
  priceOverrideBySku: ReadonlyMap<string, number>,
): CartItemDto[] {
  return rows.map((row) => {
    const storedPrice = Math.max(0, Math.round(Number(row.unit_price_vnd_snapshot ?? 0)));
    const snap = catalogSnapMap.get(row.sku_id);
    const unitPriceVnd =
      storedPrice > 0
        ? storedPrice
        : (priceOverrideBySku.get(row.sku_id) ?? snap?.effectivePriceVnd ?? 0);
    const qty = Number(row.qty);
    return {
      id: row.id,
      skuId: row.sku_id,
      productId: row.product_id,
      variantId: row.variant_id,
      slug: snap?.productSlug || row.product_id,
      productName: row.title_snapshot || snap?.productName || 'Thiết kế TryVibe',
      colorName: row.color_name_snapshot || snap?.colorName || 'Mặc định',
      colorHex: snap?.colorHex || '#1C1410',
      sizeCode: row.size_code_snapshot || snap?.sizeCode || 'M',
      imageUrl: row.image_url_snapshot ?? snap?.imageUrl ?? null,
      slot: normalizeCartSlot(row.slot) ?? OutfitSlot.TOP,
      unitPriceVnd,
      qty,
      lineTotalVnd: unitPriceVnd * qty,
      bundleGroupId: row.bundle_group_id ?? null,
      fromAiTryon: Boolean(row.from_ai_tryon),
      availableQty: Math.max(qty, 1),
      inStock: true,
      lowStockWarning: false,
    };
  });
}
