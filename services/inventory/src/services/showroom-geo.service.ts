import * as crypto from 'node:crypto';
import { HttpStatus, Injectable, Optional } from '@nestjs/common';
import { z } from 'zod';
import {
  computeHaversineDistanceKm,
  DEFAULT_IN_STORE_RESERVATION_POLICY,
  DEFAULT_SHOWROOM_OPENING_HOURS_VI,
  ErrorCode,
  foldVietnameseAscii as foldVietnamese,
  getO2OChannelPolicyMeta,
  InStoreReservationAntiHoardViolationCode,
  isValidUuid,
  SafeHttpUrlSchema,
  ShowroomAvailabilityQuerySchema,
  ShowroomAvailabilityResultSchema,
  ShowroomGeoSchema,
  toIso,
  UpsertShowroomGeoRequestSchema,
  type ErrorCode as ErrorCodeValue,
  type InventoryLedgerReason,
  type OutboundShipItemResult,
  type OutboundShipResponse,
  type ShowroomAvailabilityQuery,
  type ShowroomAvailabilityResult,
  type ShowroomAvailableSkuOption,
  type ShowroomGeo,
  type ShowroomStockBranch,
  type UpsertShowroomGeoRequest,
} from '@atelier/contracts';
import { createLogger } from '@atelier/observability';
import { ApiDomainException, parseWithZod } from '../common/api-exception';
import { InventoryDatabaseService } from '../infra/database.service';
import { InventoryRedisService } from '../infra/redis.service';
import { insertInventoryLedgerRowTx } from './inventory-accounting.util';
import { InventoryService } from './inventory.service';

export const SHOWROOM_STOCK_DISCLAIMER_VI =
  'Tồn kho hiển thị theo thời điểm kiểm tra hiện tại và có thể thay đổi khi bạn ghé showroom.' as const;

export const LOW_STOCK_HOLD_BLOCKED = 'LOW_STOCK_HOLD_BLOCKED' as const;

export const IN_STORE_LEDGER_REASON = {
  HOLD: 'IN_STORE_RESERVE_HOLD',
  RELEASE: 'IN_STORE_RESERVE_RELEASE',
  POS_COMMIT: 'IN_STORE_POS_COMMIT',
} as const;

export const CommitAndShipShowroomStockRequestSchema = z.object({
  warehouseId: z.string().trim().min(1).max(128),
  orderId: z.string().trim().min(1).max(128),
  orderCode: z.string().trim().min(1).max(64).optional(),
  reservationRef: z.string().trim().min(1).max(128),
  items: z
    .array(
      z.object({
        skuId: z.string().trim().min(1).max(128),
        quantity: z.coerce.number().int().positive().max(1000),
        orderItemId: z.string().trim().min(1).max(128).optional(),
      }),
    )
    .min(1)
    .max(50)
    .optional(),
  actorId: z.string().trim().max(160).optional(),
  note: z.string().trim().max(500).optional(),
  idempotencyKey: z.string().trim().min(1).max(160).optional(),
});
export type CommitAndShipShowroomStockInput = z.infer<
  typeof CommitAndShipShowroomStockRequestSchema
>;
export interface CommitAndShipShowroomStockResult {
  completed: boolean;
  idempotentReplay: boolean;
  warehouseId: string;
  warehouseCode: string;
  warehouseName: string;
  reservationRef: string;
  totalCogsVnd: number;
  items: OutboundShipItemResult[];
  completedAt: string;
}

const PROVINCE_ALIAS_MAP: Readonly<Record<string, string>> = {
  hcm: 'ho chi minh',
  tphcm: 'ho chi minh',
  'tp hcm': 'ho chi minh',
  'ho chi minh': 'ho chi minh',
  'tp ho chi minh': 'ho chi minh',
  'thanh pho ho chi minh': 'ho chi minh',
  'sai gon': 'ho chi minh',
  saigon: 'ho chi minh',
  sg: 'ho chi minh',

  hn: 'ha noi',
  'ha noi': 'ha noi',
  hanoi: 'ha noi',
  'tp ha noi': 'ha noi',
  'thanh pho ha noi': 'ha noi',

  dn: 'da nang',
  'da nang': 'da nang',
  danang: 'da nang',
  'tp da nang': 'da nang',
  'thanh pho da nang': 'da nang',

  hp: 'hai phong',
  'hai phong': 'hai phong',
  'tp hai phong': 'hai phong',
  'thanh pho hai phong': 'hai phong',

  ct: 'can tho',
  'can tho': 'can tho',
  'tp can tho': 'can tho',
  'thanh pho can tho': 'can tho',

  bd: 'binh duong',
  'binh duong': 'binh duong',
  'tinh binh duong': 'binh duong',

  dnai: 'dong nai',
  'dong nai': 'dong nai',
  'tinh dong nai': 'dong nai',
};

const DISTRICT_ALIAS_MAP: Readonly<Record<string, string>> = {
  td: 'thu duc',
  'tp thu duc': 'thu duc',
  'thanh pho thu duc': 'thu duc',
  'quan thu duc': 'thu duc',
  'thu duc': 'thu duc',
  'thao dien': 'thu duc',
  q2: 'thu duc',
  'quan 2': 'thu duc',
  q9: 'thu duc',
  'quan 9': 'thu duc',
  'phu my hung': 'quan 7',
};

export { foldVietnamese };

export function normalizeProvinceKey(input: string | null | undefined): string {
  if (!input) {
    return '';
  }
  const folded = foldVietnamese(input);
  if (!folded) {
    return '';
  }
  if (PROVINCE_ALIAS_MAP[folded]) {
    return PROVINCE_ALIAS_MAP[folded];
  }
  const stripped = folded.replace(/^(thanh pho|tp|tinh)\s+/, '').trim();
  return PROVINCE_ALIAS_MAP[stripped] ?? stripped;
}

export function normalizeDistrictKey(input: string | null | undefined): string {
  if (!input) {
    return '';
  }
  const folded = foldVietnamese(input);
  if (!folded) {
    return '';
  }
  if (DISTRICT_ALIAS_MAP[folded]) {
    return DISTRICT_ALIAS_MAP[folded];
  }

  // Normalize numeric district shorthands: "q1", "q 1", "quan 1" -> "quan 1"
  const numericShortMatch = /^(?:q|quan)\s*(\d{1,2})$/.exec(folded);
  if (numericShortMatch) {
    const normalizedNumeric = `quan ${numericShortMatch[1]}`;
    return DISTRICT_ALIAS_MAP[normalizedNumeric] ?? normalizedNumeric;
  }

  // Strip administrative prefixes for named districts (e.g. "quan tan binh" -> "tan binh")
  const stripped = folded
    .replace(/^(?:thanh pho|tp|quan|huyen|thi xa|phuong)\s+/, '')
    .trim();
  if (!stripped || /^\d+$/.test(stripped)) {
    return folded;
  }
  return DISTRICT_ALIAS_MAP[stripped] ?? stripped;
}

export class ShowroomStockHoldError extends ApiDomainException {
  constructor(
    status: HttpStatus,
    code: typeof LOW_STOCK_HOLD_BLOCKED | ErrorCodeValue,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(status, code as unknown as ErrorCodeValue, message, details);
  }
}

export const ListShowroomsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  provinceCity: z.string().trim().max(120).optional(),
  isPublicOnly: z.boolean().optional().default(false),
  search: z.string().trim().max(160).optional(),
});
export type ListShowroomsQuery = z.input<typeof ListShowroomsQuerySchema>;

export interface PaginatedShowroomsResult {
  items: ShowroomGeo[];
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export interface ShowroomAvailabilityQueryInput
  extends Partial<ShowroomAvailabilityQuery> {
  skuIds?: string[];
  districtName?: string;
  provinceCity?: string;
}

const ShowroomStockItemInputSchema = z
  .object({
    skuId: z.string().trim().min(1).max(128),
    quantity: z.coerce.number().int().positive().max(100).optional(),
    qty: z.coerce.number().int().positive().max(100).optional(),
  })
  .refine((v) => v.quantity !== undefined || v.qty !== undefined, {
    message: 'Mỗi dòng SKU cần cung cấp số lượng (quantity).',
  })
  .transform((v) => ({
    skuId: v.skuId,
    quantity: (v.quantity ?? v.qty)!,
  }));

export const HoldShowroomStockRequestSchema = z.object({
  warehouseId: z.string().trim().min(1).max(128),
  items: z
    .array(ShowroomStockItemInputSchema)
    .min(1, 'Cần ít nhất 1 SKU để giữ hàng tại showroom.')
    .max(50),
  minBranchAvailableQty: z.coerce
    .number()
    .int()
    .min(1)
    .max(20)
    .optional()
    .default(DEFAULT_IN_STORE_RESERVATION_POLICY.minBranchAvailableQty),
  reservationRef: z.string().trim().min(1).max(128),
  note: z.string().trim().max(400).optional(),
});
export type HoldShowroomStockInput = {
  warehouseId: string;
  items: Array<{ skuId: string; quantity?: number; qty?: number }>;
  minBranchAvailableQty?: number;
  reservationRef: string;
  note?: string;
};

export interface HeldShowroomStockItemResult {
  skuId: string;
  skuCode: string | null;
  quantity: number;
  previousAvailableQty: number;
  remainingAvailableQty: number;
  reservedQty: number;
  ledgerEntryId: string;
}

export interface HoldShowroomStockResult {
  held: boolean;
  idempotentReplay: boolean;
  warehouseId: string;
  warehouseCode: string;
  warehouseName: string;
  streetAddress: string | null;
  googleMapsUrl: string | null;
  reservationRef: string;
  items: HeldShowroomStockItemResult[];
  heldAt: string;
}

export const ReleaseShowroomStockRequestSchema = z.object({
  warehouseId: z.string().trim().min(1).max(128),
  items: z.array(ShowroomStockItemInputSchema).min(1).max(50).optional(),
  reservationRef: z.string().trim().min(1).max(128),
  reason: z.string().trim().max(120).optional(),
});
export type ReleaseShowroomStockInput = {
  warehouseId: string;
  items?: Array<{ skuId: string; quantity?: number; qty?: number }>;
  reservationRef: string;
  reason?: string;
};

export interface ReleasedShowroomStockItemResult {
  skuId: string;
  skuCode: string | null;
  requestedReleaseQty: number;
  releasedQty: number;
  previousAvailableQty: number;
  remainingAvailableQty: number;
  reservedQty: number;
  ledgerEntryId: string;
}

export interface ReleaseShowroomStockResult {
  released: boolean;
  idempotentReplay: boolean;
  warehouseId: string;
  warehouseCode: string;
  warehouseName: string;
  reservationRef: string;
  reason: string;
  items: ReleasedShowroomStockItemResult[];
  releasedAt: string;
}

interface WarehouseGeoRow {
  id: string;
  code: string;
  name: string;
  type: string;
  province_code: string;
  city: string;
  address: string | null;
  priority: number | string;
  is_active: boolean;
  is_public_showroom: boolean;
  province_city: string;
  district_name: string;
  street_address: string | null;
  google_maps_url: string | null;
  latitude: number | string | null;
  longitude: number | string | null;
  opening_hours_vi: string | null;
  hotline: string | null;
  updated_at: string | Date;
}

interface StockLevelPublicRow {
  sku_id: string;
  warehouse_id: string;
  product_id: string;
  sku_code: string | null;
  available_qty: number | string;
}

interface LockedStockLevelRow {
  sku_id: string;
  warehouse_id: string;
  product_id: string;
  sku_code: string | null;
  available_qty: number | string;
  reserved_qty: number | string;
}

interface InStoreLedgerRow {
  id: string;
  sku_id: string;
  delta_available: number | string;
  delta_reserved: number | string;
  balance_available_after: number | string;
  before_qty: number | string | null;
}

function toNullableFiniteNumber(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function sanitizeGoogleMapsUrl(raw: string | null | undefined): string | null {
  if (!raw || !raw.trim()) {
    return null;
  }
  const parsed = SafeHttpUrlSchema.safeParse(raw.trim());
  return parsed.success ? parsed.data : null;
}

function mergeAndSortItems(
  items: ReadonlyArray<{ skuId: string; quantity: number }>,
): Array<{ skuId: string; quantity: number }> {
  const map = new Map<string, number>();
  for (const item of items) {
    const skuId = item.skuId.trim();
    map.set(skuId, (map.get(skuId) ?? 0) + item.quantity);
  }
  return Array.from(map.entries())
    .map(([skuId, quantity]) => ({ skuId, quantity }))
    .sort((a, b) => a.skuId.localeCompare(b.skuId));
}

function mapWarehouseRowToShowroomGeo(row: WarehouseGeoRow): ShowroomGeo {
  const provinceCity =
    row.province_city?.trim() ||
    row.city?.trim() ||
    row.province_code?.trim() ||
    'Chưa cập nhật';
  const streetAddress = row.street_address?.trim() || row.address?.trim() || null;
  const openingHoursVi =
    row.opening_hours_vi?.trim() || DEFAULT_SHOWROOM_OPENING_HOURS_VI;

  return ShowroomGeoSchema.parse({
    warehouseId: row.id,
    warehouseCode: row.code,
    warehouseName: row.name,
    isPublicShowroom: Boolean(row.is_public_showroom),
    isActive: Boolean(row.is_active),
    provinceCity,
    districtName: row.district_name?.trim() || '',
    streetAddress,
    googleMapsUrl: sanitizeGoogleMapsUrl(row.google_maps_url),
    latitude: toNullableFiniteNumber(row.latitude),
    longitude: toNullableFiniteNumber(row.longitude),
    openingHoursVi,
    hotline: row.hotline?.trim() || null,
    updatedAt: toIso(row.updated_at),
  });
}

@Injectable()
export class ShowroomGeoService {
  private readonly logger = createLogger('@atelier/inventory:showroom-geo');

  constructor(
    private readonly db: InventoryDatabaseService,
    @Optional() private readonly redis?: InventoryRedisService,
    @Optional() private readonly inventoryService?: InventoryService,
  ) {}

  /**
   * Lists warehouses / public showrooms with pagination and diacritic-insensitive filtering.
   * Strictly omits all Layer-5 WAC / COGS / valuation fields.
   */
  async listShowrooms(
    query: ListShowroomsQuery = {},
  ): Promise<PaginatedShowroomsResult> {
    const parsed = parseWithZod(ListShowroomsQuerySchema, query);

    const whereClauses: string[] = [];
    if (parsed.isPublicOnly) {
      whereClauses.push('is_public_showroom = TRUE', 'is_active = TRUE');
    }
    const whereSql =
      whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';

    const res = await this.db.query<WarehouseGeoRow>(
      `SELECT id, code, name, type, province_code, city, address, priority, is_active,
              is_public_showroom, province_city, district_name, street_address,
              google_maps_url, latitude, longitude, opening_hours_vi, hotline, updated_at
       FROM warehouses
       ${whereSql}
       ORDER BY is_public_showroom DESC, priority ASC, code ASC`,
    );

    const filterProvinceKey = parsed.provinceCity
      ? normalizeProvinceKey(parsed.provinceCity)
      : '';
    const searchFolded = parsed.search ? foldVietnamese(parsed.search) : '';

    const filtered = res.rows.filter((row) => {
      if (filterProvinceKey) {
        const rowProvinceKey = normalizeProvinceKey(
          row.province_city || row.city || row.province_code,
        );
        if (rowProvinceKey !== filterProvinceKey) {
          return false;
        }
      }
      if (searchFolded) {
        const haystack = foldVietnamese(
          [
            row.code,
            row.name,
            row.province_city,
            row.city,
            row.district_name,
            row.street_address ?? '',
            row.address ?? '',
          ].join(' '),
        );
        if (!haystack.includes(searchFolded)) {
          return false;
        }
      }
      return true;
    });

    const total = filtered.length;
    const totalPages = total === 0 ? 0 : Math.ceil(total / parsed.limit);
    const offset = (parsed.page - 1) * parsed.limit;
    const items = filtered
      .slice(offset, offset + parsed.limit)
      .map(mapWarehouseRowToShowroomGeo);

    return {
      items,
      total,
      page: parsed.page,
      limit: parsed.limit,
      totalPages,
    };
  }

  /**
   * Updates public showroom geo metadata for a warehouse (by UUID or warehouse code).
   * Validated strictly with `UpsertShowroomGeoRequestSchema`.
   */
  async upsertShowroomGeo(
    warehouseIdOrCode: string,
    input: UpsertShowroomGeoRequest | unknown,
  ): Promise<ShowroomGeo> {
    const parsed = parseWithZod(UpsertShowroomGeoRequestSchema, input);
    const trimmedKey = warehouseIdOrCode.trim();
    if (!trimmedKey) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Thiếu mã hoặc ID kho showroom (warehouseId).',
      );
    }

    const existing = await this.findWarehouseByIdOrCode(trimmedKey);
    if (!existing) {
      throw new ApiDomainException(
        HttpStatus.NOT_FOUND,
        ErrorCode.NOT_FOUND,
        `Không tìm thấy kho/showroom "${warehouseIdOrCode}".`,
      );
    }

    const nextIsPublicShowroom =
      parsed.isPublicShowroom !== undefined
        ? parsed.isPublicShowroom
        : Boolean(existing.is_public_showroom);
    const nextStreetAddress =
      parsed.streetAddress !== undefined
        ? parsed.streetAddress?.trim() || null
        : existing.street_address;
    const nextGoogleMapsUrl =
      parsed.googleMapsUrl !== undefined
        ? parsed.googleMapsUrl?.trim() || null
        : existing.google_maps_url;
    const nextLatitude =
      parsed.latitude !== undefined ? parsed.latitude : toNullableFiniteNumber(existing.latitude);
    const nextLongitude =
      parsed.longitude !== undefined
        ? parsed.longitude
        : toNullableFiniteNumber(existing.longitude);
    const nextOpeningHoursVi =
      parsed.openingHoursVi !== undefined
        ? parsed.openingHoursVi?.trim() || DEFAULT_SHOWROOM_OPENING_HOURS_VI
        : existing.opening_hours_vi?.trim() || DEFAULT_SHOWROOM_OPENING_HOURS_VI;
    const nextHotline =
      parsed.hotline !== undefined
        ? parsed.hotline?.trim() || null
        : existing.hotline;

    const updated = await this.db.query<WarehouseGeoRow>(
      `UPDATE warehouses
       SET is_public_showroom = $2::boolean,
           province_city = $3::varchar,
           district_name = $4::varchar,
           street_address = $5::text,
           google_maps_url = $6::text,
           latitude = $7::double precision,
           longitude = $8::double precision,
           opening_hours_vi = $9::varchar,
           hotline = $10::varchar,
           city = CASE WHEN TRIM(city) = '' THEN $3::varchar ELSE city END,
           address = CASE
             WHEN (address IS NULL OR TRIM(address) = '') AND $5::text IS NOT NULL THEN $5::text
             ELSE address
           END,
           updated_at = NOW()
       WHERE id = $1::uuid
       RETURNING id, code, name, type, province_code, city, address, priority, is_active,
                 is_public_showroom, province_city, district_name, street_address,
                 google_maps_url, latitude, longitude, opening_hours_vi, hotline, updated_at`,
      [
        existing.id,
        nextIsPublicShowroom,
        parsed.provinceCity.trim(),
        parsed.districtName.trim(),
        nextStreetAddress,
        nextGoogleMapsUrl,
        nextLatitude,
        nextLongitude,
        nextOpeningHoursVi,
        nextHotline,
      ],
    );

    return mapWarehouseRowToShowroomGeo(updated.rows[0]);
  }

  /**
   * Queries live public showroom availability (`available_qty > 0`) with Vietnamese
   * diacritic district/province matching and Haversine same-province Geo-Fallback.
   * Strictly omits all Layer-5 WAC / COGS / valuation columns.
   */
  async queryShowroomAvailability(
    rawQuery: ShowroomAvailabilityQueryInput | unknown,
  ): Promise<ShowroomAvailabilityResult> {
    const rawObj =
      rawQuery && typeof rawQuery === 'object' && !Array.isArray(rawQuery)
        ? (rawQuery as Record<string, unknown>)
        : {};

    const normalizedSkuIds: string[] = [];
    if (Array.isArray(rawObj.skuIds)) {
      for (const entry of rawObj.skuIds) {
        if (typeof entry === 'string' && entry.trim().length > 0) {
          normalizedSkuIds.push(entry.trim());
        }
      }
    } else if (typeof rawObj.skuIds === 'string' && rawObj.skuIds.trim().length > 0) {
      for (const part of rawObj.skuIds.split(',')) {
        const trimmed = part.trim();
        if (trimmed) {
          normalizedSkuIds.push(trimmed);
        }
      }
    }

    if (normalizedSkuIds.length > 50) {
      throw new ApiDomainException(
        HttpStatus.BAD_REQUEST,
        ErrorCode.VALIDATION_ERROR,
        'Tối đa 50 SKU cho mỗi lần kiểm tra tồn kho showroom.',
      );
    }

    const districtQuery =
      typeof rawObj.districtQuery === 'string' && rawObj.districtQuery.trim()
        ? rawObj.districtQuery.trim()
        : typeof rawObj.districtName === 'string' && rawObj.districtName.trim()
          ? rawObj.districtName.trim()
          : undefined;
    const provinceQuery =
      typeof rawObj.provinceQuery === 'string' && rawObj.provinceQuery.trim()
        ? rawObj.provinceQuery.trim()
        : typeof rawObj.provinceCity === 'string' && rawObj.provinceCity.trim()
          ? rawObj.provinceCity.trim()
          : undefined;

    const candidateForSchema: Record<string, unknown> = {
      ...rawObj,
      ...(districtQuery !== undefined ? { districtQuery } : {}),
      ...(provinceQuery !== undefined ? { provinceQuery } : {}),
      ...(normalizedSkuIds.length > 0 && !rawObj.skuId
        ? { skuId: normalizedSkuIds[0] }
        : {}),
    };

    const parsed = parseWithZod(
      ShowroomAvailabilityQuerySchema,
      candidateForSchema,
    );

    const requestedSkuIdSet = new Set<string>(normalizedSkuIds);
    if (parsed.skuId) {
      requestedSkuIdSet.add(parsed.skuId);
    }
    const requestedSkuIds = Array.from(requestedSkuIdSet);

    const channelPolicy = getO2OChannelPolicyMeta(parsed.channel);
    const stripGoogleMaps = channelPolicy.forbidGoogleMapsUrls;

    // 1. Load all active public showrooms (never expose central warehouses or inactive branches)
    const showroomsRes = await this.db.query<WarehouseGeoRow>(
      `SELECT id, code, name, type, province_code, city, address, priority, is_active,
              is_public_showroom, province_city, district_name, street_address,
              google_maps_url, latitude, longitude, opening_hours_vi, hotline, updated_at
       FROM warehouses
       WHERE is_public_showroom = TRUE
         AND is_active = TRUE
       ORDER BY priority ASC, code ASC`,
    );
    const publicShowrooms = showroomsRes.rows;

    // 2. Query live positive available_qty rows for requested SKU(s) / productId / skuCode
    const stockRows = await this.fetchPositiveShowroomStockRows({
      skuIds: requestedSkuIds,
      productId: parsed.productId,
      skuCode: parsed.skuCode,
    });

    const stockByWarehouseId = new Map<string, StockLevelPublicRow[]>();
    let totalAvailableAcrossShowrooms = 0;
    for (const row of stockRows) {
      const qty = Math.max(0, Number(row.available_qty));
      if (qty <= 0) {
        continue;
      }
      totalAvailableAcrossShowrooms += qty;
      const list = stockByWarehouseId.get(row.warehouse_id) ?? [];
      list.push(row);
      stockByWarehouseId.set(row.warehouse_id, list);
    }

    const reqProvinceKey = normalizeProvinceKey(parsed.provinceQuery);
    const reqDistrictKey = normalizeDistrictKey(parsed.districtQuery);

    // Match showrooms in requested district (even if OOS, so we can infer province & origin coords)
    const districtShowroomsAll = reqDistrictKey
      ? publicShowrooms.filter((w) => {
          const wDistrictKey = normalizeDistrictKey(w.district_name);
          if (wDistrictKey !== reqDistrictKey) {
            return false;
          }
          if (reqProvinceKey) {
            const wProvinceKey = normalizeProvinceKey(
              w.province_city || w.city || w.province_code,
            );
            return wProvinceKey === reqProvinceKey;
          }
          return true;
        })
      : [];

    // Infer effective province key from explicit query or district showroom metadata
    let effectiveProvinceKey = reqProvinceKey;
    if (!effectiveProvinceKey && districtShowroomsAll.length > 0) {
      const firstMatch = districtShowroomsAll[0];
      effectiveProvinceKey = normalizeProvinceKey(
        firstMatch.province_city || firstMatch.city || firstMatch.province_code,
      );
    }

    // Resolve Haversine origin coordinates: explicit query coords > district showroom coords
    let originLat: number | null =
      parsed.latitude !== undefined ? parsed.latitude : null;
    let originLng: number | null =
      parsed.longitude !== undefined ? parsed.longitude : null;

    if (originLat === null || originLng === null) {
      const showroomWithCoords = districtShowroomsAll.find(
        (w) =>
          toNullableFiniteNumber(w.latitude) !== null &&
          toNullableFiniteNumber(w.longitude) !== null,
      );
      if (showroomWithCoords) {
        originLat = toNullableFiniteNumber(showroomWithCoords.latitude);
        originLng = toNullableFiniteNumber(showroomWithCoords.longitude);
      }
    }

    const buildBranch = (
      row: WarehouseGeoRow,
      isRequestedArea: boolean,
      refLat: number | null,
      refLng: number | null,
    ): ShowroomStockBranch => {
      const skuRows = stockByWarehouseId.get(row.id) ?? [];
      const availableSkus: ShowroomAvailableSkuOption[] = skuRows
        .map((sr) => {
          const qty = Math.max(0, Number(sr.available_qty));
          return {
            skuId: sr.sku_id,
            ...(sr.sku_code ? { skuCode: sr.sku_code } : {}),
            ...(parsed.variantId ? { variantId: parsed.variantId } : {}),
            ...(parsed.colorName ? { colorName: parsed.colorName } : {}),
            ...(parsed.sizeCode ? { sizeCode: parsed.sizeCode } : {}),
            availableQty: qty,
            eligibleForZeroVndHold:
              qty >= DEFAULT_IN_STORE_RESERVATION_POLICY.minBranchAvailableQty,
          };
        })
        .sort(
          (a, b) =>
            b.availableQty - a.availableQty || a.skuId.localeCompare(b.skuId),
        );

      const availableQty = availableSkus.reduce(
        (sum, item) => sum + item.availableQty,
        0,
      );
      const lat = toNullableFiniteNumber(row.latitude);
      const lng = toNullableFiniteNumber(row.longitude);
      const distanceKm =
        refLat !== null && refLng !== null && lat !== null && lng !== null
          ? computeHaversineDistanceKm(refLat, refLng, lat, lng)
          : null;

      return {
        warehouseId: row.id,
        warehouseCode: row.code,
        warehouseName: row.name,
        provinceCity:
          row.province_city?.trim() ||
          row.city?.trim() ||
          row.province_code?.trim() ||
          'Chưa cập nhật',
        districtName: row.district_name?.trim() || '',
        streetAddress: row.street_address?.trim() || row.address?.trim() || null,
        googleMapsUrl: stripGoogleMaps
          ? null
          : sanitizeGoogleMapsUrl(row.google_maps_url),
        latitude: lat,
        longitude: lng,
        openingHoursVi:
          row.opening_hours_vi?.trim() || DEFAULT_SHOWROOM_OPENING_HOURS_VI,
        distanceKm,
        availableQty,
        isRequestedArea,
        eligibleForZeroVndHold: availableSkus.some(
          (item) => item.eligibleForZeroVndHold === true,
        ),
        availableSkus,
      };
    };

    const priorityByWarehouseId = new Map<string, number>();
    for (const w of publicShowrooms) {
      priorityByWarehouseId.set(w.id, Number(w.priority ?? 10));
    }

    const sortBranchesByDistanceThenStock = (
      a: ShowroomStockBranch,
      b: ShowroomStockBranch,
    ): number => {
      const distA = a.distanceKm ?? Number.POSITIVE_INFINITY;
      const distB = b.distanceKm ?? Number.POSITIVE_INFINITY;
      if (distA !== distB) {
        return distA - distB;
      }
      if (b.availableQty !== a.availableQty) {
        return b.availableQty - a.availableQty;
      }
      const priA = priorityByWarehouseId.get(a.warehouseId) ?? 10;
      const priB = priorityByWarehouseId.get(b.warehouseId) ?? 10;
      if (priA !== priB) {
        return priA - priB;
      }
      return a.warehouseCode.localeCompare(b.warehouseCode);
    };

    let requestedAreaBranches: ShowroomStockBranch[] = [];
    let requestedAreaHasStock = false;
    let requestedAreaMatch: ShowroomStockBranch | null = null;
    let nearestFallbacks: ShowroomStockBranch[] = [];

    if (reqDistrictKey) {
      // District-targeted availability query
      const matchingInStock = districtShowroomsAll
        .filter((w) => (stockByWarehouseId.get(w.id)?.length ?? 0) > 0)
        .map((w) => buildBranch(w, true, originLat, originLng))
        .sort(sortBranchesByDistanceThenStock);

      if (matchingInStock.length > 0) {
        requestedAreaHasStock = true;
        requestedAreaBranches = matchingInStock;
        requestedAreaMatch = matchingInStock[0];

        const matchedIds = new Set(matchingInStock.map((b) => b.warehouseId));
        const fallbackOriginLat = originLat ?? requestedAreaMatch.latitude ?? null;
        const fallbackOriginLng =
          originLng ?? requestedAreaMatch.longitude ?? null;

        nearestFallbacks = publicShowrooms
          .filter((w) => {
            if (matchedIds.has(w.id)) {
              return false;
            }
            if ((stockByWarehouseId.get(w.id)?.length ?? 0) === 0) {
              return false;
            }
            if (effectiveProvinceKey) {
              const wProvinceKey = normalizeProvinceKey(
                w.province_city || w.city || w.province_code,
              );
              return wProvinceKey === effectiveProvinceKey;
            }
            return true;
          })
          .map((w) =>
            buildBranch(w, false, fallbackOriginLat, fallbackOriginLng),
          )
          .sort(sortBranchesByDistanceThenStock)
          .slice(0, parsed.maxFallbacks);
      } else {
        // Requested district has 0 stock (or no showroom there) -> Haversine same-province Geo-Fallback
        requestedAreaHasStock = false;
        requestedAreaMatch = null;
        requestedAreaBranches = [];

        // If province still unknown but coords provided, infer province from closest public showroom
        if (!effectiveProvinceKey && originLat !== null && originLng !== null) {
          let closestProvince = '';
          let closestDist = Number.POSITIVE_INFINITY;
          for (const w of publicShowrooms) {
            const wLat = toNullableFiniteNumber(w.latitude);
            const wLng = toNullableFiniteNumber(w.longitude);
            if (wLat === null || wLng === null) {
              continue;
            }
            const dist = computeHaversineDistanceKm(originLat, originLng, wLat, wLng);
            if (dist < closestDist) {
              closestDist = dist;
              closestProvince = normalizeProvinceKey(
                w.province_city || w.city || w.province_code,
              );
            }
          }
          if (closestProvince && closestDist <= 80) {
            effectiveProvinceKey = closestProvince;
          }
        }

        nearestFallbacks = publicShowrooms
          .filter((w) => {
            if ((stockByWarehouseId.get(w.id)?.length ?? 0) === 0) {
              return false;
            }
            if (effectiveProvinceKey) {
              const wProvinceKey = normalizeProvinceKey(
                w.province_city || w.city || w.province_code,
              );
              return wProvinceKey === effectiveProvinceKey;
            }
            return true;
          })
          .map((w) => buildBranch(w, false, originLat, originLng))
          .sort(sortBranchesByDistanceThenStock)
          .slice(0, parsed.maxFallbacks);
      }
    } else if (reqProvinceKey) {
      // Province-only query (no district specified)
      const matchingProvinceInStock = publicShowrooms
        .filter((w) => {
          if ((stockByWarehouseId.get(w.id)?.length ?? 0) === 0) {
            return false;
          }
          const wProvinceKey = normalizeProvinceKey(
            w.province_city || w.city || w.province_code,
          );
          return wProvinceKey === reqProvinceKey;
        })
        .map((w) => buildBranch(w, true, originLat, originLng))
        .sort(sortBranchesByDistanceThenStock);

      requestedAreaHasStock = matchingProvinceInStock.length > 0;
      requestedAreaBranches = matchingProvinceInStock;
      requestedAreaMatch = matchingProvinceInStock[0] ?? null;
      nearestFallbacks = matchingProvinceInStock
        .slice(1, 1 + parsed.maxFallbacks)
        .map((b) => ({ ...b, isRequestedArea: false }));
    } else {
      // General showroom availability lookup (optional GPS sorting)
      const allInStock = publicShowrooms
        .filter((w) => (stockByWarehouseId.get(w.id)?.length ?? 0) > 0)
        .map((w) => buildBranch(w, true, originLat, originLng))
        .sort(sortBranchesByDistanceThenStock);

      requestedAreaHasStock = allInStock.length > 0;
      requestedAreaBranches = allInStock;
      requestedAreaMatch = allInStock[0] ?? null;
      nearestFallbacks = allInStock
        .slice(0, parsed.maxFallbacks)
        .map((b) => ({ ...b, isRequestedArea: false }));
    }

    const resolvedRequestedProvince =
      parsed.provinceQuery?.trim() ||
      requestedAreaMatch?.provinceCity ||
      districtShowroomsAll[0]?.province_city?.trim() ||
      nearestFallbacks[0]?.provinceCity ||
      null;

    const result: ShowroomAvailabilityResult = {
      productId: parsed.productId ?? stockRows[0]?.product_id ?? null,
      variantId: parsed.variantId ?? null,
      skuId: parsed.skuId ?? (requestedSkuIds.length === 1 ? requestedSkuIds[0] : null),
      productName: null,
      requestedProvince: resolvedRequestedProvince,
      requestedDistrict: parsed.districtQuery?.trim() || null,
      requestedAreaHasStock,
      requestedAreaMatch,
      requestedAreaBranches,
      nearestFallbacks,
      totalAvailableAcrossShowrooms,
      channel: parsed.channel,
      googleMapsLinksStripped: stripGoogleMaps,
      disclaimerVi: SHOWROOM_STOCK_DISCLAIMER_VI,
      checkedAt: new Date().toISOString(),
    };

    return ShowroomAvailabilityResultSchema.parse(result);
  }

  /**
   * Atomically holds showroom stock (`available_qty -= qty`, `reserved_qty += qty`)
   * for UPG-02 0-VND in-store reservation.
   * - Locks `stock_levels` ordered by `sku_id ASC FOR UPDATE` (deadlock-free).
   * - Enforces BOTH `available_qty >= minBranchAvailableQty` (`LOW_STOCK_HOLD_BLOCKED`)
   *   AND `available_qty >= quantity` (`INSUFFICIENT_STOCK`).
   * - Writes immutable `IN_STORE_RESERVE_HOLD` ledger entries and is idempotent by `reservationRef`.
   */
  async holdShowroomStock(
    input: HoldShowroomStockInput | unknown,
  ): Promise<HoldShowroomStockResult> {
    const parsed = parseWithZod(HoldShowroomStockRequestSchema, input);
    const sortedItems = mergeAndSortItems(parsed.items);

    for (const item of sortedItems) {
      if (!isValidUuid(item.skuId)) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          `Mã skuId không phải UUID hợp lệ: "${item.skuId}".`,
        );
      }
    }

    const txResult = await this.db.transaction(async (tx) => {
      const wh = await this.findWarehouseByIdOrCode(parsed.warehouseId, tx);
      if (!wh) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy kho showroom "${parsed.warehouseId}".`,
          {
            violationCode:
              InStoreReservationAntiHoardViolationCode.INVALID_SHOWROOM_WAREHOUSE,
          },
        );
      }
      if (!wh.is_active || !wh.is_public_showroom) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          `Kho "${wh.code}" không phải showroom công khai đang hoạt động để giữ hàng trực tiếp.`,
          {
            violationCode:
              InStoreReservationAntiHoardViolationCode.INVALID_SHOWROOM_WAREHOUSE,
            warehouseId: wh.id,
            warehouseCode: wh.code,
          },
        );
      }

      const skuIds = sortedItems.map((i) => i.skuId);

      // Acquire row-level locks strictly sorted by sku_id ASC to prevent deadlocks
      const lockedRes = await tx.query<LockedStockLevelRow>(
        `SELECT sku_id, warehouse_id, product_id, sku_code, available_qty, reserved_qty
         FROM stock_levels
         WHERE warehouse_id = $1
           AND sku_id = ANY($2::uuid[])
         ORDER BY sku_id ASC
         FOR UPDATE`,
        [wh.id, skuIds],
      );
      const lockedBySkuId = new Map<string, LockedStockLevelRow>();
      for (const row of lockedRes.rows) {
        lockedBySkuId.set(row.sku_id, row);
      }

      // Idempotent replay check after row locks serialize concurrent retries
      const existingHoldRes = await tx.query<InStoreLedgerRow>(
        `SELECT id, sku_id, delta_available, delta_reserved, balance_available_after, before_qty
         FROM inventory_ledger
         WHERE warehouse_id = $1
           AND reference_id = $2
           AND reason = $3
         ORDER BY sku_id ASC`,
        [wh.id, parsed.reservationRef, IN_STORE_LEDGER_REASON.HOLD],
      );

      if (existingHoldRes.rows.length > 0) {
        const replayItems: HeldShowroomStockItemResult[] =
          existingHoldRes.rows.map((ledgerRow) => {
            const currentRow = lockedBySkuId.get(ledgerRow.sku_id);
            const qtyHeld = Math.max(0, Number(ledgerRow.delta_reserved));
            const availAfter = currentRow
              ? Math.max(0, Number(currentRow.available_qty))
              : Math.max(0, Number(ledgerRow.balance_available_after));
            const prevAvail =
              ledgerRow.before_qty !== null && ledgerRow.before_qty !== undefined
                ? Math.max(0, Number(ledgerRow.before_qty))
                : availAfter + qtyHeld;
            return {
              skuId: ledgerRow.sku_id,
              skuCode: currentRow?.sku_code ?? null,
              quantity: qtyHeld,
              previousAvailableQty: prevAvail,
              remainingAvailableQty: availAfter,
              reservedQty: currentRow ? Math.max(0, Number(currentRow.reserved_qty)) : qtyHeld,
              ledgerEntryId: ledgerRow.id,
            };
          });

        return {
          held: true,
          idempotentReplay: true,
          warehouseId: wh.id,
          warehouseCode: wh.code,
          warehouseName: wh.name,
          streetAddress: wh.street_address?.trim() || wh.address?.trim() || null,
          googleMapsUrl: sanitizeGoogleMapsUrl(wh.google_maps_url),
          reservationRef: parsed.reservationRef,
          items: replayItems,
          heldAt: new Date().toISOString(),
        } satisfies HoldShowroomStockResult;
      }

      // Validate ALL SKUs against minBranchAvailableQty and requested quantity BEFORE any mutation
      const lowStockBlockedItems: Array<{
        skuId: string;
        availableQty: number;
        requestedQty: number;
        minBranchAvailableQty: number;
      }> = [];
      const insufficientItems: Array<{
        skuId: string;
        availableQty: number;
        requestedQty: number;
      }> = [];

      for (const item of sortedItems) {
        const lockedRow = lockedBySkuId.get(item.skuId);
        const currentAvail = lockedRow ? Math.max(0, Number(lockedRow.available_qty)) : 0;

        if (currentAvail < parsed.minBranchAvailableQty) {
          lowStockBlockedItems.push({
            skuId: item.skuId,
            availableQty: currentAvail,
            requestedQty: item.quantity,
            minBranchAvailableQty: parsed.minBranchAvailableQty,
          });
        } else if (currentAvail < item.quantity) {
          insufficientItems.push({
            skuId: item.skuId,
            availableQty: currentAvail,
            requestedQty: item.quantity,
          });
        }
      }

      if (lowStockBlockedItems.length > 0) {
        throw new ShowroomStockHoldError(
          HttpStatus.CONFLICT,
          LOW_STOCK_HOLD_BLOCKED,
          `Showroom "${wh.name}" chỉ còn dưới ${parsed.minBranchAvailableQty} sản phẩm khả dụng nên không hỗ trợ giữ mẫu 0₫.`,
          {
            errorCode: LOW_STOCK_HOLD_BLOCKED,
            violationCode:
              InStoreReservationAntiHoardViolationCode.BRANCH_LOW_STOCK_BELOW_THRESHOLD,
            warehouseId: wh.id,
            warehouseCode: wh.code,
            minBranchAvailableQty: parsed.minBranchAvailableQty,
            blockedItems: lowStockBlockedItems,
          },
        );
      }

      if (insufficientItems.length > 0) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.INSUFFICIENT_STOCK,
          `Số lượng yêu cầu giữ tại showroom "${wh.name}" vượt quá tồn kho khả dụng hiện tại.`,
          {
            warehouseId: wh.id,
            warehouseCode: wh.code,
            insufficientItems,
          },
        );
      }

      // Apply atomic updates and append immutable inventory_ledger entries
      const heldItems: HeldShowroomStockItemResult[] = [];
      for (const item of sortedItems) {
        const lockedRow = lockedBySkuId.get(item.skuId)!;
        const previousAvailableQty = Math.max(0, Number(lockedRow.available_qty));

        const updatedRes = await tx.query<{
          available_qty: number | string;
          reserved_qty: number | string;
        }>(
          `UPDATE stock_levels
           SET available_qty = available_qty - $1,
               reserved_qty = reserved_qty + $1,
               version = version + 1,
               updated_at = NOW()
           WHERE warehouse_id = $2
             AND sku_id = $3
             AND available_qty >= $1
           RETURNING available_qty, reserved_qty`,
          [item.quantity, wh.id, item.skuId],
        );

        if (updatedRes.rows.length === 0) {
          throw new ApiDomainException(
            HttpStatus.CONFLICT,
            ErrorCode.INSUFFICIENT_STOCK,
            `Không thể trừ tồn kho khả dụng cho SKU ${item.skuId} tại showroom ${wh.code}.`,
          );
        }

        const remainingAvailableQty = Math.max(
          0,
          Number(updatedRes.rows[0].available_qty),
        );
        const reservedQty = Math.max(0, Number(updatedRes.rows[0].reserved_qty));
        const ledgerEntryId = crypto.randomUUID();
        const noteText =
          parsed.note?.trim() ||
          `Giữ mẫu 0₫ tại showroom ${wh.code} (${parsed.reservationRef})`;

        await insertInventoryLedgerRowTx(tx, {
          id: ledgerEntryId,
          skuId: item.skuId,
          warehouseId: wh.id,
          deltaAvailable: -item.quantity,
          deltaReserved: item.quantity,
          balanceAvailableAfter: remainingAvailableQty,
          beforeQty: previousAvailableQty,
          afterQty: remainingAvailableQty,
          reason: IN_STORE_LEDGER_REASON.HOLD as unknown as InventoryLedgerReason,
          referenceType: 'IN_STORE_RESERVATION',
          referenceId: parsed.reservationRef,
          note: noteText,
        });

        heldItems.push({
          skuId: item.skuId,
          skuCode: lockedRow.sku_code ?? null,
          quantity: item.quantity,
          previousAvailableQty,
          remainingAvailableQty,
          reservedQty,
          ledgerEntryId,
        });
      }

      return {
        held: true,
        idempotentReplay: false,
        warehouseId: wh.id,
        warehouseCode: wh.code,
        warehouseName: wh.name,
        streetAddress: wh.street_address?.trim() || wh.address?.trim() || null,
        googleMapsUrl: sanitizeGoogleMapsUrl(wh.google_maps_url),
        reservationRef: parsed.reservationRef,
        items: heldItems,
        heldAt: new Date().toISOString(),
      } satisfies HoldShowroomStockResult;
    });

    if (!txResult.idempotentReplay) {
      await this.syncRedisCountersBestEffort(sortedItems.map((i) => i.skuId));
    }

    return txResult;
  }

  /**
   * Atomically releases previously held showroom stock (`GREATEST(0, reserved_qty - qty)`
   * and restores released qty to `available_qty`), writing immutable
   * `IN_STORE_RESERVE_RELEASE` ledger entries. Fully idempotent by `reservationRef`.
   */
  async releaseShowroomStock(
    input: ReleaseShowroomStockInput | unknown,
  ): Promise<ReleaseShowroomStockResult> {
    const parsed = parseWithZod(ReleaseShowroomStockRequestSchema, input);
    const effectiveReason = parsed.reason?.trim() || IN_STORE_LEDGER_REASON.RELEASE;

    if (parsed.items) {
      for (const item of parsed.items) {
        if (!isValidUuid(item.skuId)) {
          throw new ApiDomainException(
            HttpStatus.BAD_REQUEST,
            ErrorCode.VALIDATION_ERROR,
            `Mã skuId không phải UUID hợp lệ: "${item.skuId}".`,
          );
        }
      }
    }

    const txResult = await this.db.transaction(async (tx) => {
      const wh = await this.findWarehouseByIdOrCode(parsed.warehouseId, tx);
      if (!wh) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy kho showroom "${parsed.warehouseId}".`,
        );
      }

      // Determine items to release (either explicitly passed or inferred from prior HOLD ledger)
      let sortedItems: Array<{ skuId: string; quantity: number }>;
      if (parsed.items && parsed.items.length > 0) {
        sortedItems = mergeAndSortItems(parsed.items);
      } else {
        const priorHolds = await tx.query<{
          sku_id: string;
          delta_reserved: number | string;
        }>(
          `SELECT sku_id, delta_reserved
           FROM inventory_ledger
           WHERE warehouse_id = $1
             AND reference_id = $2
             AND reason = $3
           ORDER BY sku_id ASC`,
          [wh.id, parsed.reservationRef, IN_STORE_LEDGER_REASON.HOLD],
        );
        sortedItems = mergeAndSortItems(
          priorHolds.rows
            .map((r) => ({
              skuId: r.sku_id,
              quantity: Math.max(0, Number(r.delta_reserved)),
            }))
            .filter((r) => r.quantity > 0),
        );
      }

      if (sortedItems.length === 0) {
        return {
          released: true,
          idempotentReplay: true,
          warehouseId: wh.id,
          warehouseCode: wh.code,
          warehouseName: wh.name,
          reservationRef: parsed.reservationRef,
          reason: effectiveReason,
          items: [],
          releasedAt: new Date().toISOString(),
        } satisfies ReleaseShowroomStockResult;
      }

      const skuIds = sortedItems.map((i) => i.skuId);

      // Acquire row-level locks strictly sorted by sku_id ASC to prevent deadlocks
      const lockedRes = await tx.query<LockedStockLevelRow>(
        `SELECT sku_id, warehouse_id, product_id, sku_code, available_qty, reserved_qty
         FROM stock_levels
         WHERE warehouse_id = $1
           AND sku_id = ANY($2::uuid[])
         ORDER BY sku_id ASC
         FOR UPDATE`,
        [wh.id, skuIds],
      );
      const lockedBySkuId = new Map<string, LockedStockLevelRow>();
      for (const row of lockedRes.rows) {
        lockedBySkuId.set(row.sku_id, row);
      }

      // Idempotent replay check by reservationRef after row locks serialize concurrent retries
      const existingReleaseRes = await tx.query<InStoreLedgerRow>(
        `SELECT id, sku_id, delta_available, delta_reserved, balance_available_after, before_qty
         FROM inventory_ledger
         WHERE warehouse_id = $1
           AND reference_id = $2
           AND reason = $3
         ORDER BY sku_id ASC`,
        [wh.id, parsed.reservationRef, IN_STORE_LEDGER_REASON.RELEASE],
      );

      if (existingReleaseRes.rows.length > 0) {
        const requestedQtyBySku = new Map(
          sortedItems.map((i) => [i.skuId, i.quantity]),
        );
        const replayItems: ReleasedShowroomStockItemResult[] =
          existingReleaseRes.rows.map((ledgerRow) => {
            const currentRow = lockedBySkuId.get(ledgerRow.sku_id);
            const releasedQty = Math.max(0, Number(ledgerRow.delta_available));
            const availAfter = currentRow
              ? Math.max(0, Number(currentRow.available_qty))
              : Math.max(0, Number(ledgerRow.balance_available_after));
            const prevAvail =
              ledgerRow.before_qty !== null && ledgerRow.before_qty !== undefined
                ? Math.max(0, Number(ledgerRow.before_qty))
                : Math.max(0, availAfter - releasedQty);
            return {
              skuId: ledgerRow.sku_id,
              skuCode: currentRow?.sku_code ?? null,
              requestedReleaseQty:
                requestedQtyBySku.get(ledgerRow.sku_id) ?? releasedQty,
              releasedQty,
              previousAvailableQty: prevAvail,
              remainingAvailableQty: availAfter,
              reservedQty: currentRow ? Math.max(0, Number(currentRow.reserved_qty)) : 0,
              ledgerEntryId: ledgerRow.id,
            };
          });

        return {
          released: true,
          idempotentReplay: true,
          warehouseId: wh.id,
          warehouseCode: wh.code,
          warehouseName: wh.name,
          reservationRef: parsed.reservationRef,
          reason: effectiveReason,
          items: replayItems,
          releasedAt: new Date().toISOString(),
        } satisfies ReleaseShowroomStockResult;
      }

      const releasedItems: ReleasedShowroomStockItemResult[] = [];
      for (const item of sortedItems) {
        const lockedRow = lockedBySkuId.get(item.skuId);
        if (!lockedRow) {
          throw new ApiDomainException(
            HttpStatus.NOT_FOUND,
            ErrorCode.NOT_FOUND,
            `Không tìm thấy bản ghi tồn kho cho SKU ${item.skuId} tại showroom ${wh.code}.`,
          );
        }

        const previousAvailableQty = Math.max(0, Number(lockedRow.available_qty));
        const previousReservedQty = Math.max(0, Number(lockedRow.reserved_qty));
        const actualReleasedQty = Math.min(previousReservedQty, item.quantity);

        const updatedRes = await tx.query<{
          available_qty: number | string;
          reserved_qty: number | string;
        }>(
          `UPDATE stock_levels
           SET available_qty = available_qty + LEAST(reserved_qty, $1),
               reserved_qty = GREATEST(0, reserved_qty - $1),
               version = version + 1,
               updated_at = NOW()
           WHERE warehouse_id = $2
             AND sku_id = $3
           RETURNING available_qty, reserved_qty`,
          [item.quantity, wh.id, item.skuId],
        );

        const remainingAvailableQty = Math.max(
          0,
          Number(updatedRes.rows[0]?.available_qty ?? previousAvailableQty + actualReleasedQty),
        );
        const reservedQty = Math.max(
          0,
          Number(updatedRes.rows[0]?.reserved_qty ?? Math.max(0, previousReservedQty - item.quantity)),
        );

        const ledgerEntryId = crypto.randomUUID();
        const reasonCode = effectiveReason.slice(0, 64);
        const noteText = `Giải phóng giữ mẫu showroom (${effectiveReason}) tại ${wh.code} (${parsed.reservationRef})`;

        await insertInventoryLedgerRowTx(tx, {
          id: ledgerEntryId,
          skuId: item.skuId,
          warehouseId: wh.id,
          deltaAvailable: actualReleasedQty,
          deltaReserved: -actualReleasedQty,
          balanceAvailableAfter: remainingAvailableQty,
          beforeQty: previousAvailableQty,
          afterQty: remainingAvailableQty,
          reason: IN_STORE_LEDGER_REASON.RELEASE as unknown as InventoryLedgerReason,
          reasonCode,
          referenceType: 'IN_STORE_RESERVATION',
          referenceId: parsed.reservationRef,
          note: noteText,
        });

        releasedItems.push({
          skuId: item.skuId,
          skuCode: lockedRow.sku_code ?? null,
          requestedReleaseQty: item.quantity,
          releasedQty: actualReleasedQty,
          previousAvailableQty,
          remainingAvailableQty,
          reservedQty,
          ledgerEntryId,
        });
      }

      return {
        released: true,
        idempotentReplay: false,
        warehouseId: wh.id,
        warehouseCode: wh.code,
        warehouseName: wh.name,
        reservationRef: parsed.reservationRef,
        reason: effectiveReason,
        items: releasedItems,
        releasedAt: new Date().toISOString(),
      } satisfies ReleaseShowroomStockResult;
    });

    if (!txResult.idempotentReplay && txResult.items.length > 0) {
      await this.syncRedisCountersBestEffort(
        txResult.items.map((i) => i.skuId),
      );
    }

    return txResult;
  }

  /**
   * Atomically converts an active O2O Showroom 0-VND hold (`reserved_qty`) into a
   * committed & physically shipped POS counter sale (`reserved_qty -> committed_qty -> outboundShip`)
   * inside ONE PostgreSQL transaction, freezing FIFO `supplierBatchCode` & Moving WAC COGS
   * with zero double stock deduction.
   */
  async commitAndShipShowroomStock(
    input: CommitAndShipShowroomStockInput | unknown,
    opts: { correlationId?: string; traceparent?: string } = {},
  ): Promise<CommitAndShipShowroomStockResult> {
    const parsed = parseWithZod(CommitAndShipShowroomStockRequestSchema, input);
    if (parsed.items) {
      for (const item of parsed.items) {
        if (!isValidUuid(item.skuId)) {
          throw new ApiDomainException(
            HttpStatus.BAD_REQUEST,
            ErrorCode.VALIDATION_ERROR,
            `Mã skuId không phải UUID hợp lệ: "${item.skuId}".`,
          );
        }
      }
    }

    const idempotencyKey =
      parsed.idempotencyKey?.trim() || `o2o-pos-ship:${parsed.orderId.trim()}`;

    const txResult = await this.db.transaction(async (tx) => {
      const wh = await this.findWarehouseByIdOrCode(parsed.warehouseId, tx);
      if (!wh) {
        throw new ApiDomainException(
          HttpStatus.NOT_FOUND,
          ErrorCode.NOT_FOUND,
          `Không tìm thấy kho showroom "${parsed.warehouseId}".`,
        );
      }

      const existingRelease = await tx.query<{ id: string }>(
        `SELECT id FROM inventory_ledger
         WHERE warehouse_id = $1 AND reference_id = $2 AND reason = $3
         LIMIT 1`,
        [wh.id, parsed.reservationRef, IN_STORE_LEDGER_REASON.RELEASE],
      );
      if (existingRelease.rows.length > 0) {
        throw new ApiDomainException(
          HttpStatus.CONFLICT,
          ErrorCode.CONFLICT,
          `Phiếu giữ mẫu "${parsed.reservationRef}" đã được nhả kệ trước đó, không thể chốt bán POS.`,
        );
      }

      const orderItemIdBySku = new Map<string, string>();
      let sortedItems: Array<{ skuId: string; quantity: number }>;
      if (parsed.items && parsed.items.length > 0) {
        for (const it of parsed.items) {
          if (it.orderItemId) {
            orderItemIdBySku.set(it.skuId.trim(), it.orderItemId.trim());
          }
        }
        sortedItems = mergeAndSortItems(parsed.items);
      } else {
        const priorHolds = await tx.query<{
          sku_id: string;
          delta_reserved: number | string;
        }>(
          `SELECT sku_id, delta_reserved
           FROM inventory_ledger
           WHERE warehouse_id = $1 AND reference_id = $2 AND reason = $3
           ORDER BY sku_id ASC`,
          [wh.id, parsed.reservationRef, IN_STORE_LEDGER_REASON.HOLD],
        );
        sortedItems = mergeAndSortItems(
          priorHolds.rows
            .map((r) => ({ skuId: r.sku_id, quantity: Math.max(0, Number(r.delta_reserved)) }))
            .filter((r) => r.quantity > 0),
        );
      }

      if (sortedItems.length === 0) {
        throw new ApiDomainException(
          HttpStatus.BAD_REQUEST,
          ErrorCode.VALIDATION_ERROR,
          `Không tìm thấy dòng sản phẩm giữ mẫu cho phiếu "${parsed.reservationRef}".`,
        );
      }

      const skuIds = sortedItems.map((i) => i.skuId);
      const lockedRes = await tx.query<LockedStockLevelRow>(
        `SELECT sku_id, warehouse_id, product_id, sku_code, available_qty, reserved_qty
         FROM stock_levels
         WHERE warehouse_id = $1 AND sku_id = ANY($2::uuid[])
         ORDER BY sku_id ASC
         FOR UPDATE`,
        [wh.id, skuIds],
      );
      const lockedBySkuId = new Map(lockedRes.rows.map((r) => [r.sku_id, r]));

      const existingCommit = await tx.query<{ id: string }>(
        `SELECT id FROM inventory_ledger
         WHERE warehouse_id = $1 AND reference_id = $2 AND reason_code = $3
         LIMIT 1`,
        [wh.id, parsed.reservationRef, IN_STORE_LEDGER_REASON.POS_COMMIT],
      );

      let wasCommittedNow = false;
      if (existingCommit.rows.length === 0) {
        for (const item of sortedItems) {
          const lockedRow = lockedBySkuId.get(item.skuId);
          const reservedBefore = lockedRow ? Math.max(0, Number(lockedRow.reserved_qty)) : 0;
          if (!lockedRow || reservedBefore < item.quantity) {
            throw new ApiDomainException(
              HttpStatus.CONFLICT,
              ErrorCode.INSUFFICIENT_STOCK,
              `Tồn giữ mẫu (reserved_qty=${reservedBefore}) tại showroom ${wh.code} không đủ cho SKU ${item.skuId}.`,
            );
          }
          const availNow = Math.max(0, Number(lockedRow.available_qty));
          await tx.query(
            `UPDATE stock_levels
             SET reserved_qty = reserved_qty - $1,
                 committed_qty = committed_qty + $1,
                 version = version + 1,
                 updated_at = NOW()
             WHERE warehouse_id = $2 AND sku_id = $3 AND reserved_qty >= $1`,
            [item.quantity, wh.id, item.skuId],
          );
          await insertInventoryLedgerRowTx(tx, {
            id: crypto.randomUUID(),
            skuId: item.skuId,
            warehouseId: wh.id,
            deltaAvailable: 0,
            deltaReserved: -item.quantity,
            deltaCommitted: item.quantity,
            balanceAvailableAfter: availNow,
            beforeQty: availNow,
            afterQty: availNow,
            reason: 'COMMIT' as unknown as InventoryLedgerReason,
            reasonCode: IN_STORE_LEDGER_REASON.POS_COMMIT,
            referenceType: 'IN_STORE_RESERVATION',
            referenceId: parsed.reservationRef,
            note: `Chốt thanh toán POS tại quầy showroom ${wh.code} (${parsed.reservationRef})`,
          });
        }
        wasCommittedNow = true;
      }

      if (this.inventoryService) {
        const shipRes: OutboundShipResponse = await this.inventoryService.outboundShip(
          {
            orderId: parsed.orderId.trim(),
            orderCode: parsed.orderCode?.trim() || parsed.reservationRef,
            warehouseId: wh.id,
            warehouseCode: wh.code,
            idempotencyKey,
            actorId: parsed.actorId,
            items: sortedItems.map((it) => ({
              skuId: it.skuId,
              qty: it.quantity,
              orderItemId: orderItemIdBySku.get(it.skuId),
              warehouseId: wh.id,
              warehouseCode: wh.code,
            })),
          },
          opts,
          tx,
        );
        return {
          completed: true,
          idempotentReplay: Boolean(shipRes.idempotentReplay && !wasCommittedNow),
          warehouseId: wh.id,
          warehouseCode: wh.code,
          warehouseName: wh.name,
          reservationRef: parsed.reservationRef,
          totalCogsVnd: shipRes.totalCogsVnd,
          items: shipRes.items,
          completedAt: shipRes.shippedAt ?? new Date().toISOString(),
        } satisfies CommitAndShipShowroomStockResult;
      }

      // Standalone unit-test fallback when InventoryService is not wired
      const fallbackItems: OutboundShipItemResult[] = [];
      if (wasCommittedNow) {
        for (const item of sortedItems) {
          const lockedRow = lockedBySkuId.get(item.skuId)!;
          const availNow = Math.max(0, Number(lockedRow.available_qty));
          await tx.query(
            `UPDATE stock_levels
             SET committed_qty = GREATEST(0, committed_qty - $1),
                 version = version + 1,
                 updated_at = NOW()
             WHERE warehouse_id = $2 AND sku_id = $3`,
            [item.quantity, wh.id, item.skuId],
          );
          fallbackItems.push({
            skuId: item.skuId,
            orderItemId: orderItemIdBySku.get(item.skuId),
            warehouseId: wh.id,
            warehouseCode: wh.code,
            shippedQty: item.quantity,
            unitCostSnapshotVnd: 0,
            cogsTotalVnd: 0,
            wacAfterVnd: 0,
            supplierBatchCode: `POS-${wh.code.slice(0, 12)}`,
            consumedLots: [],
          });
          await insertInventoryLedgerRowTx(tx, {
            id: crypto.randomUUID(),
            skuId: item.skuId,
            warehouseId: wh.id,
            deltaAvailable: 0,
            deltaReserved: 0,
            deltaCommitted: -item.quantity,
            balanceAvailableAfter: availNow,
            beforeQty: availNow,
            afterQty: availNow,
            reason: 'OUTBOUND_SHIP' as unknown as InventoryLedgerReason,
            referenceType: 'ORDER',
            referenceId: parsed.orderId.trim(),
            note: `Xuất bán POS tại quầy showroom ${wh.code} (${parsed.reservationRef})`,
          });
        }
      }
      return {
        completed: true,
        idempotentReplay: !wasCommittedNow,
        warehouseId: wh.id,
        warehouseCode: wh.code,
        warehouseName: wh.name,
        reservationRef: parsed.reservationRef,
        totalCogsVnd: 0,
        items: fallbackItems,
        completedAt: new Date().toISOString(),
      } satisfies CommitAndShipShowroomStockResult;
    });

    return txResult;
  }

  private async findWarehouseByIdOrCode(
    warehouseIdOrCode: string,
    executor: Pick<InventoryDatabaseService, 'query'> = this.db,
  ): Promise<WarehouseGeoRow | null> {
    const trimmed = warehouseIdOrCode.trim();
    if (isValidUuid(trimmed)) {
      const byId = await executor.query<WarehouseGeoRow>(
        `SELECT id, code, name, type, province_code, city, address, priority, is_active,
                is_public_showroom, province_city, district_name, street_address,
                google_maps_url, latitude, longitude, opening_hours_vi, hotline, updated_at
         FROM warehouses
         WHERE id = $1
         LIMIT 1`,
        [trimmed],
      );
      return byId.rows[0] ?? null;
    }

    const byCode = await executor.query<WarehouseGeoRow>(
      `SELECT id, code, name, type, province_code, city, address, priority, is_active,
              is_public_showroom, province_city, district_name, street_address,
              google_maps_url, latitude, longitude, opening_hours_vi, hotline, updated_at
       FROM warehouses
       WHERE UPPER(code) = UPPER($1)
       LIMIT 1`,
      [trimmed],
    );
    return byCode.rows[0] ?? null;
  }

  private async fetchPositiveShowroomStockRows(filters: {
    skuIds: string[];
    productId?: string;
    skuCode?: string;
  }): Promise<StockLevelPublicRow[]> {
    const conditions: string[] = [
      'w.is_public_showroom = TRUE',
      'w.is_active = TRUE',
      'sl.available_qty > 0',
    ];
    const params: unknown[] = [];

    if (filters.skuIds.length > 0) {
      const validUuidSkuIds = filters.skuIds.filter((id) => isValidUuid(id));
      if (validUuidSkuIds.length === 0) {
        return [];
      }
      params.push(validUuidSkuIds);
      conditions.push(`sl.sku_id = ANY($${params.length}::uuid[])`);
    }

    if (filters.productId) {
      if (!isValidUuid(filters.productId)) {
        return [];
      }
      params.push(filters.productId);
      conditions.push(`sl.product_id = $${params.length}::uuid`);
    }

    if (filters.skuCode) {
      params.push(filters.skuCode.trim().toUpperCase());
      conditions.push(`UPPER(sl.sku_code) = $${params.length}`);
    }

    const res = await this.db.query<StockLevelPublicRow>(
      `SELECT sl.sku_id, sl.warehouse_id, sl.product_id, sl.sku_code, sl.available_qty
       FROM stock_levels sl
       INNER JOIN warehouses w ON w.id = sl.warehouse_id
       WHERE ${conditions.join(' AND ')}
       ORDER BY sl.warehouse_id ASC, sl.sku_id ASC`,
      params,
    );
    return res.rows;
  }

  private async syncRedisCountersBestEffort(skuIds: readonly string[]): Promise<void> {
    if (!this.redis || skuIds.length === 0) {
      return;
    }
    const uniqueIds = Array.from(new Set(skuIds));
    try {
      const totals = await this.db.query<{
        sku_id: string;
        total_avail: number | string;
      }>(
        `SELECT sku_id, COALESCE(SUM(available_qty), 0)::int AS total_avail
         FROM stock_levels
         WHERE sku_id = ANY($1::uuid[])
         GROUP BY sku_id`,
        [uniqueIds],
      );
      for (const row of totals.rows) {
        await this.redis.setStockAvailable(row.sku_id, Number(row.total_avail));
      }
    } catch (error) {
      this.logger.warn(
        { err: error, skuCount: uniqueIds.length },
        'Best-effort Redis counter sync after showroom stock op failed',
      );
    }
  }
}
