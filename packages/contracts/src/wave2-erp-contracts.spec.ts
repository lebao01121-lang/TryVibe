import { describe, expect, it } from 'vitest';
import {
  ACTIVE_LOGIN_ROLES,
  ACTIVE_PORTALS,
  ASSIGNABLE_ROLES,
  AUTH_PERMISSIONS_UPDATED_EVENT,
  AdminOrdersRmaKpiCountsDtoSchema,
  type AuthPermissionsUpdatedEventPayload,
  BiGmroiBand,
  MarkPayablePaidDtoSchema,
  PARTNER_PORTAL_ROLES,
  Portal,
  ROLE_DISPLAY_LABELS_VI,
  RecordPayableInstallmentSchema,
  RecordSupplierPaymentDtoSchema,
  Role,
  SupplierPaymentInstallmentDtoSchema,
  ZaloDocumentFormat,
  ZaloDocumentFormatQuerySchema,
  ZaloDocumentFormatSchema,
  canAccessPortal,
  canReadCostPrice,
  isLoginAllowedForRoles,
  redactRestrictedFields,
} from './index';

describe('@atelier/contracts — Wave 2 ERP, Zalo Dual-Format, VietQR Proof, Zero-Truncation KPI & RBAC/Layer-5 Contracts', () => {
  it('enforces 2 active portals (:3000 & :3001) and 5 active login roles while hard-blocking historical Role.SUPPLIER from login', () => {
    expect(ACTIVE_PORTALS).toEqual([Portal.STOREFRONT, Portal.ADMIN_PORTAL]);
    expect(PARTNER_PORTAL_ROLES).toEqual([]);

    expect(ACTIVE_LOGIN_ROLES).toHaveLength(5);
    expect(ACTIVE_LOGIN_ROLES).toEqual([
      Role.SUPER_ADMIN,
      Role.CATALOG_AI_OPERATOR,
      Role.WAREHOUSE_MANAGER,
      Role.ORDER_STAFF,
      Role.CUSTOMER,
    ]);

    for (const activeRole of ACTIVE_LOGIN_ROLES) {
      expect(isLoginAllowedForRoles(activeRole)).toBe(true);
      expect(isLoginAllowedForRoles([activeRole])).toBe(true);
    }

    // Historical Role.SUPPLIER stays in Role enum & Vietnamese display map for audit_logs:
    // accounts holding ONLY [Role.SUPPLIER] are blocked, while accounts also holding an active
    // login role remain unblocked, and ASSIGNABLE_ROLES excludes Role.SUPPLIER.
    expect(Role.SUPPLIER).toBe('SUPPLIER');
    expect(ROLE_DISPLAY_LABELS_VI[Role.SUPPLIER]).toBe('Đối tác Cung ứng');
    expect(ASSIGNABLE_ROLES).toEqual(ACTIVE_LOGIN_ROLES);
    expect(ASSIGNABLE_ROLES).not.toContain(Role.SUPPLIER);
    expect(isLoginAllowedForRoles(Role.SUPPLIER)).toBe(false);
    expect(isLoginAllowedForRoles([Role.SUPPLIER])).toBe(false);
    expect(isLoginAllowedForRoles([Role.CUSTOMER, Role.SUPPLIER])).toBe(true);
    expect(isLoginAllowedForRoles([Role.SUPER_ADMIN, Role.SUPPLIER])).toBe(true);
    expect(isLoginAllowedForRoles([])).toBe(false);

    expect(AUTH_PERMISSIONS_UPDATED_EVENT).toBe('auth:permissions_updated');
    const sampleEvent: AuthPermissionsUpdatedEventPayload = {
      userId: 'user-1',
      roles: [Role.ORDER_STAFF],
      permissionVersion: 2,
      reason: 'ROLES_UPDATED',
      updatedAt: '2026-12-29T00:00:00.000Z',
    };
    expect(sampleEvent.reason).toBe('ROLES_UPDATED');

    expect(canAccessPortal(Role.SUPPLIER, Portal.STOREFRONT)).toBe(false);
    expect(canAccessPortal(Role.SUPPLIER, Portal.ADMIN_PORTAL)).toBe(false);
    expect(canAccessPortal(Role.SUPPLIER, Portal.PARTNER_PORTAL)).toBe(false);
  });

  it('redactRestrictedFields() strips 100% of WAC, Landed Cost, COGS, seedingCogsVnd, appliedUnitCostVnd, supplier margins, and internal cost fields for non-cost roles', () => {
    const erpPayload = {
      skuCode: 'TV-SILK-BLAZER-M',
      availableQty: 48,
      retailPriceVnd: 1_890_000,
      gmroiBand: BiGmroiBand.EXCELLENT,
      weightedAvgCostVnd: 620_000,
      weighted_avg_cost_vnd: 620_000,
      movingWacVnd: 620_000,
      landedUnitCostVnd: 645_000,
      landedCostVnd: 12_900_000,
      freightCostVnd: 250_000,
      importDutyVnd: 150_000,
      packagingCostVnd: 80_000,
      otherLandedCostVnd: 20_000,
      cogsTotalVnd: 3_100_000,
      realizedCogsVnd: 2_480_000,
      seedingCogsVnd: 1_240_000,
      seeding_cogs_vnd: 1_240_000,
      totalSeedingCogsVnd: 2_480_000,
      appliedUnitCostVnd: 610_000,
      applied_unit_cost_vnd: 610_000,
      supplierGmroi: 3.4,
      supplierMarginPct: 41.5,
      supplier_margin_pct: 41.5,
      supplierGrossProfitVnd: 18_500_000,
      internalCostVnd: 605_000,
      internal_unit_cost_vnd: 605_000,
      nested: {
        lots: [
          {
            batchCode: 'LOT-202612-A',
            remainingQty: 20,
            landedUnitCostVnd: 645_000,
            wacAfterVnd: 620_000,
            unitCostSnapshotVnd: 620_000,
          },
        ],
      },
    };

    const restrictedKeys = [
      'weightedAvgCostVnd',
      'weighted_avg_cost_vnd',
      'movingWacVnd',
      'landedUnitCostVnd',
      'landedCostVnd',
      'freightCostVnd',
      'importDutyVnd',
      'packagingCostVnd',
      'otherLandedCostVnd',
      'cogsTotalVnd',
      'realizedCogsVnd',
      'seedingCogsVnd',
      'seeding_cogs_vnd',
      'totalSeedingCogsVnd',
      'appliedUnitCostVnd',
      'applied_unit_cost_vnd',
      'supplierGmroi',
      'supplierMarginPct',
      'supplier_margin_pct',
      'supplierGrossProfitVnd',
      'internalCostVnd',
      'internal_unit_cost_vnd',
      'wacAfterVnd',
      'unitCostSnapshotVnd',
    ];

    for (const nonCostRole of [
      Role.ORDER_STAFF,
      Role.CATALOG_AI_OPERATOR,
      Role.CUSTOMER,
      Role.SUPPLIER,
    ]) {
      expect(canReadCostPrice(nonCostRole)).toBe(false);
      const redacted = redactRestrictedFields(erpPayload, [nonCostRole]);
      const serialized = JSON.stringify(redacted);

      for (const forbidden of restrictedKeys) {
        expect(serialized, `Key "${forbidden}" leaked to ${nonCostRole}`).not.toContain(
          `"${forbidden}"`,
        );
      }

      // Safe operational & qualitative fields remain intact
      expect(redacted.skuCode).toBe('TV-SILK-BLAZER-M');
      expect(redacted.availableQty).toBe(48);
      expect(redacted.retailPriceVnd).toBe(1_890_000);
      expect(redacted.gmroiBand).toBe(BiGmroiBand.EXCELLENT);
      expect(redacted.nested.lots[0]?.batchCode).toBe('LOT-202612-A');
      expect(redacted.nested.lots[0]?.remainingQty).toBe(20);
    }

    // Cost-authorized roles (SUPER_ADMIN, WAREHOUSE_MANAGER) retain full cost visibility
    for (const costRole of [Role.SUPER_ADMIN, Role.WAREHOUSE_MANAGER]) {
      expect(canReadCostPrice(costRole)).toBe(true);
      const visible = redactRestrictedFields(erpPayload, [costRole]);
      expect(visible.weightedAvgCostVnd).toBe(620_000);
      expect(visible.seedingCogsVnd).toBe(1_240_000);
      expect(visible.appliedUnitCostVnd).toBe(610_000);
      expect(visible.supplierMarginPct).toBe(41.5);
      expect(visible.nested.lots[0]?.landedUnitCostVnd).toBe(645_000);
    }
  });

  it('validates ZaloDocumentFormatSchema ("pdf" | "png") and ZaloDocumentFormatQuerySchema default', () => {
    expect(ZaloDocumentFormat.PDF).toBe('pdf');
    expect(ZaloDocumentFormat.PNG).toBe('png');
    expect(ZaloDocumentFormatSchema.parse('pdf')).toBe('pdf');
    expect(ZaloDocumentFormatSchema.parse('png')).toBe('png');
    expect(() => ZaloDocumentFormatSchema.parse('jpg')).toThrow();
    expect(() => ZaloDocumentFormatSchema.parse('docx')).toThrow();

    expect(ZaloDocumentFormatQuerySchema.parse({})).toEqual({ format: 'pdf' });
    expect(ZaloDocumentFormatQuerySchema.parse({ format: 'png' })).toEqual({ format: 'png' });
  });

  it('validates VietQR payment proof fields on RecordSupplierPaymentDtoSchema and SupplierPaymentInstallmentDtoSchema while keeping existing fields 100% backward-compatible', () => {
    // Legacy payload without proof image fields remains 100% valid
    const legacyRecord = RecordPayableInstallmentSchema.parse({
      amountVnd: 18_500_000,
      bankReference: 'MB-FT-20261221-9001',
      paymentAdviceUrl: 'https://minio.local/atelier-private/advice/unc-9001.pdf',
    });
    expect(legacyRecord.paymentType).toBe('INSTALLMENT');
    expect(legacyRecord.paymentMethod).toBe('BANK_TRANSFER');
    expect(legacyRecord.paymentAdviceUrl).toContain('unc-9001.pdf');

    // Wave 2 VietQR proof payload with MinIO object key + presigned/proxy image URL
    const wave2Payment = RecordSupplierPaymentDtoSchema.parse({
      amountVnd: 24_000_000,
      paymentType: 'FINAL_SETTLEMENT',
      bankReference: 'VCB-VIETQR-20261221-8899',
      bankRef: 'VCB-VIETQR-20261221-8899',
      paymentProofUrl: 'http://localhost:4000/api/media/private/erp-proofs/pay-8899.png',
      paymentProofImageUrl: 'http://localhost:4000/api/media/private/erp-proofs/pay-8899.png',
      paymentProofObjectKey: 'erp-proofs/2026/12/pay-8899.png',
      note: 'Thanh toán quyết toán qua VietQR kèm ảnh UNC',
    });
    expect(wave2Payment.paymentProofImageUrl).toBe(
      'http://localhost:4000/api/media/private/erp-proofs/pay-8899.png',
    );
    expect(wave2Payment.paymentProofObjectKey).toBe('erp-proofs/2026/12/pay-8899.png');

    const installmentDto = SupplierPaymentInstallmentDtoSchema.parse({
      id: 'inst-8899',
      payableId: 'ap-8899',
      supplierId: 'sup-01',
      installmentNo: 2,
      paymentType: 'FINAL_SETTLEMENT',
      amountVnd: 24_000_000,
      bankReference: 'VCB-VIETQR-20261221-8899',
      paymentMethod: 'BANK_TRANSFER',
      paymentAdviceUrl: null,
      paymentProofImageUrl: wave2Payment.paymentProofImageUrl,
      paymentProofObjectKey: wave2Payment.paymentProofObjectKey,
      paidAt: '2026-12-21T06:00:00.000Z',
      paidBy: '00000000-0000-4000-8000-000000000001',
      note: wave2Payment.note,
      createdAt: '2026-12-21T06:00:00.000Z',
    });
    expect(installmentDto.paymentProofImageUrl).toContain('pay-8899.png');
    expect(installmentDto.paymentProofObjectKey).toBe('erp-proofs/2026/12/pay-8899.png');

    const markPaid = MarkPayablePaidDtoSchema.parse({
      bankReference: 'ACB-FT-20261221-77',
      paymentProofImageUrl: null,
      paymentProofObjectKey: 'erp-proofs/2026/12/pay-77.webp',
    });
    expect(markPaid.paymentProofObjectKey).toBe('erp-proofs/2026/12/pay-77.webp');

    expect(() =>
      RecordSupplierPaymentDtoSchema.parse({
        amountVnd: 1_000_000,
        bankReference: 'VCB-01',
        paymentProofObjectKey: 'x'.repeat(513),
      }),
    ).toThrow();
  });

  it('validates AdminOrdersRmaKpiCountsDtoSchema for exact zero-truncation SQL COUNT(*) (> 200 orders/RMAs)', () => {
    const kpis = AdminOrdersRmaKpiCountsDtoSchema.parse({
      totalOrders: 15_420,
      pendingOrders: 342,
      shippingOrders: 518,
      completedOrders: 13_950,
      cancelledOrders: 610,
      totalRmas: 845,
      pendingRmas: 214,
      approvedRmas: 96,
    });
    expect(kpis.totalOrders).toBe(15_420);
    expect(kpis.pendingOrders).toBe(342);
    expect(kpis.pendingRmas).toBe(214);
    expect(kpis.approvedRmas).toBe(96);

    expect(() =>
      AdminOrdersRmaKpiCountsDtoSchema.parse({
        totalOrders: -1,
        pendingOrders: 0,
        shippingOrders: 0,
        completedOrders: 0,
        cancelledOrders: 0,
        totalRmas: 0,
        pendingRmas: 0,
        approvedRmas: 0,
      }),
    ).toThrow();
  });
});
