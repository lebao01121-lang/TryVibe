import { createHash } from 'node:crypto';
import {
  InventoryLedgerReason,
  SizeCode,
  SupplierStatus,
  WarehouseType,
  type WarehouseType as WarehouseTypeValue,
} from '@atelier/contracts';
import type { AtelierDbClient } from '@atelier/db-client';

export const SUPPLIER_A_ID = '11111111-1111-4111-8111-111111111101';
export const SUPPLIER_B_ID = '22222222-2222-4222-8222-222222222202';
export const SUPPLIER_C_ID = '33333333-3333-4333-8333-333333333303';
export const PARTNER_CONTACT_EMAIL = 'lebao2004.1@gmail.com';

export interface SupplierSeedSpec {
  id: string;
  code: string;
  name: string;
  supplierTaxType: 'VAT_ENTERPRISE' | 'HOUSEHOLD_WORKSHOP';
  legalName: string;
  taxCode: string;
  zaloPhone: string;
  contactName: string;
  contactEmail: string;
  contactPhone: string;
  address: string;
  bankBin: string;
  bankName: string;
  bankBranch: string;
  bankAccountNo: string;
  bankAccountHolder: string;
  contractNo: string;
  contractValidFrom: string;
  contractValidUntil: string;
  paymentTermCode: string;
  paymentTermsDays: number;
  leadTimeDays: number;
  defectRatePct: number;
  otifTargetPct: number;
  slaTier: 'A' | 'B' | 'C' | 'D';
}

export const SUPPLIERS_SEED: readonly SupplierSeedSpec[] = [
  {
    id: SUPPLIER_A_ID,
    code: 'SUP-A-SILK',
    name: 'Atelier Silk Partner A (Lụa Bảo Lộc)',
    supplierTaxType: 'VAT_ENTERPRISE',
    legalName: 'Công ty TNHH Dệt Lụa Tơ Tằm Bảo Lộc Atelier',
    taxCode: '5801428910',
    zaloPhone: '0901112233',
    contactName: 'Nguyễn Minh Quân',
    contactEmail: PARTNER_CONTACT_EMAIL,
    contactPhone: '0901112233',
    address: '88 Trần Phú, TP. Bảo Lộc, Tỉnh Lâm Đồng',
    bankBin: '970436',
    bankName: 'Vietcombank',
    bankBranch: 'Chi nhánh Lâm Đồng',
    bankAccountNo: '0561000889911',
    bankAccountHolder: 'CONG TY TNHH DET LUA TO TAM BAO LOC ATELIER',
    contractNo: 'HD-B2B-2026-SILK-01',
    contractValidFrom: '2026-01-01',
    contractValidUntil: '2027-12-31',
    paymentTermCode: '30_70',
    paymentTermsDays: 30,
    leadTimeDays: 5,
    defectRatePct: 1.2,
    otifTargetPct: 96.0,
    slaTier: 'A',
  },
  {
    id: SUPPLIER_B_ID,
    code: 'SUP-B-LINEN',
    name: 'Xưởng May Gia Công Maison Linen (Hộ KD)',
    supplierTaxType: 'HOUSEHOLD_WORKSHOP',
    legalName: 'Hộ Kinh Doanh Xưởng May Gia Công Maison Linen',
    taxCode: '0109283746',
    zaloPhone: '0903334455',
    contactName: 'Trần Thị Thu Lan',
    contactEmail: PARTNER_CONTACT_EMAIL,
    contactPhone: '0903334455',
    address: 'KCN Quang Minh, Huyện Mê Linh, TP. Hà Nội',
    bankBin: '970407',
    bankName: 'Techcombank',
    bankBranch: 'Chi nhánh Hoàn Kiếm',
    bankAccountNo: '19036888990022',
    bankAccountHolder: 'TRAN THI THU LAN',
    contractNo: 'HD-B2B-2026-LINEN-02',
    contractValidFrom: '2026-01-01',
    contractValidUntil: '2027-12-31',
    paymentTermCode: 'COD_B2B',
    paymentTermsDays: 7,
    leadTimeDays: 7,
    defectRatePct: 2.1,
    otifTargetPct: 94.0,
    slaTier: 'B',
  },
  {
    id: SUPPLIER_C_ID,
    code: 'SUP-C-ATELIER',
    name: 'Atelier Couture Partner C (Tweed & Dệt Kim)',
    supplierTaxType: 'VAT_ENTERPRISE',
    legalName: 'Công ty TNHH Thời Trang Dệt Kim Couture Sài Gòn',
    taxCode: '0316549872',
    zaloPhone: '0907778899',
    contactName: 'Lê Hoàng Khánh',
    contactEmail: PARTNER_CONTACT_EMAIL,
    contactPhone: '0907778899',
    address: 'Lô C4 KCN Tân Bình, Quận Tân Phú, TP. Hồ Chí Minh',
    bankBin: '970416',
    bankName: 'ACB',
    bankBranch: 'Chi nhánh Sài Gòn',
    bankAccountNo: '228866990011',
    bankAccountHolder: 'CONG TY TNHH THOI TRANG DET KIM COUTURE SAI GON',
    contractNo: 'HD-B2B-2026-COUTURE-03',
    contractValidFrom: '2026-01-01',
    contractValidUntil: '2027-12-31',
    paymentTermCode: 'NET_15',
    paymentTermsDays: 15,
    leadTimeDays: 6,
    defectRatePct: 0.9,
    otifTargetPct: 97.0,
    slaTier: 'A',
  },
] as const;

/**
 * Matches the EXACT deterministic UUID formula from
 * `services/catalog-lookbook/src/seed/catalog-seed.ts` so all 100 SKU UUIDs
 * and 12 Product UUIDs align 1:1 across isolated databases.
 */
export function catalogDeterministicUuid(seedKey: string): string {
  const hex = createHash('sha256').update(`atelier-catalog-v3:${seedKey}`).digest('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `8${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-');
}

export function inventoryDeterministicUuid(seedKey: string): string {
  const hex = createHash('sha256').update(`atelier-inventory-v3:${seedKey}`).digest('hex');
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `4${hex.slice(13, 16)}`,
    `8${hex.slice(17, 20)}`,
    hex.slice(20, 32),
  ].join('-');
}

const SIZES_STANDARD: readonly SizeCode[] = [
  SizeCode.XS,
  SizeCode.S,
  SizeCode.M,
  SizeCode.L,
  SizeCode.XL,
];

interface CatalogSeedProductRef {
  slug: string;
  variantCount: number;
  seedCostVnd: number;
  supplierId: string;
}

const CATALOG_PRODUCTS_REF: readonly CatalogSeedProductRef[] = [
  { slug: 'ao-blazer-linen-dang-suong', variantCount: 2, seedCostVnd: 1_120_000, supplierId: SUPPLIER_B_ID },
  { slug: 'ao-so-mi-lua-to-tam-tam-xuan', variantCount: 2, seedCostVnd: 640_000, supplierId: SUPPLIER_A_ID },
  { slug: 'dam-du-tiec-lua-satin-co-do', variantCount: 2, seedCostVnd: 1_260_000, supplierId: SUPPLIER_A_ID },
  { slug: 'quan-tay-ong-suong-xep-ly-doi', variantCount: 2, seedCostVnd: 620_000, supplierId: SUPPLIER_B_ID },
  { slug: 'chan-vay-xep-ly-midi-cap-cao', variantCount: 2, seedCostVnd: 560_000, supplierId: SUPPLIER_B_ID },
  { slug: 'ao-khoac-trench-gabardine-co-dien', variantCount: 2, seedCostVnd: 1_650_000, supplierId: SUPPLIER_C_ID },
  { slug: 'ao-kieu-lua-organza-phoi-no', variantCount: 1, seedCostVnd: 740_000, supplierId: SUPPLIER_A_ID },
  { slug: 'dam-midi-co-vuong-chiet-eo', variantCount: 2, seedCostVnd: 980_000, supplierId: SUPPLIER_A_ID },
  { slug: 'ao-cardigan-len-merino-khuy-sung', variantCount: 1, seedCostVnd: 860_000, supplierId: SUPPLIER_C_ID },
  { slug: 'quan-culottes-linen-huu-co', variantCount: 1, seedCostVnd: 490_000, supplierId: SUPPLIER_B_ID },
  { slug: 'ao-khoac-tweed-det-thu-cong', variantCount: 2, seedCostVnd: 1_780_000, supplierId: SUPPLIER_C_ID },
  { slug: 'ao-polo-det-kim-bong-ai-cap', variantCount: 1, seedCostVnd: 460_000, supplierId: SUPPLIER_C_ID },
] as const;

export interface WarehouseSeedSpec {
  id: string;
  code: 'HN_ATELIER' | 'HCM_SHOWROOM' | 'CENTRAL_WH';
  name: string;
  type: WarehouseTypeValue;
  provinceCode: string;
  city: string;
  address: string;
  supports2hDelivery: boolean;
  priority: number;
}

export const WAREHOUSES_SEED: readonly WarehouseSeedSpec[] = [
  {
    id: inventoryDeterministicUuid('warehouse:HN_ATELIER'),
    code: 'HN_ATELIER',
    name: 'Atelier Flagship Hà Nội',
    type: WarehouseType.SHOWROOM,
    provinceCode: 'HN',
    city: 'Hà Nội',
    address: '28 Phố Tràng Tiền, Quận Hoàn Kiếm, Hà Nội',
    supports2hDelivery: true,
    priority: 1,
  },
  {
    id: inventoryDeterministicUuid('warehouse:HCM_SHOWROOM'),
    code: 'HCM_SHOWROOM',
    name: 'Showroom Thảo Điền TP.HCM',
    type: WarehouseType.SHOWROOM,
    provinceCode: 'HCM',
    city: 'TP. Hồ Chí Minh',
    address: '14 Xuân Thủy, Thảo Điền, TP. Thủ Đức, TP.HCM',
    supports2hDelivery: true,
    priority: 2,
  },
  {
    id: inventoryDeterministicUuid('warehouse:CENTRAL_WH'),
    code: 'CENTRAL_WH',
    name: 'Kho Trung Tâm Miền Bắc',
    type: WarehouseType.CENTRAL,
    provinceCode: 'HN',
    city: 'Hà Nội',
    address: 'Khu Công Nghiệp Long Biên, Quận Long Biên, Hà Nội',
    supports2hDelivery: false,
    priority: 3,
  },
] as const;

export interface SeedSkuSpec {
  skuId: string;
  productId: string;
  skuCode: string;
  slug: string;
  variantIndex: number;
  sizeCode: SizeCode;
  hnQty: number;
  hcmQty: number;
  centralQty: number;
  safetyThreshold: number;
  seedCostVnd: number;
  supplierId: string;
}

const LOW_STOCK_KEYS = new Set<string>([
  'ao-blazer-linen-dang-suong:0:XL',
  'dam-du-tiec-lua-satin-co-do:0:XS',
]);

/**
 * Phase 5 flagship Size M SKUs seeded at available_qty = 2, safety_threshold = 10
 * so MCP Copilot demand-signal restock PO workflows trigger deterministically.
 */
const FLAGSHIP_LOW_STOCK_M_KEYS = new Set<string>([
  'ao-polo-det-kim-bong-ai-cap:0:M', // AT-AOPODE-C1-M
  'ao-blazer-linen-dang-suong:0:M', // AT-AOBLLI-C1-M
]);

const OUT_OF_STOCK_KEYS = new Set<string>(['ao-polo-det-kim-bong-ai-cap:0:XL']);

export function buildSeedSkuSpecs(): SeedSkuSpec[] {
  const specs: SeedSkuSpec[] = [];
  let seq = 0;

  for (const prod of CATALOG_PRODUCTS_REF) {
    const productId = catalogDeterministicUuid(`product:${prod.slug}`);
    const slugCode = prod.slug
      .split('-')
      .slice(0, 3)
      .map((seg) => seg.slice(0, 2).toUpperCase())
      .join('');

    for (let vIdx = 0; vIdx < prod.variantCount; vIdx += 1) {
      for (const sizeCode of SIZES_STANDARD) {
        const skuId = catalogDeterministicUuid(`sku:${prod.slug}:${vIdx}:${sizeCode}`);
        const skuCode = `AT-${slugCode}-C${vIdx + 1}-${sizeCode}`;
        const key = `${prod.slug}:${vIdx}:${sizeCode}`;

        let hnQty: number;
        let hcmQty: number;
        let centralQty: number;
        let safetyThreshold = 3;

        if (OUT_OF_STOCK_KEYS.has(key)) {
          hnQty = 0;
          hcmQty = 0;
          centralQty = 0;
        } else if (FLAGSHIP_LOW_STOCK_M_KEYS.has(key)) {
          hnQty = 2;
          hcmQty = 0;
          centralQty = 0;
          safetyThreshold = 10;
        } else if (LOW_STOCK_KEYS.has(key)) {
          hnQty = 2;
          hcmQty = 0;
          centralQty = 0;
        } else {
          // Deterministic healthy stock total in [15..25] distributed across HN_ATELIER, CENTRAL_WH, HCM_SHOWROOM
          const totalHealthy = 15 + (seq % 11); // 15..25
          hnQty = Math.min(10, Math.max(6, Math.floor(totalHealthy * 0.45)));
          hcmQty = seq % 3 === 0 ? 3 : 2;
          centralQty = Math.max(0, totalHealthy - hnQty - hcmQty);
        }

        specs.push({
          skuId,
          productId,
          skuCode,
          slug: prod.slug,
          variantIndex: vIdx,
          sizeCode,
          hnQty,
          hcmQty,
          centralQty,
          safetyThreshold,
          seedCostVnd: prod.seedCostVnd,
          supplierId: prod.supplierId,
        });
        seq += 1;
      }
    }
  }

  return specs;
}

export interface InventorySeedSummary {
  skipped: boolean;
  warehousesCount: number;
  suppliersCount: number;
  skusCount: number;
  stockLevelRows: number;
  lowStockSkus: number;
  outOfStockSkus: number;
}

async function seedSuppliersIdempotent(db: AtelierDbClient): Promise<number> {
  let created = 0;
  for (const sup of SUPPLIERS_SEED) {
    const kycDocs = JSON.stringify([
      {
        docType: 'BUSINESS_LICENSE',
        fileName: `${sup.code.toLowerCase()}-license.pdf`,
        docNo: `GPKD-${sup.taxCode}`,
        verified: true,
        url: `https://atelier.local/kyc/${sup.code.toLowerCase()}-license.pdf`,
      },
      {
        docType: 'TAX_CERTIFICATE',
        fileName: `${sup.code.toLowerCase()}-tax.pdf`,
        docNo: sup.taxCode,
        verified: true,
        url: `https://atelier.local/kyc/${sup.code.toLowerCase()}-tax.pdf`,
      },
    ]);

    const res = await db.query<{ id: string }>(
      `INSERT INTO suppliers (
        id, code, name, contact_name, contact_email, contact_phone, address,
        lead_time_days, payment_terms_days, defect_rate_pct, status, is_active,
        supplier_tax_type, legal_name, tax_code, zalo_phone, kyc_status, kyc_docs_jsonb,
        bank_bin, bank_name, bank_branch, bank_account_no, bank_account_holder,
        contract_no, contract_valid_from, contract_valid_until,
        payment_term_code, otif_target_pct, sla_tier,
        created_at, updated_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6, $7,
        $8::int, $9::int, $10::numeric, $11, TRUE,
        $12, $13, $14, $15, 'VERIFIED', $16::jsonb,
        $17, $18, $19, $20, $21,
        $22, $23, $24,
        $25, $26::numeric, $27,
        NOW(), NOW()
      )
      ON CONFLICT (id) DO UPDATE SET
        name = EXCLUDED.name,
        contact_name = COALESCE(suppliers.contact_name, EXCLUDED.contact_name),
        contact_email = CASE
          WHEN suppliers.contact_email IS NULL
            OR TRIM(suppliers.contact_email) = ''
            OR LOWER(suppliers.contact_email) LIKE '%@atelier.local'
          THEN EXCLUDED.contact_email
          ELSE suppliers.contact_email
        END,
        contact_phone = COALESCE(suppliers.contact_phone, EXCLUDED.contact_phone),
        address = COALESCE(suppliers.address, EXCLUDED.address),
        lead_time_days = EXCLUDED.lead_time_days,
        payment_terms_days = COALESCE(suppliers.payment_terms_days, EXCLUDED.payment_terms_days),
        supplier_tax_type = COALESCE(NULLIF(suppliers.supplier_tax_type, ''), EXCLUDED.supplier_tax_type),
        legal_name = COALESCE(suppliers.legal_name, EXCLUDED.legal_name),
        tax_code = COALESCE(suppliers.tax_code, EXCLUDED.tax_code),
        zalo_phone = COALESCE(suppliers.zalo_phone, EXCLUDED.zalo_phone),
        kyc_status = CASE WHEN suppliers.kyc_status = 'PENDING' THEN EXCLUDED.kyc_status ELSE suppliers.kyc_status END,
        kyc_docs_jsonb = CASE WHEN suppliers.kyc_docs_jsonb = '[]'::jsonb THEN EXCLUDED.kyc_docs_jsonb ELSE suppliers.kyc_docs_jsonb END,
        bank_bin = COALESCE(suppliers.bank_bin, EXCLUDED.bank_bin),
        bank_name = COALESCE(suppliers.bank_name, EXCLUDED.bank_name),
        bank_branch = COALESCE(suppliers.bank_branch, EXCLUDED.bank_branch),
        bank_account_no = COALESCE(suppliers.bank_account_no, EXCLUDED.bank_account_no),
        bank_account_holder = COALESCE(suppliers.bank_account_holder, EXCLUDED.bank_account_holder),
        contract_no = COALESCE(suppliers.contract_no, EXCLUDED.contract_no),
        contract_valid_from = COALESCE(suppliers.contract_valid_from, EXCLUDED.contract_valid_from),
        contract_valid_until = COALESCE(suppliers.contract_valid_until, EXCLUDED.contract_valid_until),
        payment_term_code = COALESCE(NULLIF(suppliers.payment_term_code, ''), EXCLUDED.payment_term_code),
        otif_target_pct = COALESCE(suppliers.otif_target_pct, EXCLUDED.otif_target_pct),
        sla_tier = COALESCE(NULLIF(suppliers.sla_tier, ''), EXCLUDED.sla_tier),
        updated_at = NOW()
      RETURNING id`,
      [
        sup.id,
        sup.code,
        sup.name,
        sup.contactName,
        sup.contactEmail,
        sup.contactPhone,
        sup.address,
        sup.leadTimeDays,
        sup.paymentTermsDays,
        sup.defectRatePct,
        SupplierStatus.ACTIVE,
        sup.supplierTaxType,
        sup.legalName,
        sup.taxCode,
        sup.zaloPhone,
        kycDocs,
        sup.bankBin,
        sup.bankName,
        sup.bankBranch,
        sup.bankAccountNo,
        sup.bankAccountHolder,
        sup.contractNo,
        sup.contractValidFrom,
        sup.contractValidUntil,
        sup.paymentTermCode,
        sup.otifTargetPct,
        sup.slaTier,
      ],
    );
    if (res.rows.length > 0) {
      created += 1;
    }
  }
  return created;
}

async function seedB2bCatalogRfqSlaIdempotent(
  db: AtelierDbClient,
  allSkus: readonly SeedSkuSpec[],
): Promise<void> {
  const leadTimeBySupplier = new Map<string, number>();
  for (const sup of SUPPLIERS_SEED) {
    leadTimeBySupplier.set(sup.id, sup.leadTimeDays);
  }

  // 1. Seed supplier_sku_catalog & MOQ supplier_price_tiers for seeded SKUs (idempotent)
  for (const sku of allSkus) {
    const catalogId = inventoryDeterministicUuid(`b2b:catalog:${sku.supplierId}:${sku.skuId}`);
    const leadTimeDays = leadTimeBySupplier.get(sku.supplierId) ?? 7;
    const baseCost = Math.max(0, Math.round(sku.seedCostVnd));

    const catRes = await db.query<{ id: string }>(
      `INSERT INTO supplier_sku_catalog (
        id, supplier_id, sku_id, sku_code, product_id, supplier_sku_code,
        moq, base_unit_cost_vnd, lead_time_days, is_preferred, is_active, notes,
        created_at, updated_at
      ) VALUES (
        $1, $2, $3, $4, $5, $6,
        10, $7::bigint, $8::int, TRUE, TRUE, 'Bảng giá hợp đồng khung B2B 2026',
        NOW(), NOW()
      )
      ON CONFLICT (supplier_id, sku_id) DO NOTHING
      RETURNING id`,
      [
        catalogId,
        sku.supplierId,
        sku.skuId,
        sku.skuCode,
        sku.productId,
        `VN-${sku.skuCode}`,
        baseCost,
        leadTimeDays,
      ],
    );

    const effectiveCatalogId = catRes.rows[0]?.id ?? catalogId;
    const tier1Cost = baseCost;
    const tier2Cost = Math.round(baseCost * 0.95);
    const tier3Cost = Math.round(baseCost * 0.9);
    const tiers: Array<{ minQty: number; maxQty: number | null; unitCostVnd: number }> = [
      { minQty: 10, maxQty: 29, unitCostVnd: tier1Cost },
      { minQty: 30, maxQty: 99, unitCostVnd: tier2Cost },
      { minQty: 100, maxQty: null, unitCostVnd: tier3Cost },
    ];

    for (const tier of tiers) {
      const tierId = inventoryDeterministicUuid(
        `b2b:tier:${effectiveCatalogId}:${tier.minQty}`,
      );
      await db.query(
        `INSERT INTO supplier_price_tiers (
          id, catalog_item_id, min_qty, max_qty, unit_cost_vnd, valid_from, valid_until, created_at
        ) VALUES ($1, $2, $3::int, $4::int, $5::bigint, '2026-01-01', '2027-12-31', NOW())
        ON CONFLICT (catalog_item_id, min_qty) DO NOTHING`,
        [tierId, effectiveCatalogId, tier.minQty, tier.maxQty, tier.unitCostVnd],
      );
    }

    // Dual-source flagship low-stock Size M SKUs (AT-AOBLLI-C1-M & AT-AOPODE-C1-M)
    // to SUPPLIER_A_ID (Tier A, OTIF 97.5%, 5-day lead time) so NHAP_AI v2's genuine
    // SLA+OTIF+lead-time ranking deterministically picks SUPPLIER_A_ID with MOQ tier pricing.
    const skuKey = `${sku.slug}:${sku.variantIndex}:${sku.sizeCode}`;
    if (FLAGSHIP_LOW_STOCK_M_KEYS.has(skuKey) && sku.supplierId !== SUPPLIER_A_ID) {
      const dualCatalogId = inventoryDeterministicUuid(
        `b2b:catalog:${SUPPLIER_A_ID}:${sku.skuId}`,
      );
      const supALeadTimeDays = leadTimeBySupplier.get(SUPPLIER_A_ID) ?? 5;
      const dualCatRes = await db.query<{ id: string }>(
        `INSERT INTO supplier_sku_catalog (
          id, supplier_id, sku_id, sku_code, product_id, supplier_sku_code,
          moq, base_unit_cost_vnd, lead_time_days, is_preferred, is_active, notes,
          created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6,
          10, $7::bigint, $8::int, TRUE, TRUE, 'Bảng giá ưu tiên Flagship B2B 2026 (Dual-Source Tier A)',
          NOW(), NOW()
        )
        ON CONFLICT (supplier_id, sku_id) DO UPDATE SET
          is_preferred = TRUE,
          is_active = TRUE,
          lead_time_days = EXCLUDED.lead_time_days,
          updated_at = NOW()
        RETURNING id`,
        [
          dualCatalogId,
          SUPPLIER_A_ID,
          sku.skuId,
          sku.skuCode,
          sku.productId,
          `VN-A-${sku.skuCode}`,
          baseCost,
          supALeadTimeDays,
        ],
      );

      const effectiveDualCatalogId = dualCatRes.rows[0]?.id ?? dualCatalogId;
      for (const tier of tiers) {
        const dualTierId = inventoryDeterministicUuid(
          `b2b:tier:${effectiveDualCatalogId}:${tier.minQty}`,
        );
        await db.query(
          `INSERT INTO supplier_price_tiers (
            id, catalog_item_id, min_qty, max_qty, unit_cost_vnd, valid_from, valid_until, created_at
          ) VALUES ($1, $2, $3::int, $4::int, $5::bigint, '2026-01-01', '2027-12-31', NOW())
          ON CONFLICT (catalog_item_id, min_qty) DO NOTHING`,
          [dualTierId, effectiveDualCatalogId, tier.minQty, tier.maxQty, tier.unitCostVnd],
        );
      }
    }
  }

  // 2. Seed 1 sample open RFQ (RFQ-2026-SEED01) targeting SUPPLIER_A & SUPPLIER_B
  const centralWhRes = await db.query<{ id: string }>(
    `SELECT id FROM warehouses WHERE code = 'CENTRAL_WH' LIMIT 1`,
  );
  const centralWhId = centralWhRes.rows[0]?.id;
  if (centralWhId && allSkus.length >= 2) {
    const sampleRfqId = inventoryDeterministicUuid('b2b:rfq:RFQ-2026-SEED01');
    const silkSku =
      allSkus.find((s) => s.slug === 'ao-so-mi-lua-to-tam-tam-xuan' && s.sizeCode === SizeCode.M) ??
      allSkus[0];
    const blazerSku =
      allSkus.find((s) => s.slug === 'ao-blazer-linen-dang-suong' && s.sizeCode === SizeCode.M) ??
      allSkus[1];

    const targetSuppliersJson = JSON.stringify([SUPPLIER_A_ID, SUPPLIER_B_ID]);
    const rfqInserted = await db.query<{ id: string }>(
      `INSERT INTO rfq_requests (
        id, rfq_number, title, warehouse_id, status, target_supplier_ids_jsonb,
        response_deadline, expected_delivery_date, payment_term_code, notes,
        created_by, published_at, created_at, updated_at
      ) VALUES (
        $1, 'RFQ-2026-SEED01', 'Báo giá tái nhập BST Thu-Đông Flagship (Lụa & Linen)',
        $2, 'RFQ_OPEN', $3::jsonb,
        NOW() + INTERVAL '14 days', '2026-12-20', 'NET_30',
        'Yêu cầu báo giá theo bậc số lượng MOQ và cam kết tiến độ giao Kho Trung Tâm.',
        'system-seed', NOW(), NOW(), NOW()
      )
      ON CONFLICT (rfq_number) DO NOTHING
      RETURNING id`,
      [sampleRfqId, centralWhId, targetSuppliersJson],
    );

    if (rfqInserted.rows.length > 0) {
      const rfqSeedItems = [
        { sku: silkSku, qty: 40, specs: 'Lụa tơ tằm Bảo Lộc 100%, đóng gói túi chống ẩm từng chiếc' },
        { sku: blazerSku, qty: 30, specs: 'Linen hữu cơ định lượng 240gsm, chuẩn đường may Atelier' },
      ];
      for (const item of rfqSeedItems) {
        const rfqItemId = inventoryDeterministicUuid(
          `b2b:rfq-item:RFQ-2026-SEED01:${item.sku.skuId}`,
        );
        await db.query(
          `INSERT INTO rfq_items (
            id, rfq_id, sku_id, sku_code, product_id, product_name,
            requested_qty, target_unit_cost_vnd, specs_note
          ) VALUES ($1, $2, $3, $4, $5, $6, $7::int, $8::bigint, $9)
          ON CONFLICT (id) DO NOTHING`,
          [
            rfqItemId,
            sampleRfqId,
            item.sku.skuId,
            item.sku.skuCode,
            item.sku.productId,
            item.sku.slug,
            item.qty,
            item.sku.seedCostVnd,
            item.specs,
          ],
        );
      }
    }
  }

  // 3. Seed SLA baseline snapshot for each supplier for the current period_ym (idempotent)
  const periodYm = new Date().toISOString().slice(0, 7);
  for (const sup of SUPPLIERS_SEED) {
    const snapId = inventoryDeterministicUuid(`b2b:sla:${sup.id}:${periodYm}`);
    const baselineOtif = sup.slaTier === 'A' ? 97.5 : 94.0;
    const baselineFill = sup.slaTier === 'A' ? 98.5 : 95.5;
    await db.query(
      `INSERT INTO supplier_sla_snapshots (
        id, supplier_id, period_ym,
        total_pos_evaluated, on_time_pos, in_full_pos, otif_pos,
        on_time_in_full_pct, fill_rate_pct, defect_rate_pct, post_sale_rma_defect_pct,
        avg_lead_time_days, lead_time_variance_days, computed_tier, metrics_jsonb,
        computed_at, created_at
      ) VALUES (
        $1, $2, $3,
        0, 0, 0, 0,
        $4::numeric, $5::numeric, $6::numeric, 0,
        $7::numeric, 0, $8, $9::jsonb,
        NOW(), NOW()
      )
      ON CONFLICT (supplier_id, period_ym) DO NOTHING`,
      [
        snapId,
        sup.id,
        periodYm,
        baselineOtif,
        baselineFill,
        sup.defectRatePct,
        sup.leadTimeDays,
        sup.slaTier,
        JSON.stringify({ source: 'SEED_BASELINE', otifTargetPct: sup.otifTargetPct }),
      ],
    );
  }
}

async function backfillValuationsAndLotsIdempotent(
  db: AtelierDbClient,
  allSkus: readonly SeedSkuSpec[],
): Promise<void> {
  const costBySkuId = new Map<string, { seedCostVnd: number; supplierId: string; skuCode: string }>();
  for (const spec of allSkus) {
    costBySkuId.set(spec.skuId, {
      seedCostVnd: spec.seedCostVnd,
      supplierId: spec.supplierId,
      skuCode: spec.skuCode,
    });
  }

  const missingRows = await db.query<{
    sku_id: string;
    warehouse_id: string;
    sku_code: string | null;
    warehouse_code: string;
    on_hand_qty: number | string;
  }>(
    `SELECT sl.sku_id,
            sl.warehouse_id,
            sl.sku_code,
            w.code AS warehouse_code,
            (sl.available_qty + sl.reserved_qty + sl.committed_qty)::int AS on_hand_qty
     FROM stock_levels sl
     INNER JOIN warehouses w ON w.id = sl.warehouse_id
     LEFT JOIN sku_valuations sv
       ON sv.sku_id = sl.sku_id AND sv.warehouse_id = sl.warehouse_id
     WHERE sv.sku_id IS NULL`,
  );

  for (const row of missingRows.rows) {
    const meta = costBySkuId.get(row.sku_id);
    let unitCost = meta?.seedCostVnd;
    if (unitCost === undefined) {
      const catCostRes = await db.query<{ cost_vnd: string | number }>(
        `SELECT COALESCE(
           (SELECT base_unit_cost_vnd FROM supplier_sku_catalog WHERE sku_id = $1 AND is_active = TRUE ORDER BY is_preferred DESC, updated_at DESC LIMIT 1),
           (SELECT landed_unit_cost_vnd FROM goods_receipt_items WHERE sku_id = $1 AND landed_unit_cost_vnd > 0 ORDER BY created_at DESC LIMIT 1),
           (SELECT unit_cost_vnd FROM purchase_order_items WHERE sku_id = $1 AND unit_cost_vnd > 0 ORDER BY created_at DESC LIMIT 1),
           0
         )::bigint AS cost_vnd`,
        [row.sku_id],
      );
      unitCost = Math.max(0, Math.round(Number(catCostRes.rows[0]?.cost_vnd ?? 0)));
    }
    const supplierId = meta?.supplierId ?? SUPPLIER_A_ID;
    const skuCode = row.sku_code ?? meta?.skuCode ?? row.sku_id.slice(0, 12).toUpperCase();
    const onHand = Math.max(0, Number(row.on_hand_qty ?? 0));
    const totalVal = onHand * unitCost;
    const batchCode = `SEED-${skuCode.replace(/[^A-Z0-9-]/gi, '').slice(0, 24)}-${row.warehouse_code.slice(0, 6)}`.slice(0, 64);

    await db.query(
      `INSERT INTO sku_valuations (
        sku_id, warehouse_id, on_hand_qty, weighted_avg_cost_vnd,
        total_inventory_value_vnd, last_grn_unit_cost_vnd,
        first_inbound_at, last_inbound_at, updated_at
      ) VALUES ($1, $2, $3, $4, $5, $4, NOW(), NOW(), NOW())
      ON CONFLICT (sku_id, warehouse_id) DO NOTHING`,
      [row.sku_id, row.warehouse_id, onHand, unitCost, totalVal],
    );

    if (onHand > 0) {
      const lotId = inventoryDeterministicUuid(`lot:seed:${row.sku_id}:${row.warehouse_id}`);
      await db.query(
        `INSERT INTO inventory_cost_lots (
          lot_id, sku_id, warehouse_id, grn_item_id, supplier_id,
          batch_code, received_at, initial_qty, remaining_qty,
          landed_unit_cost_vnd, created_at
        ) VALUES ($1, $2, $3, NULL, $4, $5, NOW(), $6, $6, $7, NOW())
        ON CONFLICT (lot_id) DO NOTHING`,
        [lotId, row.sku_id, row.warehouse_id, supplierId, batchCode, onHand, unitCost],
      );
    }

    await db.query(
      `UPDATE inventory_ledger
       SET unit_cost_vnd = $3::bigint,
           total_value_vnd = delta_available::bigint * $3::bigint,
           wac_after_vnd = $3::bigint,
           batch_code = COALESCE(batch_code, $4),
           reference_type = COALESCE(reference_type, 'INITIAL_SEED')
       WHERE sku_id = $1
         AND warehouse_id = $2
         AND reason = 'INITIAL_SEED'
         AND unit_cost_vnd = 0
         AND total_value_vnd = 0`,
      [row.sku_id, row.warehouse_id, unitCost, batchCode],
    );
  }
}

export async function seedInventoryDatabase(db: AtelierDbClient): Promise<InventorySeedSummary> {
  if (process.env.NODE_ENV !== 'test' && !process.env.VITEST) {
    throw new Error(
      '[seedInventoryDatabase] Refusing to seed demo inventory fixtures outside test environments (NODE_ENV=test / VITEST).',
    );
  }

  const existingSuppliersCheck = await db.query<{ cnt: string | number }>(
    'SELECT COUNT(*)::int AS cnt FROM suppliers',
  );
  const hadSuppliersBefore = Number(existingSuppliersCheck.rows[0]?.cnt ?? 0);
  await seedSuppliersIdempotent(db);

  const whCheck = await db.query<{ cnt: string | number }>(
    'SELECT COUNT(*)::int AS cnt FROM warehouses',
  );
  const existingWh = Number(whCheck.rows[0]?.cnt ?? 0);

  const stockCheck = await db.query<{ cnt: string | number }>(
    'SELECT COUNT(DISTINCT sku_id)::int AS cnt FROM stock_levels',
  );
  const existingDistinctSkus = Number(stockCheck.rows[0]?.cnt ?? 0);

  const allSkus = buildSeedSkuSpecs();

  if (existingWh >= WAREHOUSES_SEED.length && existingDistinctSkus >= allSkus.length) {
    // One-time idempotent Phase 5 upgrade for pre-existing Phase 4 DBs:
    // ensure flagship Size M SKUs have safety_threshold = 10 & available_qty = 2.
    if (hadSuppliersBefore === 0) {
      const hnRes = await db.query<{ id: string }>(
        "SELECT id FROM warehouses WHERE code = 'HN_ATELIER' LIMIT 1",
      );
      const hnId = hnRes.rows[0]?.id;
      for (const spec of allSkus) {
        if (!FLAGSHIP_LOW_STOCK_M_KEYS.has(`${spec.slug}:${spec.variantIndex}:${spec.sizeCode}`)) {
          continue;
        }
        await db.query(
          `UPDATE stock_levels
           SET safety_threshold = 10,
               available_qty = CASE WHEN warehouse_id = $2 THEN 2 ELSE 0 END,
               updated_at = NOW()
           WHERE sku_id = $1`,
          [spec.skuId, hnId ?? ''],
        );
      }
    }

    await backfillValuationsAndLotsIdempotent(db, allSkus);
    await seedB2bCatalogRfqSlaIdempotent(db, allSkus);

    return {
      skipped: true,
      warehousesCount: existingWh,
      suppliersCount: SUPPLIERS_SEED.length,
      skusCount: existingDistinctSkus,
      stockLevelRows: existingDistinctSkus * 2,
      lowStockSkus: LOW_STOCK_KEYS.size + FLAGSHIP_LOW_STOCK_M_KEYS.size,
      outOfStockSkus: OUT_OF_STOCK_KEYS.size,
    };
  }

  for (const wh of WAREHOUSES_SEED) {
    await db.query(
      `INSERT INTO warehouses (
        id, code, name, type, province_code, city, address,
        supports_2h_delivery, priority, is_active, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, TRUE, NOW())
      ON CONFLICT (code) DO UPDATE SET
        name = EXCLUDED.name,
        city = EXCLUDED.city,
        address = EXCLUDED.address,
        supports_2h_delivery = EXCLUDED.supports_2h_delivery,
        priority = EXCLUDED.priority`,
      [
        wh.id,
        wh.code,
        wh.name,
        wh.type,
        wh.provinceCode,
        wh.city,
        wh.address,
        wh.supports2hDelivery,
        wh.priority,
      ],
    );
  }

  const whIdByCode = new Map<string, string>();
  const whRows = await db.query<{ id: string; code: string }>('SELECT id, code FROM warehouses');
  for (const row of whRows.rows) {
    whIdByCode.set(row.code, row.id);
  }

  const hnId = whIdByCode.get('HN_ATELIER')!;
  const hcmId = whIdByCode.get('HCM_SHOWROOM')!;
  const centralId = whIdByCode.get('CENTRAL_WH')!;

  let stockLevelRows = 0;

  for (const sku of allSkus) {
    const placements: Array<{ warehouseId: string; code: string; qty: number }> = [
      { warehouseId: hnId, code: 'HN_ATELIER', qty: sku.hnQty },
      { warehouseId: centralId, code: 'CENTRAL_WH', qty: sku.centralQty },
    ];
    if (sku.hcmQty > 0) {
      placements.push({ warehouseId: hcmId, code: 'HCM_SHOWROOM', qty: sku.hcmQty });
    }

    for (const placement of placements) {
      const inserted = await db.query<{ sku_id: string }>(
        `INSERT INTO stock_levels (
          sku_id, warehouse_id, product_id, sku_code,
          available_qty, reserved_qty, committed_qty, damaged_qty,
          safety_threshold, version, updated_at
        ) VALUES ($1, $2, $3, $4, $5, 0, 0, 0, $6, 1, NOW())
        ON CONFLICT (sku_id, warehouse_id) DO NOTHING
        RETURNING sku_id`,
        [
          sku.skuId,
          placement.warehouseId,
          sku.productId,
          sku.skuCode,
          placement.qty,
          sku.safetyThreshold,
        ],
      );

      if (inserted.rows.length > 0) {
        stockLevelRows += 1;
        const ledgerId = inventoryDeterministicUuid(
          `ledger:seed:${sku.skuId}:${placement.code}`,
        );
        const seedBatchCode = `SEED-${sku.skuCode.replace(/[^A-Z0-9-]/gi, '').slice(0, 24)}-${placement.code.slice(0, 6)}`.slice(0, 64);
        const seedLineValue = placement.qty * sku.seedCostVnd;
        await db.query(
          `INSERT INTO inventory_ledger (
            id, sku_id, warehouse_id, delta_available, delta_reserved, delta_committed,
            delta_damaged, delta_in_transit, balance_available_after, before_qty, after_qty,
            unit_cost_vnd, total_value_vnd, wac_after_vnd, batch_code,
            reason, reference_type, reference_id, note, created_at
          ) VALUES ($1, $2, $3, $4, 0, 0, 0, 0, $4, 0, $4, $5, $6, $5, $7, $8, 'INITIAL_SEED', $9, $10, NOW())
          ON CONFLICT (id) DO NOTHING`,
          [
            ledgerId,
            sku.skuId,
            placement.warehouseId,
            placement.qty,
            sku.seedCostVnd,
            seedLineValue,
            seedBatchCode,
            InventoryLedgerReason.INITIAL_SEED,
            'SEED_INITIAL_V3',
            `Khởi tạo tồn kho ${sku.skuCode} tại ${placement.code}`,
          ],
        );
      }
    }
  }

  await backfillValuationsAndLotsIdempotent(db, allSkus);
  await seedB2bCatalogRfqSlaIdempotent(db, allSkus);

  return {
    skipped: false,
    warehousesCount: WAREHOUSES_SEED.length,
    suppliersCount: SUPPLIERS_SEED.length,
    skusCount: allSkus.length,
    stockLevelRows,
    lowStockSkus: LOW_STOCK_KEYS.size + FLAGSHIP_LOW_STOCK_M_KEYS.size,
    outOfStockSkus: OUT_OF_STOCK_KEYS.size,
  };
}
