import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Request } from 'express';
import { afterEach, describe, expect, it } from 'vitest';
import { WarehouseType } from '@atelier/contracts';
import { createIsolatedPgClient, type AtelierDbClient } from '@atelier/db-client';
import { ApiDomainException } from '../../common/api-exception';
import type { InventoryConfig } from '../../config/env';
import { SupplierOnboardingController } from '../../controllers/supplier-onboarding.controller';
import type { InventoryDatabaseService } from '../../infra/database.service';
import { B2bSourcingService } from '../b2b-sourcing.service';
import {
  SupplierOnboardingService,
  hashPortalTokenSha256,
} from '../supplier-onboarding.service';

const INTERNAL_SECRET = 'test-onboarding-internal-secret';
const WH_CENTRAL_ID = '71111111-1111-4111-8111-111111111101';
const WH_HCM_ID = '71111111-1111-4111-8111-111111111102';
const SUP_A_ID = '72222222-2222-4222-8222-222222222201';
const SUP_B_ID = '72222222-2222-4222-8222-222222222202';
const RFQ_OPEN_ID = '73333333-3333-4333-8333-333333333301';

function makeReq(secret = INTERNAL_SECRET, actorEmail = 'buyer@tryvibe.vn'): Request {
  return {
    headers: {
      ...(secret ? { 'x-internal-secret': secret } : {}),
      'x-user-email': actorEmail,
    },
  } as unknown as Request;
}

describe('SupplierOnboardingService & SupplierOnboardingController (SHA-256 Magic-Link Portal & Atomic Sample Approval)', () => {
  const activeClients: Array<{ db: AtelierDbClient; dataDir: string }> = [];

  afterEach(async () => {
    while (activeClients.length > 0) {
      const entry = activeClients.pop()!;
      await entry.db.close();
      fs.rmSync(entry.dataDir, { recursive: true, force: true });
    }
  });

  async function createHarness() {
    const uniqueName = `inv_onb_${crypto.randomBytes(4).toString('hex')}`;
    const tempBase =
      process.env.TEMP || path.resolve(__dirname, '../../../../../.project-data/tmp');
    const db = await createIsolatedPgClient({
      databaseUrl: `postgresql://svc_inventory:test@127.0.0.1:5432/${uniqueName}`,
      dbName: uniqueName,
      forcePglite: true,
      dataDirRoot: tempBase,
    });
    const dataDir = db.dataDir ?? path.join(tempBase, uniqueName);
    activeClients.push({ db, dataDir });

    const schemaSql = fs.readFileSync(
      path.resolve(__dirname, '../../db/schema.sql'),
      'utf8',
    );
    // Execute twice to verify idempotency of new DDL + YaMe supplier name cleanup
    await db.exec(schemaSql);
    await db.exec(schemaSql);

    await db.query(
      `INSERT INTO warehouses (id, code, name, type, province_code, city, priority, is_active)
       VALUES
         ($1, 'CENTRAL_WH', 'Kho Tổng Miền Bắc', $3, 'HN', 'Hà Nội', 1, TRUE),
         ($2, 'HCM_SHOWROOM', 'Cửa hàng Thảo Điền', $4, 'HCM', 'TP.HCM', 2, TRUE)`,
      [WH_CENTRAL_ID, WH_HCM_ID, WarehouseType.CENTRAL, WarehouseType.SHOWROOM],
    );

    await db.query(
      `INSERT INTO suppliers (
         id, code, name, contact_name, contact_email, lead_time_days, payment_terms_days,
         status, is_active, legal_name, bank_account_no, payment_term_code
       ) VALUES
         ($1, 'SUP-A-SILK', 'YaMe Tech-Knit Partner A (Dệt Kim Coolmax & Pique)', 'Chị Lan', 'lan@sup-a.vn', 5, 30, 'ACTIVE', TRUE, 'Công ty TNHH Dệt Lụa Tơ Tằm Bảo Lộc Atelier', '1903888999', '30_70'),
         ($2, 'SUP-B-LINEN', 'Xưởng May Denim & Quần Âu Nam Sài Gòn', 'Anh Hùng', 'hung@sup-b.vn', 7, 15, 'ACTIVE', TRUE, 'Hộ KD May Mặc Sài Gòn', '007100222333', 'COD_B2B')`,
      [SUP_A_ID, SUP_B_ID],
    );

    // Re-run schema to assert idempotent YaMe supplier name cleanup works on existing rows
    await db.exec(schemaSql);

    await db.query(
      `INSERT INTO rfq_requests (
         id, rfq_number, title, warehouse_id, status, target_supplier_ids_jsonb, notes
       ) VALUES ($1, 'RFQ-2026-SEED01', 'Báo giá tái nhập Áo Sơ Mi Oxford', $2, 'RFQ_OPEN', '[]'::jsonb, 'Ưu tiên vải chống nhăn')`,
      [RFQ_OPEN_ID, WH_CENTRAL_ID],
    );

    const dbServiceStub = {
      query: (sql: string, params?: unknown[]) => db.query(sql, params),
      exec: (sql: string) => db.exec(sql),
      transaction: <T>(fn: Parameters<AtelierDbClient['transaction']>[0]) =>
        db.transaction(fn) as Promise<T>,
    } as unknown as InventoryDatabaseService;

    const onboarding = new SupplierOnboardingService(dbServiceStub);
    const sourcing = new B2bSourcingService(dbServiceStub);
    const controller = new SupplierOnboardingController(onboarding, {
      internalServiceSecret: INTERNAL_SECRET,
    } as InventoryConfig);

    return { db, onboarding, sourcing, controller };
  }

  it('stores ONLY SHA-256 token_hash (never rawToken), isolates supplier portal view without bank secrets, and supports revocation/hardDelete', async () => {
    const { db, controller } = await createHarness();

    await expect(
      controller.getSupplierPortalToken(SUP_A_ID, makeReq('')),
    ).rejects.toBeInstanceOf(ApiDomainException);

    const initialStatus = await controller.getSupplierPortalToken(SUP_A_ID, makeReq());
    expect(initialStatus.data?.hasActiveToken).toBe(false);
    expect(initialStatus.data?.supplierName).toBe(
      'Công ty TNHH Dệt Lụa Tơ Tằm Bảo Lộc Atelier (Dệt Kim Coolmax & Pique)',
    );

    const issued = await controller.issueSupplierPortalToken(
      SUP_A_ID,
      { expiresInDays: 30 },
      makeReq(),
    );
    const rawToken = issued.data!.rawToken;
    expect(rawToken).toMatch(/^[a-f0-9]{64}$/);
    expect(issued.data!.tokenPrefix).toBe(rawToken.slice(0, 10));

    const storedRows = await db.query<{ token_hash: string; token_prefix: string }>(
      'SELECT token_hash, token_prefix FROM supplier_portal_tokens WHERE supplier_id = $1',
      [SUP_A_ID],
    );
    expect(storedRows.rows).toHaveLength(1);
    expect(storedRows.rows[0]!.token_hash).toBe(hashPortalTokenSha256(rawToken));
    expect(storedRows.rows[0]!.token_hash).not.toBe(rawToken);

    // Public portal view returns supplier summary + open RFQs, with ZERO bankAccountNo leak
    const portalView = await controller.getPublicSupplierPortal(rawToken, makeReq());
    expect(portalView.data!.supplier.code).toBe('SUP-A-SILK');
    expect('bankAccountNo' in portalView.data!.supplier).toBe(false);
    expect('bankAccountName' in portalView.data!.supplier).toBe(false);
    expect('taxId' in portalView.data!.supplier).toBe(false);
    expect(portalView.data!.openRfqs).toHaveLength(1);
    expect(portalView.data!.openRfqs[0]!.rfqNumber).toBe('RFQ-2026-SEED01');
    expect(portalView.data!.proposals).toHaveLength(0);

    // Issuing a second token automatically revokes the first
    const reissued = await controller.issueSupplierPortalToken(SUP_A_ID, {}, makeReq());
    await expect(
      controller.getPublicSupplierPortal(rawToken, makeReq()),
    ).rejects.toBeInstanceOf(ApiDomainException);

    const secondView = await controller.getPublicSupplierPortal(
      reissued.data!.rawToken,
      makeReq(),
    );
    expect(secondView.data!.supplier.id).toBe(SUP_A_ID);

    // Revoke & hardDelete
    await controller.revokeSupplierPortalToken(SUP_A_ID, undefined, makeReq());
    await expect(
      controller.getPublicSupplierPortal(reissued.data!.rawToken, makeReq()),
    ).rejects.toBeInstanceOf(ApiDomainException);

    const hardDel = await controller.revokeSupplierPortalToken(SUP_A_ID, 'true', makeReq());
    expect(hardDel.data!.hardDeleted).toBe(true);
    expect(hardDel.data!.affectedCount).toBe(2);
  });

  it('handles single & CSV batch proposals, isolates suppliers, atomically approves into stock_levels + supplier_sku_catalog + supplier_price_tiers, and supports 0-stock upsertSupplierCatalogItem', async () => {
    const { db, controller, sourcing } = await createHarness();

    const tokenA = (
      await controller.issueSupplierPortalToken(SUP_A_ID, {}, makeReq())
    ).data!.rawToken;
    const tokenB = (
      await controller.issueSupplierPortalToken(SUP_B_ID, {}, makeReq())
    ).data!.rawToken;

    // Supplier A submits a single sample with 3 MOQ price tiers
    const singleCreated = await controller.submitPublicPortalProposals(
      tokenA,
      {
        productName: 'Áo Polo Dệt Kim Coolmax Pique Kháng Khuẩn',
        categorySlug: 'ao-polo',
        fabricComposition: '65% Cotton Compact · 30% Coolmax · 5% Spandex 230gsm',
        supplierSkuCode: 'BL-POLO-CM230',
        proposedUnitCostVnd: 135_000,
        moq: 15,
        readyStockQty: 120,
        leadTimeDays: 5,
        colors: [
          { name: 'Đen Tuyền', hex: '#111111' },
          { name: 'Xanh Navy', hex: '#1E293B' },
        ],
        sizes: ['M', 'L', 'XL'],
        priceTiers: [
          { minQty: 15, maxQty: 29, unitCostVnd: 135_000 },
          { minQty: 30, maxQty: 99, unitCostVnd: 125_000 },
          { minQty: 100, maxQty: null, unitCostVnd: 115_000 },
        ],
        primaryImageUrl: '/storage/atelier-public/samples/polo-coolmax.webp',
        supplierNote: 'Sẵn vải mộc tại xưởng Bảo Lộc',
      },
      makeReq(),
    );
    expect(singleCreated.data!.createdCount).toBe(1);
    const proposalA = singleCreated.data!.items[0]!;
    expect(proposalA.proposalCode).toMatch(/^SPP-\d{8}-[0-9A-F]{4}$/);
    expect(proposalA.priceTiers).toHaveLength(3);

    // Supplier B submits a CSV batch of 2 items and cannot see Supplier A's proposal
    const batchCreated = await controller.submitPublicPortalProposals(
      tokenB,
      {
        items: [
          {
            productName: 'Quần Tây Nam Sidetab Dáng Regular',
            categorySlug: 'quan-tay',
            proposedUnitCostVnd: 185_000,
            moq: 20,
            readyStockQty: 40,
            leadTimeDays: 7,
            colors: [{ name: 'Xám Đậm' }],
            sizes: ['29', '30', '31', '32'],
          },
          {
            productName: 'Quần Jeans Nam Raw Denim 13oz',
            categorySlug: 'quan-jeans',
            proposedUnitCostVnd: 210_000,
            moq: 30,
            readyStockQty: 0,
            leadTimeDays: 10,
            colors: [{ name: 'Xanh Chàm' }],
            sizes: ['30', '31', '32'],
          },
        ],
      },
      makeReq(),
    );
    expect(batchCreated.data!.createdCount).toBe(2);

    const viewB = await controller.getPublicSupplierPortal(tokenB, makeReq());
    expect(viewB.data!.proposals).toHaveLength(2);
    expect(viewB.data!.proposals.every((p) => p.supplierId === SUP_B_ID)).toBe(true);

    // Admin inbox sees all 3 pending proposals
    const inbox = await controller.listProposals(undefined, undefined, makeReq());
    expect(inbox.data!.pendingCount).toBe(3);
    expect(inbox.data!.totalCount).toBe(3);

    // Approve Supplier A's proposal atomically into 2 newly created DRAFT catalog SKUs
    const approvedProductId = '74444444-4444-4444-8444-444444444401';
    const draftSkuM = '75555555-5555-4555-8555-555555555501';
    const draftSkuL = '75555555-5555-4555-8555-555555555502';

    const approved = await controller.approveProposal(
      proposalA.id,
      {
        approvedProductId,
        reviewNote: 'Đã duyệt mẫu Polo Coolmax đưa vào danh mục đặt nhập',
        skus: [
          { skuId: draftSkuM, skuCode: 'AT-POLOCM-C1-M' },
          { skuId: draftSkuL, skuCode: 'AT-POLOCM-C1-L' },
        ],
      },
      makeReq(),
    );
    expect(approved.data!.status).toBe('APPROVED');
    expect(approved.data!.approvedProductId).toBe(approvedProductId);
    expect(approved.data!.reviewedBy).toBe('buyer@tryvibe.vn');

    // Verify 0-qty stock_levels seeded across BOTH active warehouses (2 SKUs * 2 WH = 4 rows)
    const stockRes = await db.query<{ sku_id: string; product_id: string; available_qty: number }>(
      'SELECT sku_id, product_id, available_qty FROM stock_levels WHERE product_id = $1',
      [approvedProductId],
    );
    expect(stockRes.rows).toHaveLength(4);
    expect(stockRes.rows.every((r) => Number(r.available_qty) === 0)).toBe(true);

    // Verify supplier_sku_catalog + 3 MOQ price tiers attached to SUP-A-SILK
    const supACatalog = await sourcing.listSupplierCatalog(SUP_A_ID);
    expect(supACatalog).toHaveLength(2);
    expect(supACatalog[0]!.productId).toBe(approvedProductId);
    expect(supACatalog[0]!.moq).toBe(15);
    expect(supACatalog[0]!.baseUnitCostVnd).toBe(135_000);
    expect(supACatalog[0]!.priceTiers).toHaveLength(3);

    const tierQuote40 = await sourcing.lookupSupplierTieredUnitCost(SUP_A_ID, draftSkuM, 40);
    expect(tierQuote40.unitCostVnd).toBe(125_000);
    expect(tierQuote40.source).toBe('PRICE_TIER');

    // Verify enhanced upsertSupplierCatalogItem also auto-seeds 0-stock DRAFT SKUs without throwing 404
    const manualDraftProd = '76666666-6666-4666-8666-666666666601';
    const manualDraftSku = '77777777-7777-4777-8777-777777777701';
    const manualUpsert = await sourcing.upsertSupplierCatalogItem(SUP_A_ID, {
      skuId: manualDraftSku,
      skuCode: 'AT-DRAFT-MANUAL-XL',
      productId: manualDraftProd,
      moq: 12,
      baseUnitCostVnd: 160_000,
    });
    expect(manualUpsert.productId).toBe(manualDraftProd);
    expect(manualUpsert.skuCode).toBe('AT-DRAFT-MANUAL-XL');

    // Reject & delete Supplier B's proposals cleanly
    const propB1 = batchCreated.data!.items[0]!;
    const propB2 = batchCreated.data!.items[1]!;
    const rejected = await controller.rejectProposal(
      propB1.id,
      { reviewNote: 'Form quần đã đủ nhà cung cấp mùa này' },
      makeReq(),
    );
    expect(rejected.data!.status).toBe('REJECTED');

    const deleted = await controller.deleteProposal(propB2.id, makeReq());
    expect(deleted.data).toEqual({ deleted: true, id: propB2.id });

    // R2-L04b: rejects unsafe javascript: / metadata primaryImageUrl schemes on supplier portal
    await expect(
      controller.submitPublicPortalProposals(
        tokenA,
        {
          productName: 'Áo Test XSS Scheme',
          categorySlug: 'ao-polo',
          proposedUnitCostVnd: 120_000,
          colors: [{ name: 'Đen' }],
          sizes: ['M'],
          primaryImageUrl: 'javascript:alert(1)',
        },
        makeReq(),
      ),
    ).rejects.toMatchObject({ status: 400 });
  });
});
