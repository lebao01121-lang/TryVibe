import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Request } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  computeHaversineDistanceKm,
  ErrorCode,
  InStoreReservationAntiHoardViolationCode,
  O2OInteractionChannel,
  ShowroomAvailabilityResultSchema,
  ShowroomGeoSchema,
} from '@atelier/contracts';
import { createIsolatedPgClient, type AtelierDbClient } from '@atelier/db-client';
import { ApiDomainException } from '../common/api-exception';
import { loadInventoryConfig, type InventoryConfig } from '../config/env';
import { ShowroomGeoController } from '../controllers/showroom-geo.controller';
import type { InventoryDatabaseService } from '../infra/database.service';
import type { InventoryRabbitMqService } from '../infra/rabbitmq.service';
import type { InventoryRedisService } from '../infra/redis.service';
import { InventoryService } from './inventory.service';
import {
  foldVietnamese,
  IN_STORE_LEDGER_REASON,
  LOW_STOCK_HOLD_BLOCKED,
  normalizeDistrictKey,
  normalizeProvinceKey,
  SHOWROOM_STOCK_DISCLAIMER_VI,
  ShowroomGeoService,
  ShowroomStockHoldError,
} from './showroom-geo.service';

// Deterministic UUID fixtures for isolated PGlite tests
const WH_CENTRAL_ID = '91000000-0000-4000-8000-000000000001';
const WH_HCM_TD_ID = '91000000-0000-4000-8000-000000000002';
const WH_HCM_BT_ID = '91000000-0000-4000-8000-000000000003';
const WH_HCM_Q1_ID = '91000000-0000-4000-8000-000000000004';
const WH_HCM_Q3_ID = '91000000-0000-4000-8000-000000000005';
const WH_HCM_Q7_ID = '91000000-0000-4000-8000-000000000006';
const WH_HN_HK_ID = '91000000-0000-4000-8000-000000000007';
const WH_HCM_INACTIVE_ID = '91000000-0000-4000-8000-000000000008';

const PROD_SHIRT_ID = '92000000-0000-4000-8000-000000000001';
const SKU_LINEN_M = '93000000-0000-4000-8000-000000000001';
const SKU_LINEN_L = '93000000-0000-4000-8000-000000000002';

const TEST_INTERNAL_SECRET = 'test-showroom-internal-secret-2026';

const FORBIDDEN_COST_KEYS = new Set([
  'wac',
  'wacvnd',
  'wac_after_vnd',
  'wacaftervnd',
  'weightedavgcostvnd',
  'weighted_avg_cost_vnd',
  'unitcostvnd',
  'unit_cost_vnd',
  'unitcostsnapshotvnd',
  'totalinventoryvaluevnd',
  'total_inventory_value_vnd',
  'totalvaluevnd',
  'total_value_vnd',
  'lastgrnunitcostvnd',
  'cogs',
  'cogstotalvnd',
  'costpricevnd',
]);

function assertNoCostKeysDeep(payload: unknown, pathLabel = 'root'): void {
  if (payload === null || payload === undefined || typeof payload !== 'object') {
    return;
  }
  if (Array.isArray(payload)) {
    payload.forEach((item, idx) =>
      assertNoCostKeysDeep(item, `${pathLabel}[${idx}]`),
    );
    return;
  }
  for (const [key, value] of Object.entries(payload as Record<string, unknown>)) {
    const normalizedKey = key.toLowerCase();
    expect(
      FORBIDDEN_COST_KEYS.has(normalizedKey),
      `Forbidden Layer-5 cost key "${key}" leaked at ${pathLabel}.${key}`,
    ).toBe(false);
    assertNoCostKeysDeep(value, `${pathLabel}.${key}`);
  }
}

interface ShowroomHarness {
  db: AtelierDbClient;
  dataDir: string;
  service: ShowroomGeoService;
  controller: ShowroomGeoController;
  redisMock: { setStockAvailable: ReturnType<typeof vi.fn> };
}

function makeMockRequest(headers: Record<string, string> = {}): Request {
  const normalized: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    normalized[k.toLowerCase()] = v;
  }
  return { headers: normalized } as unknown as Request;
}

describe('Phase 2B — Showroom Geo-Fallback (Haversine) & Atomic Branch Hold/Release (Real PGlite)', () => {
  const activeHarnesses: ShowroomHarness[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    while (activeHarnesses.length > 0) {
      const h = activeHarnesses.pop()!;
      await h.db.close();
      fs.rmSync(h.dataDir, { recursive: true, force: true });
    }
  });

  async function createHarness(): Promise<ShowroomHarness> {
    const uniqueName = `inv_geo_${crypto.randomBytes(4).toString('hex')}`;
    const tempBase =
      process.env.ATELIER_VITEST_PGLITE_ROOT ||
      process.env.TEMP ||
      path.resolve(__dirname, '../../../../.project-data/tmp');
    fs.mkdirSync(tempBase, { recursive: true });

    const db = await createIsolatedPgClient({
      databaseUrl: `postgresql://svc_inventory:test@127.0.0.1:5432/${uniqueName}`,
      dbName: uniqueName,
      forcePglite: true,
      dataDirRoot: tempBase,
    });
    const dataDir = db.dataDir ?? path.join(tempBase, uniqueName);

    const schemaSql = fs.readFileSync(
      path.resolve(__dirname, '../db/schema.sql'),
      'utf8',
    );
    // Execute schema.sql TWICE to verify 100% DDL idempotency
    await db.exec(schemaSql);
    await db.exec(schemaSql);

    // Seed warehouses: 1 central warehouse, 5 active HCM showrooms, 1 HN showroom, 1 inactive HCM showroom
    const warehouseSeeds = [
      {
        id: WH_CENTRAL_ID,
        code: 'CENTRAL_WH',
        name: 'Kho Tổng Trung Tâm HCM',
        type: 'CENTRAL',
        provinceCode: 'HCM',
        city: 'TP. Hồ Chí Minh',
        isActive: true,
        isPublic: false,
        provinceCity: 'TP. Hồ Chí Minh',
        districtName: 'Thủ Đức',
        streetAddress: 'KCN Sóng Thần, Thủ Đức',
        googleMapsUrl: null,
        lat: 10.87,
        lng: 106.76,
        priority: 1,
      },
      {
        id: WH_HCM_TD_ID,
        code: 'SR_HCM_TD',
        name: 'Showroom TryVibe Thủ Đức — Thảo Điền',
        type: 'SHOWROOM',
        provinceCode: 'HCM',
        city: 'TP. Hồ Chí Minh',
        isActive: true,
        isPublic: true,
        provinceCity: 'TP. Hồ Chí Minh',
        districtName: 'Thủ Đức',
        streetAddress: '14 Xuân Thủy, Thảo Điền, TP. Thủ Đức, TP.HCM',
        googleMapsUrl: 'https://maps.google.com/?q=10.8045,106.7345',
        lat: 10.8045,
        lng: 106.7345,
        priority: 2,
      },
      {
        id: WH_HCM_BT_ID,
        code: 'SR_HCM_BT',
        name: 'Showroom TryVibe Bình Thạnh — Landmark',
        type: 'SHOWROOM',
        provinceCode: 'HCM',
        city: 'TP. Hồ Chí Minh',
        isActive: true,
        isPublic: true,
        provinceCity: 'TP. Hồ Chí Minh',
        districtName: 'Bình Thạnh',
        streetAddress: '208 Nguyễn Hữu Cảnh, Quận Bình Thạnh, TP.HCM',
        googleMapsUrl: 'https://maps.google.com/?q=10.7942,106.7218',
        lat: 10.7942,
        lng: 106.7218,
        priority: 3,
      },
      {
        id: WH_HCM_Q1_ID,
        code: 'SR_HCM_Q1',
        name: 'Showroom TryVibe Quận 1 — Đồng Khởi',
        type: 'SHOWROOM',
        provinceCode: 'HCM',
        city: 'TP. Hồ Chí Minh',
        isActive: true,
        isPublic: true,
        provinceCity: 'TP. Hồ Chí Minh',
        districtName: 'Quận 1',
        streetAddress: '68 Đồng Khởi, Phường Bến Nghé, Quận 1, TP.HCM',
        googleMapsUrl: 'https://maps.google.com/?q=10.7769,106.7009',
        lat: 10.7769,
        lng: 106.7009,
        priority: 4,
      },
      {
        id: WH_HCM_Q3_ID,
        code: 'SR_HCM_Q3',
        name: 'Showroom TryVibe Quận 3 — Võ Văn Tần',
        type: 'SHOWROOM',
        provinceCode: 'HCM',
        city: 'TP. Hồ Chí Minh',
        isActive: true,
        isPublic: true,
        provinceCity: 'TP. Hồ Chí Minh',
        districtName: 'Quận 3',
        streetAddress: '112 Võ Văn Tần, Quận 3, TP.HCM',
        googleMapsUrl: 'https://maps.google.com/?q=10.7756,106.6889',
        lat: 10.7756,
        lng: 106.6889,
        priority: 5,
      },
      {
        id: WH_HCM_Q7_ID,
        code: 'SR_HCM_Q7',
        name: 'Showroom TryVibe Quận 7 — Phú Mỹ Hưng',
        type: 'SHOWROOM',
        provinceCode: 'HCM',
        city: 'TP. Hồ Chí Minh',
        isActive: true,
        isPublic: true,
        provinceCity: 'TP. Hồ Chí Minh',
        districtName: 'Quận 7',
        streetAddress: '101 Tôn Dật Tiên, Phú Mỹ Hưng, Quận 7, TP.HCM',
        googleMapsUrl: 'https://maps.google.com/?q=10.7289,106.7185',
        lat: 10.7289,
        lng: 106.7185,
        priority: 6,
      },
      {
        id: WH_HN_HK_ID,
        code: 'SR_HN_HK',
        name: 'Showroom TryVibe Hà Nội — Tràng Tiền',
        type: 'SHOWROOM',
        provinceCode: 'HN',
        city: 'Hà Nội',
        isActive: true,
        isPublic: true,
        provinceCity: 'Hà Nội',
        districtName: 'Hoàn Kiếm',
        streetAddress: '28 Tràng Tiền, Quận Hoàn Kiếm, Hà Nội',
        googleMapsUrl: 'https://maps.google.com/?q=21.0245,105.8565',
        lat: 21.0245,
        lng: 105.8565,
        priority: 7,
      },
      {
        id: WH_HCM_INACTIVE_ID,
        code: 'SR_HCM_OLD',
        name: 'Showroom Cũ Đã Đóng Cửa',
        type: 'SHOWROOM',
        provinceCode: 'HCM',
        city: 'TP. Hồ Chí Minh',
        isActive: false,
        isPublic: true,
        provinceCity: 'TP. Hồ Chí Minh',
        districtName: 'Thủ Đức',
        streetAddress: '99 Võ Văn Ngân, Thủ Đức',
        googleMapsUrl: 'https://maps.google.com/?q=10.8505,106.7652',
        lat: 10.8505,
        lng: 106.7652,
        priority: 8,
      },
    ];

    for (const w of warehouseSeeds) {
      await db.query(
        `INSERT INTO warehouses (
          id, code, name, type, province_code, city, address, priority, is_active,
          is_public_showroom, province_city, district_name, street_address,
          google_maps_url, latitude, longitude, opening_hours_vi, hotline
        ) VALUES (
          $1, $2, $3, $4, $5, $6, $7, $8, $9,
          $10, $11, $12, $13,
          $14, $15, $16, '09:00 – 21:30 hằng ngày', '1900 6868'
        )`,
        [
          w.id,
          w.code,
          w.name,
          w.type,
          w.provinceCode,
          w.city,
          w.streetAddress,
          w.priority,
          w.isActive,
          w.isPublic,
          w.provinceCity,
          w.districtName,
          w.streetAddress,
          w.googleMapsUrl,
          w.lat,
          w.lng,
        ],
      );
    }

    // Seed sensitive Layer-5 WAC valuations in sku_valuations to prove ZERO leakage
    for (const whId of [WH_CENTRAL_ID, WH_HCM_TD_ID, WH_HCM_BT_ID, WH_HCM_Q1_ID]) {
      await db.query(
        `INSERT INTO sku_valuations (
          sku_id, warehouse_id, on_hand_qty, weighted_avg_cost_vnd,
          total_inventory_value_vnd, last_grn_unit_cost_vnd
        ) VALUES ($1, $2, 10, 890000, 8900000, 910000)`,
        [SKU_LINEN_M, whId],
      );
    }

    const dbFacade = {
      query: db.query.bind(db),
      exec: db.exec.bind(db),
      transaction: db.transaction.bind(db),
      isReady: () => true,
    } as unknown as InventoryDatabaseService;

    const redisMock = {
      setStockAvailable: vi.fn().mockResolvedValue(undefined),
    };
    const rabbitmqMock = {
      publishDomainEvent: vi.fn().mockResolvedValue(true),
      notifyOutboxNewEvent: vi.fn(),
    } as unknown as InventoryRabbitMqService;

    const config: InventoryConfig = {
      ...loadInventoryConfig(),
      internalServiceSecret: TEST_INTERNAL_SECRET,
    };
    const inventoryService = new InventoryService(
      config,
      dbFacade,
      redisMock as unknown as InventoryRedisService,
      rabbitmqMock,
    );
    const service = new ShowroomGeoService(
      dbFacade,
      redisMock as unknown as InventoryRedisService,
      inventoryService,
    );
    const controller = new ShowroomGeoController(config, service);

    const harness: ShowroomHarness = {
      db,
      dataDir,
      service,
      controller,
      redisMock,
    };
    activeHarnesses.push(harness);
    return harness;
  }

  async function seedStock(
    db: AtelierDbClient,
    rows: Array<{
      skuId: string;
      warehouseId: string;
      productId?: string;
      skuCode?: string;
      availableQty: number;
      reservedQty?: number;
    }>,
  ): Promise<void> {
    for (const r of rows) {
      await db.query(
        `INSERT INTO stock_levels (
          sku_id, warehouse_id, product_id, sku_code, available_qty, reserved_qty
        ) VALUES ($1, $2, $3, $4, $5, $6)
        ON CONFLICT (sku_id, warehouse_id) DO UPDATE SET
          available_qty = EXCLUDED.available_qty,
          reserved_qty = EXCLUDED.reserved_qty`,
        [
          r.skuId,
          r.warehouseId,
          r.productId ?? PROD_SHIRT_ID,
          r.skuCode ?? (r.skuId === SKU_LINEN_M ? 'TV-LIN-WHT-M' : 'TV-LIN-WHT-L'),
          r.availableQty,
          r.reservedQty ?? 0,
        ],
      );
    }
  }

  it('normalizes Vietnamese diacritics, administrative prefixes, and shorthands accurately', () => {
    expect(foldVietnamese('Thủ Đức — TP. Hồ Chí Minh')).toBe('thu duc tp ho chi minh');
    expect(foldVietnamese('Đà Nẵng')).toBe('da nang');

    expect(normalizeProvinceKey('TP. Hồ Chí Minh')).toBe('ho chi minh');
    expect(normalizeProvinceKey('HCM')).toBe('ho chi minh');
    expect(normalizeProvinceKey('Sài Gòn')).toBe('ho chi minh');
    expect(normalizeProvinceKey('TP. Hà Nội')).toBe('ha noi');
    expect(normalizeProvinceKey('HN')).toBe('ha noi');

    expect(normalizeDistrictKey('TP. Thủ Đức')).toBe('thu duc');
    expect(normalizeDistrictKey('thu duc')).toBe('thu duc');
    expect(normalizeDistrictKey('Q1')).toBe('quan 1');
    expect(normalizeDistrictKey('Quận 1')).toBe('quan 1');
    expect(normalizeDistrictKey('Quận 10')).toBe('quan 10');
    expect(normalizeDistrictKey('Quận Hoàn Kiếm')).toBe('hoan kiem');
    expect(normalizeDistrictKey('Bình Thạnh')).toBe('binh thanh');
  });

  it('supports paginated listShowrooms and upsertShowroomGeo with Zod validation & zero WAC leakage', async () => {
    const { service } = await createHarness();

    // Public-only listing excludes CENTRAL_WH and inactive showroom (6 active public showrooms)
    const publicPage1 = await service.listShowrooms({
      isPublicOnly: true,
      page: 1,
      limit: 3,
    });
    expect(publicPage1.total).toBe(6);
    expect(publicPage1.totalPages).toBe(2);
    expect(publicPage1.items).toHaveLength(3);
    expect(publicPage1.items.every((s) => s.isPublicShowroom && s.isActive)).toBe(true);
    expect(publicPage1.items.some((s) => s.warehouseCode === 'CENTRAL_WH')).toBe(false);
    assertNoCostKeysDeep(publicPage1);

    // Filter by province alias ('HCM') + unaccented search ('thu duc')
    const hcmSearch = await service.listShowrooms({
      isPublicOnly: true,
      provinceCity: 'HCM',
      search: 'thu duc',
    });
    expect(hcmSearch.total).toBe(1);
    expect(hcmSearch.items[0].warehouseId).toBe(WH_HCM_TD_ID);

    // Upsert geo metadata on a showroom
    const updated = await service.upsertShowroomGeo(WH_HCM_TD_ID, {
      isPublicShowroom: true,
      provinceCity: 'TP. Hồ Chí Minh',
      districtName: 'Thủ Đức',
      streetAddress: '22 Xuân Thủy, Thảo Điền, TP. Thủ Đức, TP.HCM',
      googleMapsUrl: 'https://maps.google.com/?q=10.8050,106.7350',
      latitude: 10.805,
      longitude: 106.735,
      openingHoursVi: '08:30 – 22:00 hằng ngày',
      hotline: '028 3899 6868',
    });
    expect(ShowroomGeoSchema.parse(updated)).toEqual(updated);
    expect(updated.streetAddress).toContain('22 Xuân Thủy');
    expect(updated.openingHoursVi).toBe('08:30 – 22:00 hằng ngày');
    expect(updated.latitude).toBe(10.805);
    assertNoCostKeysDeep(updated);

    // Rejects invalid half-coordinate pair & dangerous URL
    await expect(
      service.upsertShowroomGeo(WH_HCM_TD_ID, {
        provinceCity: 'TP. Hồ Chí Minh',
        districtName: 'Thủ Đức',
        latitude: 10.8,
      }),
    ).rejects.toBeInstanceOf(ApiDomainException);

    await expect(
      service.upsertShowroomGeo(WH_HCM_TD_ID, {
        provinceCity: 'TP. Hồ Chí Minh',
        districtName: 'Thủ Đức',
        googleMapsUrl: 'javascript:alert(1)',
      }),
    ).rejects.toBeInstanceOf(ApiDomainException);
  });

  it('returns exact district match when available_qty > 0 with Vietnamese disclaimer & excludes central/inactive warehouses', async () => {
    const { db, service } = await createHarness();
    await seedStock(db, [
      { skuId: SKU_LINEN_M, warehouseId: WH_CENTRAL_ID, availableQty: 50 },
      { skuId: SKU_LINEN_M, warehouseId: WH_HCM_INACTIVE_ID, availableQty: 20 },
      { skuId: SKU_LINEN_M, warehouseId: WH_HCM_TD_ID, availableQty: 4 },
      { skuId: SKU_LINEN_M, warehouseId: WH_HCM_BT_ID, availableQty: 3 },
      { skuId: SKU_LINEN_M, warehouseId: WH_HCM_Q1_ID, availableQty: 2 },
      { skuId: SKU_LINEN_M, warehouseId: WH_HN_HK_ID, availableQty: 9 },
    ]);

    // Unaccented district query ("thu duc") + province alias ("HCM")
    const result = await service.queryShowroomAvailability({
      skuId: SKU_LINEN_M,
      districtQuery: 'thu duc',
      provinceQuery: 'HCM',
      channel: O2OInteractionChannel.ZALO_OA,
    });

    expect(ShowroomAvailabilityResultSchema.parse(result)).toEqual(result);
    expect(result.requestedAreaHasStock).toBe(true);
    expect(result.requestedAreaMatch).not.toBeNull();
    expect(result.requestedAreaMatch?.warehouseId).toBe(WH_HCM_TD_ID);
    expect(result.requestedAreaMatch?.availableQty).toBe(4);
    expect(result.requestedAreaMatch?.isRequestedArea).toBe(true);
    expect(result.requestedAreaMatch?.eligibleForZeroVndHold).toBe(true);
    expect(result.requestedAreaBranches).toHaveLength(1);

    // Nearby same-province fallbacks (Bình Thạnh before Quận 1; never Hà Nội or CENTRAL_WH)
    expect(result.nearestFallbacks.map((b) => b.warehouseId)).toEqual([
      WH_HCM_BT_ID,
      WH_HCM_Q1_ID,
    ]);
    expect(result.nearestFallbacks[0].distanceKm!).toBeLessThan(
      result.nearestFallbacks[1].distanceKm!,
    );

    // Total across public active showrooms ONLY (4 + 3 + 2 + 9 = 18; excludes 50 central + 20 inactive)
    expect(result.totalAvailableAcrossShowrooms).toBe(18);
    expect(result.disclaimerVi).toBe(SHOWROOM_STOCK_DISCLAIMER_VI);
    expect(result.googleMapsLinksStripped).toBe(false);
    expect(result.requestedAreaMatch?.googleMapsUrl).toContain('maps.google.com');
    assertNoCostKeysDeep(result);
  });

  it('triggers Haversine Geo-Fallback returning 3 nearest same-province showrooms ordered by distance when requested district is OOS', async () => {
    const { db, service } = await createHarness();

    // Thủ Đức is OUT OF STOCK (0), while 4 other HCM showrooms + 1 HN showroom have stock
    await seedStock(db, [
      { skuId: SKU_LINEN_M, warehouseId: WH_CENTRAL_ID, availableQty: 100 },
      { skuId: SKU_LINEN_M, warehouseId: WH_HCM_TD_ID, availableQty: 0 },
      { skuId: SKU_LINEN_M, warehouseId: WH_HCM_BT_ID, availableQty: 5 },
      { skuId: SKU_LINEN_M, warehouseId: WH_HCM_Q1_ID, availableQty: 1 }, // walk-in OK, zero-VND hold not eligible
      { skuId: SKU_LINEN_M, warehouseId: WH_HCM_Q3_ID, availableQty: 3 },
      { skuId: SKU_LINEN_M, warehouseId: WH_HCM_Q7_ID, availableQty: 8 },
      { skuId: SKU_LINEN_M, warehouseId: WH_HN_HK_ID, availableQty: 40 },
    ]);

    // Query ONLY with districtQuery = 'Thủ đức' (province + origin coords inferred from Thủ Đức showroom!)
    const result = await service.queryShowroomAvailability({
      skuId: SKU_LINEN_M,
      districtName: 'Thủ đức',
      maxFallbacks: 3,
      channel: O2OInteractionChannel.FACEBOOK_MESSENGER,
    });

    expect(ShowroomAvailabilityResultSchema.parse(result)).toEqual(result);
    expect(result.requestedAreaHasStock).toBe(false);
    expect(result.requestedAreaMatch).toBeNull();
    expect(result.requestedAreaBranches).toEqual([]);
    expect(result.nearestFallbacks).toHaveLength(3);

    // Distance from Thủ Đức (10.8045, 106.7345):
    // 1. Bình Thạnh (10.7942, 106.7218) ~ 1.80 km
    // 2. Quận 1    (10.7769, 106.7009) ~ 4.79 km
    // 3. Quận 3    (10.7756, 106.6889) ~ 5.93 km
    // (Quận 7 ~ 8.59 km excluded by maxFallbacks=3; Hà Nội ~1140 km strictly excluded by same-province filter!)
    expect(result.nearestFallbacks.map((b) => b.warehouseId)).toEqual([
      WH_HCM_BT_ID,
      WH_HCM_Q1_ID,
      WH_HCM_Q3_ID,
    ]);
    expect(result.nearestFallbacks.some((b) => b.warehouseId === WH_HN_HK_ID)).toBe(
      false,
    );

    // Strictly ascending Haversine distances matching computeHaversineDistanceKm
    const expectedBtDist = computeHaversineDistanceKm(10.8045, 106.7345, 10.7942, 106.7218);
    const expectedQ1Dist = computeHaversineDistanceKm(10.8045, 106.7345, 10.7769, 106.7009);
    const expectedQ3Dist = computeHaversineDistanceKm(10.8045, 106.7345, 10.7756, 106.6889);

    expect(result.nearestFallbacks[0].distanceKm).toBe(expectedBtDist);
    expect(result.nearestFallbacks[1].distanceKm).toBe(expectedQ1Dist);
    expect(result.nearestFallbacks[2].distanceKm).toBe(expectedQ3Dist);
    expect(result.nearestFallbacks[0].distanceKm!).toBeLessThan(
      result.nearestFallbacks[1].distanceKm!,
    );
    expect(result.nearestFallbacks[1].distanceKm!).toBeLessThan(
      result.nearestFallbacks[2].distanceKm!,
    );

    // Rich branch details + zero-VND eligibility flag per branch/SKU
    expect(result.nearestFallbacks[0].streetAddress).toContain('208 Nguyễn Hữu Cảnh');
    expect(result.nearestFallbacks[0].googleMapsUrl).toContain('maps.google.com');
    expect(result.nearestFallbacks[0].openingHoursVi).toBe('09:00 – 21:30 hằng ngày');
    expect(result.nearestFallbacks[0].eligibleForZeroVndHold).toBe(true);
    expect(result.nearestFallbacks[1].eligibleForZeroVndHold).toBe(false); // avail = 1 < 2
    expect(result.nearestFallbacks[0].availableSkus[0]).toMatchObject({
      skuId: SKU_LINEN_M,
      skuCode: 'TV-LIN-WHT-M',
      availableQty: 5,
      eligibleForZeroVndHold: true,
    });
    assertNoCostKeysDeep(result);
  });

  it('handles non-showroom district with explicit GPS coords, multi-SKU queries, and strips Google Maps URLs on TikTok Shop / Shopee', async () => {
    const { db, service } = await createHarness();
    await seedStock(db, [
      { skuId: SKU_LINEN_M, warehouseId: WH_HCM_Q7_ID, availableQty: 3 },
      { skuId: SKU_LINEN_L, warehouseId: WH_HCM_Q7_ID, availableQty: 2 },
      { skuId: SKU_LINEN_M, warehouseId: WH_HCM_Q1_ID, availableQty: 4 },
      { skuId: SKU_LINEN_L, warehouseId: WH_HCM_BT_ID, availableQty: 6 },
    ]);

    // Customer near Nhà Bè / Quận 7 asking for "Nhà Bè" (no showroom there) on TIKTOK_SHOP
    const result = await service.queryShowroomAvailability({
      skuIds: [SKU_LINEN_M, SKU_LINEN_L],
      districtQuery: 'Nhà Bè',
      provinceQuery: 'TP. Hồ Chí Minh',
      latitude: 10.71,
      longitude: 106.72,
      channel: O2OInteractionChannel.TIKTOK_SHOP,
    });

    expect(ShowroomAvailabilityResultSchema.parse(result)).toEqual(result);
    expect(result.requestedAreaHasStock).toBe(false);
    expect(result.nearestFallbacks.map((b) => b.warehouseId)).toEqual([
      WH_HCM_Q7_ID,
      WH_HCM_Q1_ID,
      WH_HCM_BT_ID,
    ]);
    // Q7 carries BOTH SKUs (3 + 2 = 5)
    expect(result.nearestFallbacks[0].availableQty).toBe(5);
    expect(result.nearestFallbacks[0].availableSkus).toHaveLength(2);

    // Marketplace policy: Google Maps URLs strictly stripped on TIKTOK_SHOP
    expect(result.googleMapsLinksStripped).toBe(true);
    for (const branch of result.nearestFallbacks) {
      expect(branch.googleMapsUrl).toBeNull();
    }
    assertNoCostKeysDeep(result);
  });

  it('atomically holds showroom stock when available >= 2, blocks LOW_STOCK_HOLD_BLOCKED when available <= 1, writes ledger, and supports idempotent release', async () => {
    const { db, service, redisMock } = await createHarness();
    await seedStock(db, [
      { skuId: SKU_LINEN_M, warehouseId: WH_HCM_BT_ID, availableQty: 3, reservedQty: 0 },
      { skuId: SKU_LINEN_L, warehouseId: WH_HCM_BT_ID, availableQty: 1, reservedQty: 0 },
      { skuId: SKU_LINEN_M, warehouseId: WH_CENTRAL_ID, availableQty: 20, reservedQty: 0 },
    ]);

    // 1. Central (non-public) warehouse rejected
    await expect(
      service.holdShowroomStock({
        warehouseId: WH_CENTRAL_ID,
        items: [{ skuId: SKU_LINEN_M, quantity: 1 }],
        reservationRef: 'ORD-RSV-CENTRAL-01',
      }),
    ).rejects.toMatchObject({
      code: ErrorCode.VALIDATION_ERROR,
      details: expect.objectContaining({
        violationCode:
          InStoreReservationAntiHoardViolationCode.INVALID_SHOWROOM_WAREHOUSE,
      }),
    });

    // 2. Multi-SKU atomic rollback: SKU_LINEN_M has 3 (>= 2), SKU_LINEN_L has 1 (< 2) -> WHOLE TX blocked!
    try {
      await service.holdShowroomStock({
        warehouseId: WH_HCM_BT_ID,
        items: [
          { skuId: SKU_LINEN_M, quantity: 1 },
          { skuId: SKU_LINEN_L, quantity: 1 },
        ],
        minBranchAvailableQty: 2,
        reservationRef: 'ORD-RSV-BLOCKED-01',
      });
      expect.unreachable('Expected LOW_STOCK_HOLD_BLOCKED');
    } catch (err) {
      expect(err).toBeInstanceOf(ShowroomStockHoldError);
      const holdErr = err as ShowroomStockHoldError;
      expect(holdErr.getStatus()).toBe(409);
      expect(holdErr.code).toBe(LOW_STOCK_HOLD_BLOCKED);
      expect(holdErr.details?.violationCode).toBe(
        InStoreReservationAntiHoardViolationCode.BRANCH_LOW_STOCK_BELOW_THRESHOLD,
      );
    }

    // Verify SKU_LINEN_M was NOT touched after rollback
    const afterBlockedStock = await db.query<{
      available_qty: number;
      reserved_qty: number;
    }>(
      `SELECT available_qty, reserved_qty FROM stock_levels WHERE warehouse_id = $1 AND sku_id = $2`,
      [WH_HCM_BT_ID, SKU_LINEN_M],
    );
    expect(Number(afterBlockedStock.rows[0].available_qty)).toBe(3);
    expect(Number(afterBlockedStock.rows[0].reserved_qty)).toBe(0);

    // 3. Valid hold on SKU_LINEN_M (available=3 >= 2, quantity=1)
    const holdRes = await service.holdShowroomStock({
      warehouseId: WH_HCM_BT_ID,
      items: [{ skuId: SKU_LINEN_M, quantity: 1 }],
      minBranchAvailableQty: 2,
      reservationRef: 'ORD-RSV-20261224-0001',
    });
    expect(holdRes.held).toBe(true);
    expect(holdRes.idempotentReplay).toBe(false);
    expect(holdRes.streetAddress).toBe('208 Nguyễn Hữu Cảnh, Quận Bình Thạnh, TP.HCM');
    expect(holdRes.googleMapsUrl).toBe('https://maps.google.com/?q=10.7942,106.7218');
    expect(holdRes.items).toHaveLength(1);
    expect(holdRes.items[0]).toMatchObject({
      skuId: SKU_LINEN_M,
      quantity: 1,
      previousAvailableQty: 3,
      remainingAvailableQty: 2,
      reservedQty: 1,
    });
    expect(redisMock.setStockAvailable).toHaveBeenCalledWith(SKU_LINEN_M, 22); // 20 central + 2 BT
    assertNoCostKeysDeep(holdRes);

    // 4. Idempotent replay of holdShowroomStock with same reservationRef does NOT double-deduct
    const holdReplay = await service.holdShowroomStock({
      warehouseId: WH_HCM_BT_ID,
      items: [{ skuId: SKU_LINEN_M, quantity: 1 }],
      minBranchAvailableQty: 2,
      reservationRef: 'ORD-RSV-20261224-0001',
    });
    expect(holdReplay.held).toBe(true);
    expect(holdReplay.idempotentReplay).toBe(true);
    expect(holdReplay.streetAddress).toBe('208 Nguyễn Hữu Cảnh, Quận Bình Thạnh, TP.HCM');
    expect(holdReplay.googleMapsUrl).toBe('https://maps.google.com/?q=10.7942,106.7218');
    expect(holdReplay.items[0].remainingAvailableQty).toBe(2);
    expect(holdReplay.items[0].reservedQty).toBe(1);

    // 5. Second independent hold succeeds when remaining available is exactly 2 (>= 2) -> drops available to 1
    const secondHold = await service.holdShowroomStock({
      warehouseId: WH_HCM_BT_ID,
      items: [{ skuId: SKU_LINEN_M, quantity: 1 }],
      minBranchAvailableQty: 2,
      reservationRef: 'ORD-RSV-20261224-0002',
    });
    expect(secondHold.items[0].remainingAvailableQty).toBe(1);
    expect(secondHold.items[0].reservedQty).toBe(2);

    // 6. Third independent hold now BLOCKED with LOW_STOCK_HOLD_BLOCKED because available === 1 < 2
    await expect(
      service.holdShowroomStock({
        warehouseId: WH_HCM_BT_ID,
        items: [{ skuId: SKU_LINEN_M, quantity: 1 }],
        minBranchAvailableQty: 2,
        reservationRef: 'ORD-RSV-20261224-0003',
      }),
    ).rejects.toMatchObject({
      code: LOW_STOCK_HOLD_BLOCKED,
    });

    // 7. Release first reservation -> restores available 1 -> 2, reserved 2 -> 1, writes IN_STORE_RESERVE_RELEASE ledger
    const releaseRes = await service.releaseShowroomStock({
      warehouseId: WH_HCM_BT_ID,
      items: [{ skuId: SKU_LINEN_M, quantity: 1 }],
      reservationRef: 'ORD-RSV-20261224-0001',
      reason: 'EXPIRED_RELEASED',
    });
    expect(releaseRes.released).toBe(true);
    expect(releaseRes.idempotentReplay).toBe(false);
    expect(releaseRes.items[0]).toMatchObject({
      skuId: SKU_LINEN_M,
      releasedQty: 1,
      previousAvailableQty: 1,
      remainingAvailableQty: 2,
      reservedQty: 1,
    });
    assertNoCostKeysDeep(releaseRes);

    // 8. Releasing the SAME reservationRef a second time is 100% idempotent (no double restoration, no duplicate ledger)
    const releaseReplay = await service.releaseShowroomStock({
      warehouseId: WH_HCM_BT_ID,
      items: [{ skuId: SKU_LINEN_M, quantity: 1 }],
      reservationRef: 'ORD-RSV-20261224-0001',
      reason: 'EXPIRED_RELEASED',
    });
    expect(releaseReplay.released).toBe(true);
    expect(releaseReplay.idempotentReplay).toBe(true);
    expect(releaseReplay.items[0].remainingAvailableQty).toBe(2);
    expect(releaseReplay.items[0].reservedQty).toBe(1);

    // Verify immutable ledger audit trail for ORD-RSV-20261224-0001 (exactly 1 HOLD + 1 RELEASE)
    const ledgerRes = await db.query<{
      reason: string;
      reason_code: string;
      delta_available: number;
      delta_reserved: number;
      reference_type: string;
    }>(
      `SELECT reason, reason_code, delta_available, delta_reserved, reference_type
       FROM inventory_ledger
       WHERE warehouse_id = $1 AND reference_id = $2
       ORDER BY created_at ASC`,
      [WH_HCM_BT_ID, 'ORD-RSV-20261224-0001'],
    );
    expect(ledgerRes.rows).toHaveLength(2);
    expect(ledgerRes.rows[0]).toMatchObject({
      reason: IN_STORE_LEDGER_REASON.HOLD,
      reason_code: IN_STORE_LEDGER_REASON.HOLD,
      delta_available: -1,
      delta_reserved: 1,
      reference_type: 'IN_STORE_RESERVATION',
    });
    expect(ledgerRes.rows[1]).toMatchObject({
      reason: IN_STORE_LEDGER_REASON.RELEASE,
      reason_code: 'EXPIRED_RELEASED',
      delta_available: 1,
      delta_reserved: -1,
      reference_type: 'IN_STORE_RESERVATION',
    });

    // 9. Safe GREATEST(0, reserved_qty - qty) floor: releasing 5 when only 1 is reserved restores only 1 & reserved becomes 0
    const releaseOversized = await service.releaseShowroomStock({
      warehouseId: WH_HCM_BT_ID,
      items: [{ skuId: SKU_LINEN_M, quantity: 5 }],
      reservationRef: 'ORD-RSV-20261224-0002',
      reason: 'CANCELLED_BY_CUSTOMER',
    });
    expect(releaseOversized.items[0].releasedQty).toBe(1);
    expect(releaseOversized.items[0].remainingAvailableQty).toBe(3); // back to original 3, zero phantom stock!
    expect(releaseOversized.items[0].reservedQty).toBe(0);
  });

  it('enforces x-internal-service-secret / x-internal-secret guard on ShowroomGeoController routes', async () => {
    const { db, controller } = await createHarness();
    await seedStock(db, [
      { skuId: SKU_LINEN_M, warehouseId: WH_HCM_BT_ID, availableQty: 4 },
    ]);

    // Missing secret -> 403 FORBIDDEN
    await expect(
      controller.listShowrooms(
        undefined,
        undefined,
        undefined,
        undefined,
        'true',
        undefined,
        undefined,
        makeMockRequest({}),
      ),
    ).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
    });

    // Wrong secret -> 403 FORBIDDEN
    await expect(
      controller.postShowroomAvailability(
        { skuId: SKU_LINEN_M, districtQuery: 'Bình Thạnh' },
        makeMockRequest({ 'x-internal-service-secret': 'wrong-secret' }),
      ),
    ).rejects.toMatchObject({
      code: ErrorCode.FORBIDDEN,
    });

    // Valid x-internal-service-secret works across GET/POST/PUT routes
    const reqNewHeader = makeMockRequest({
      'x-internal-service-secret': TEST_INTERNAL_SECRET,
    });
    const listEnvelope = await controller.listShowrooms(
      '1',
      '10',
      'HCM',
      undefined,
      'true',
      undefined,
      undefined,
      reqNewHeader,
    );
    expect(listEnvelope.success).toBe(true);
    expect(listEnvelope.data?.total).toBe(5);

    const availEnvelope = await controller.getShowroomAvailability(
      undefined,
      undefined,
      SKU_LINEN_M,
      undefined,
      undefined,
      undefined,
      undefined,
      'Bình Thạnh',
      undefined,
      'TP. Hồ Chí Minh',
      undefined,
      undefined,
      undefined,
      O2OInteractionChannel.WEB_STOREFRONT,
      '3',
      reqNewHeader,
    );
    expect(availEnvelope.success).toBe(true);
    expect(availEnvelope.data?.requestedAreaHasStock).toBe(true);
    assertNoCostKeysDeep(availEnvelope);

    // Valid legacy x-internal-secret also works for hold + release (with qty alias!)
    const reqLegacyHeader = makeMockRequest({
      'x-internal-secret': TEST_INTERNAL_SECRET,
    });
    const holdEnvelope = await controller.holdShowroomStock(
      {
        pickupWarehouseId: WH_HCM_BT_ID,
        orderCode: 'ORD-RSV-CTRL-01',
        items: [{ skuId: SKU_LINEN_M, qty: 1 }],
      },
      reqLegacyHeader,
    );
    expect(holdEnvelope.success).toBe(true);
    expect(holdEnvelope.data?.items[0].remainingAvailableQty).toBe(3);

    const releaseEnvelope = await controller.releaseShowroomStock(
      {
        warehouseId: WH_HCM_BT_ID,
        reservationRef: 'ORD-RSV-CTRL-01',
        reason: 'CANCELLED_BY_CUSTOMER',
      },
      reqNewHeader,
    );
    expect(releaseEnvelope.success).toBe(true);
    expect(releaseEnvelope.data?.items[0].remainingAvailableQty).toBe(4);
    expect(releaseEnvelope.data?.items[0].reservedQty).toBe(0);
  });

  it('idempotently backfills legacy HN_ATELIER & HCM_SHOWROOM SHOWROOM rows on schema.sql re-run while preserving CENTRAL_WH as private', async () => {
    const { db } = await createHarness();
    const legacyHnId = '99999999-9999-4999-8999-999999999901';
    const legacyHcmId = '99999999-9999-4999-8999-999999999902';

    await db.query(
      `INSERT INTO warehouses (
        id, code, name, type, province_code, city, address, priority, is_active, is_public_showroom
      ) VALUES
        ($1, 'HN_ATELIER', 'Atelier Flagship Hà Nội', 'SHOWROOM', 'HN', 'Hà Nội', '28 Phố Tràng Tiền, Quận Hoàn Kiếm, Hà Nội', 1, TRUE, FALSE),
        ($2, 'HCM_SHOWROOM', 'Showroom Thảo Điền TP.HCM', 'SHOWROOM', 'HCM', 'TP. Hồ Chí Minh', '14 Xuân Thủy, Thảo Điền, TP. Thủ Đức, TP.HCM', 2, TRUE, FALSE)`,
      [legacyHnId, legacyHcmId],
    );

    const schemaSql = fs.readFileSync(
      path.resolve(__dirname, '../db/schema.sql'),
      'utf8',
    );
    // Execute schema.sql twice to prove idempotency
    await db.exec(schemaSql);
    await db.exec(schemaSql);

    const rows = await db.query<{
      code: string;
      is_public_showroom: boolean;
      province_city: string;
      district_name: string;
      street_address: string | null;
      latitude: number | null;
      longitude: number | null;
      hotline: string | null;
      google_maps_url: string | null;
    }>(
      `SELECT code, is_public_showroom, province_city, district_name, street_address,
              latitude, longitude, hotline, google_maps_url
       FROM warehouses
       WHERE code IN ('HN_ATELIER', 'HCM_SHOWROOM', 'CENTRAL_WH')
       ORDER BY code ASC`,
    );

    const byCode = new Map(rows.rows.map((r) => [r.code, r]));
    const hn = byCode.get('HN_ATELIER');
    const hcm = byCode.get('HCM_SHOWROOM');
    const central = byCode.get('CENTRAL_WH');

    expect(hn?.is_public_showroom).toBe(true);
    expect(hn?.province_city).toBe('Hà Nội');
    expect(hn?.district_name).toBe('Quận Hoàn Kiếm');
    expect(Number(hn?.latitude)).toBeCloseTo(21.0245, 4);
    expect(Number(hn?.longitude)).toBeCloseTo(105.8565, 4);
    expect(hn?.hotline).toBeTruthy();
    expect(hn?.google_maps_url).toContain('maps.google.com');

    expect(hcm?.is_public_showroom).toBe(true);
    expect(hcm?.province_city).toBe('TP. Hồ Chí Minh');
    expect(hcm?.district_name).toBe('TP. Thủ Đức');
    expect(Number(hcm?.latitude)).toBeCloseTo(10.8049, 4);
    expect(Number(hcm?.longitude)).toBeCloseTo(106.7347, 4);
    expect(hcm?.hotline).toBeTruthy();
    expect(hcm?.google_maps_url).toContain('maps.google.com');

    expect(central?.is_public_showroom).toBe(false);
  });

  it('Phase B O2O POS Loop Closure: commitAndShipShowroomStock transitions reserved_qty -> committed_qty -> outboundShip inside 1 transaction with FIFO batch code and zero double stock deduction', async () => {
    const { db, service, controller } = await createHarness();
    await seedStock(db, [
      { skuId: SKU_LINEN_M, warehouseId: WH_HCM_TD_ID, availableQty: 5 },
    ]);

    const lotId = '95000000-0000-4000-8000-000000000001';
    await db.query(
      `INSERT INTO inventory_cost_lots (
         lot_id, sku_id, warehouse_id, batch_code, initial_qty, remaining_qty, landed_unit_cost_vnd
       ) VALUES ($1, $2, $3, 'LOT-O2O-FIFO-2026', 5, 5, 890000)`,
      [lotId, SKU_LINEN_M, WH_HCM_TD_ID],
    );

    // 1. Hold 2 units for O2O reservation -> available: 5 -> 3, reserved: 0 -> 2, committed: 0
    await service.holdShowroomStock({
      warehouseId: WH_HCM_TD_ID,
      items: [{ skuId: SKU_LINEN_M, quantity: 2 }],
      minBranchAvailableQty: 2,
      reservationRef: 'O2O-20261226-POS001',
    });

    const orderId = '96000000-0000-4000-8000-000000000001';
    const orderItemId = '97000000-0000-4000-8000-000000000001';

    // 2. Commit & ship at POS counter via controller (/internal/showrooms/commit-and-ship)
    const reqHeader = makeMockRequest({ 'x-internal-secret': TEST_INTERNAL_SECRET });
    const commitEnvelope = await controller.commitAndShipShowroomStock(
      {
        warehouseId: WH_HCM_TD_ID,
        orderId,
        orderCode: 'O2O-20261226-POS001',
        reservationRef: 'O2O-20261226-POS001',
        items: [{ skuId: SKU_LINEN_M, quantity: 2, orderItemId }],
        actorId: 'cashier-td@tryvibe.vn',
      },
      reqHeader,
    );

    expect(commitEnvelope.success).toBe(true);
    expect(commitEnvelope.data?.completed).toBe(true);
    expect(commitEnvelope.data?.idempotentReplay).toBe(false);
    expect(commitEnvelope.data?.totalCogsVnd).toBe(1_780_000);
    expect(commitEnvelope.data?.items[0]).toMatchObject({
      skuId: SKU_LINEN_M,
      orderItemId,
      shippedQty: 2,
      unitCostSnapshotVnd: 890_000,
      cogsTotalVnd: 1_780_000,
      supplierBatchCode: 'LOT-O2O-FIFO-2026',
    });

    // 3. Stock level check: available stays 3, reserved drops 2 -> 0, committed drops 2 -> 0 (ZERO double deduction!)
    const stockRes = await db.query<{
      available_qty: number;
      reserved_qty: number;
      committed_qty: number;
    }>(
      `SELECT available_qty, reserved_qty, committed_qty FROM stock_levels WHERE warehouse_id = $1 AND sku_id = $2`,
      [WH_HCM_TD_ID, SKU_LINEN_M],
    );
    expect(stockRes.rows[0]).toMatchObject({
      available_qty: 3,
      reserved_qty: 0,
      committed_qty: 0,
    });

    // 4. Replay is 100% idempotent (zero extra stock or FIFO lot deduction)
    const replayEnvelope = await controller.commitAndShipShowroomStock(
      {
        warehouseId: WH_HCM_TD_ID,
        orderId,
        orderCode: 'O2O-20261226-POS001',
        reservationRef: 'O2O-20261226-POS001',
        items: [{ skuId: SKU_LINEN_M, quantity: 2, orderItemId }],
      },
      reqHeader,
    );
    expect(replayEnvelope.data?.idempotentReplay).toBe(true);
    const lotAfter = await db.query<{ remaining_qty: number }>(
      `SELECT remaining_qty FROM inventory_cost_lots WHERE lot_id = $1`,
      [lotId],
    );
    expect(Number(lotAfter.rows[0]?.remaining_qty)).toBe(3);
  });
});
