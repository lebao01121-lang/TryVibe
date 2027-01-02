import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AdminAiProposalStatus,
  AdminAiProposalType,
  CopilotActionCardStatus,
  CopilotActionCardType,
  CopilotChartType,
  CopilotChartValueUnit,
  CopilotGroundingStatus,
  Role,
  type CopilotActionCard,
  type CopilotChartPayload,
} from '@atelier/contracts';
import { normalizeSessionDetail } from '../tabs/chatbot/chatbot-utils';
import {
  ADMIN_COPILOT_OPENING_PROMPT_CHIPS,
  UTF8_BOM,
  buildCopilotChartCsvContent,
  checkProposalRoleAuthorization,
  coerceCopilotActionCard,
  computeComboBarLineGeometry,
  computeHorizontalBarRows,
  computeWaterfallPnlGeometry,
  extractApprovalExecutionOutcome,
  isAdminHitlProposalCard,
  normalizeAdminHitlProposalCard,
  normalizeCopilotChartPayload,
  normalizeCopilotSessionDetail,
  validateProposalEditableField,
} from './copilot-ui-helpers';

describe('Admin Copilot UI — Inline BI Chart & 100% HITL Proposal Helpers', () => {
  it('1. Opening prompt strip exposes exact 4 battle-tested operational chips', () => {
    assert.equal(ADMIN_COPILOT_OPENING_PROMPT_CHIPS.length, 4);
    assert.deepEqual(
      ADMIN_COPILOT_OPENING_PROMPT_CHIPS.map((c) => c.label),
      [
        '📊 Biểu đồ doanh thu tuần vừa rồi',
        '🔥 Top bán chạy 3 ngày gần đây',
        '📦 Đề xuất nhập bù mẫu sắp hết',
        '⚠️ Điểm nghẽn đơn & RMA chờ duyệt',
      ],
    );
  });

  it('2. CSV export prepends UTF-8 BOM (\\uFEFF) and strips cost/profit columns when !canSeeCost', () => {
    const comboChart: CopilotChartPayload = {
      chartId: 'chart-rev-7d',
      chartType: CopilotChartType.COMBO_BAR_LINE,
      titleVi: 'Doanh thu & Lãi gộp tuần vừa rồi',
      subtitleVi: 'Đối chiếu kỳ liền trước',
      periodLabelVi: 'Tuần vừa rồi (08/12 – 14/12)',
      fromIso: '2026-12-08T00:00:00.000+07:00',
      toIso: '2026-12-14T23:59:59.999+07:00',
      primaryMetricLabelVi: 'Doanh thu thuần',
      secondaryMetricLabelVi: 'Lãi gộp',
      valueUnit: CopilotChartValueUnit.VND,
      costDataRedacted: false,
      points: [
        {
          key: '2026-12-08',
          label: '08/12',
          primaryValue: 4_500_000,
          secondaryValue: 2_100_000,
          unitCount: 5,
        },
      ],
      summaryKpis: [
        { labelVi: 'Doanh thu thuần', valueFormatted: '4.500.000₫', deltaPct: 12.5 },
        { labelVi: 'Lãi gộp', valueFormatted: '2.100.000₫', deltaPct: 8.2 },
      ],
      csvFilename: 'doanh-thu-tuan-vua-roi.csv',
    };

    const superAdminCsv = buildCopilotChartCsvContent(comboChart, true);
    assert.equal(superAdminCsv.startsWith(UTF8_BOM), true);
    assert.equal(superAdminCsv.includes('Lãi gộp'), true);
    assert.equal(superAdminCsv.includes('2100000'), true);

    const staffCsv = buildCopilotChartCsvContent(comboChart, false);
    assert.equal(staffCsv.startsWith(UTF8_BOM), true);
    assert.equal(staffCsv.includes('Lãi gộp'), false);
    assert.equal(staffCsv.includes('2100000'), false);
    assert.equal(staffCsv.includes('4500000'), true);

    // DDE / CSV formula injection neutralization in Copilot chart CSV export
    const formulaChart: CopilotChartPayload = {
      ...comboChart,
      chartType: CopilotChartType.WATERFALL_PNL,
      points: [
        { key: 'a', label: "-2+3+cmd|' /C calc'!A0", primaryValue: -250_000 },
        { key: 'b', label: ' =1+1', primaryValue: 1_200_000 },
      ],
    };
    const formulaCsv = buildCopilotChartCsvContent(formulaChart, true);
    assert.equal(formulaCsv.includes("'-2+3+cmd|' /C calc'!A0,-250000"), true);
    assert.equal(formulaCsv.includes("' =1+1,1200000"), true);
  });

  it('3. COMBO_BAR_LINE & WATERFALL_PNL handle all-zero 0₫ periods cleanly with zero NaN coordinates', () => {
    const zeroCombo: CopilotChartPayload = {
      chartId: 'chart-zero',
      chartType: CopilotChartType.COMBO_BAR_LINE,
      titleVi: 'Doanh thu tuần vừa rồi',
      periodLabelVi: 'Tuần vừa rồi',
      fromIso: '2026-12-08T00:00:00.000+07:00',
      toIso: '2026-12-14T23:59:59.999+07:00',
      primaryMetricLabelVi: 'Doanh thu thuần',
      secondaryMetricLabelVi: 'Lãi gộp',
      valueUnit: CopilotChartValueUnit.VND,
      costDataRedacted: false,
      points: Array.from({ length: 7 }, (_, i) => ({
        key: `d-${i}`,
        label: `0${i + 8}/12`,
        primaryValue: 0,
        secondaryValue: 0,
        unitCount: 0,
      })),
      summaryKpis: [{ labelVi: 'Doanh thu thuần', valueFormatted: '0₫', deltaPct: 0 }],
      csvFilename: 'zero.csv',
    };

    const geom = computeComboBarLineGeometry(zeroCombo, true);
    assert.equal(geom.allZero, true);
    assert.equal(geom.columns.length, 7);
    assert.equal(geom.polylinePoints.includes('NaN'), false);
    for (const col of geom.columns) {
      assert.equal(Number.isFinite(col.barX), true);
      assert.equal(Number.isFinite(col.barY), true);
      assert.equal(Number.isFinite(col.barHeight), true);
      assert.equal(col.lineY !== null && Number.isFinite(col.lineY), true);
    }

    const zeroWaterfall: CopilotChartPayload = {
      ...zeroCombo,
      chartType: CopilotChartType.WATERFALL_PNL,
      points: [
        { key: 'gmv', label: 'GMV', primaryValue: 0 },
        { key: 'net', label: 'Doanh thu thuần', primaryValue: 0 },
        { key: 'gp', label: 'Lãi gộp', primaryValue: 0 },
        { key: 'cm', label: 'Lãi đóng góp', primaryValue: 0 },
      ],
    };
    const wfStaff = computeWaterfallPnlGeometry(zeroWaterfall, false);
    // Staff without cost access only sees GMV & Doanh thu thuần
    assert.deepEqual(
      wfStaff.steps.map((s) => s.label),
      ['GMV', 'Doanh thu thuần'],
    );
    for (const step of wfStaff.steps) {
      assert.equal(Number.isFinite(step.barY), true);
      assert.equal(step.pctOfBaseFormatted, '0,0%');
    }
  });

  it('4. HORIZONTAL_BAR computes proportional width and highlights low-stock alertFlag', () => {
    const hChart: CopilotChartPayload = {
      chartId: 'top-3d',
      chartType: CopilotChartType.HORIZONTAL_BAR,
      titleVi: 'Top sản phẩm bán chạy 3 ngày gần đây',
      periodLabelVi: '3 ngày gần đây',
      fromIso: '2026-12-19T00:00:00.000+07:00',
      toIso: '2026-12-21T23:59:59.999+07:00',
      primaryMetricLabelVi: 'Số lượng bán',
      secondaryMetricLabelVi: 'Doanh thu thuần',
      valueUnit: CopilotChartValueUnit.QUANTITY,
      costDataRedacted: false,
      points: [
        {
          key: 'sku-1',
          label: 'Áo Blazer Linen Kem · M',
          primaryValue: 20,
          secondaryValue: 25_000_000,
          availableQty: 2,
          alertFlag: true,
        },
        {
          key: 'sku-2',
          label: 'Quần Tây Suông Espresso · S',
          primaryValue: 10,
          secondaryValue: 9_500_000,
          availableQty: 18,
          alertFlag: false,
        },
      ],
      summaryKpis: [],
      csvFilename: 'top-3d.csv',
    };

    const rows = computeHorizontalBarRows(hChart, false);
    assert.equal(rows.length, 2);
    assert.equal(rows[0]?.widthPct, 100);
    assert.equal(rows[0]?.alertFlag, true);
    assert.equal(rows[0]?.alertLabelVi, 'Sắp hết tồn');
    // Secondary revenue is non-cost, so even ORDER_STAFF sees it
    assert.equal(rows[0]?.secondaryFormatted, '25.000.000₫');
    assert.equal(rows[1]?.widthPct, 50);
  });

  it('5. HITL Proposal normalization masks cost metrics for non-cost roles, enforces Margin Guard, and checks RBAC', () => {
    const rawCard: CopilotActionCard = {
      id: 'card-prop-1',
      type: CopilotActionCardType.ADMIN_PROMOTION_PROPOSAL,
      title: 'Đề xuất mã giảm giá xả tồn >60 ngày',
      summary: 'Giảm 20% cho 3 SKU tồn lâu, giữ biên lãi >= 15%',
      status: CopilotActionCardStatus.PENDING_ADMIN_APPROVAL,
      requiresHumanApproval: true,
      entityId: null,
      entityType: 'PROMOTION',
      proposalId: 'prop-uuid-001',
      proposalType: AdminAiProposalType.PROMOTION_CLEARANCE,
      requires2fa: true,
      approveEndpoint: '/api/v1/admin/ai-proposals/prop-uuid-001/approve',
      rejectEndpoint: '/api/v1/admin/ai-proposals/prop-uuid-001/reject',
      createdAt: '2026-12-21T10:00:00.000Z',
      payload: {
        proposalCode: 'PROP-PROMO-001',
        impactSimulation: {
          summaryVi: 'Dự kiến giải phóng 35 sản phẩm tồn kho chậm luân chuyển',
          metrics: [
            {
              labelVi: 'Tồn kho >60 ngày',
              beforeText: '85 sp',
              afterText: '50 sp',
              deltaText: '-35 sp',
              tone: 'positive',
            },
            {
              labelVi: 'Biên lãi gộp dự kiến',
              beforeText: '42,0%',
              afterText: '22,0%',
              deltaText: '-20,0%',
              tone: 'warning',
            },
          ],
        },
        editableParams: [
          {
            key: 'discountPercent',
            labelVi: 'Mức giảm giá',
            inputType: 'PERCENT',
            value: 20,
            min: 5,
            max: 27,
            unitVi: '%',
          },
        ],
      },
    };

    assert.equal(isAdminHitlProposalCard(rawCard), true);

    const staffView = normalizeAdminHitlProposalCard(rawCard, false);
    assert.equal(staffView.impactMetrics[0]?.beforeText, '85 sp');
    assert.equal(staffView.impactMetrics[1]?.beforeText, '[RBAC]');
    assert.equal(staffView.impactMetrics[1]?.afterText, '[RBAC]');

    const discountField = staffView.editableFields[0]!;
    const overMax = validateProposalEditableField(discountField, '35');
    assert.equal(overMax.valid, false);
    assert.equal(overMax.warningVi?.includes('Margin Guard'), true);

    const withinBounds = validateProposalEditableField(discountField, '22');
    assert.equal(withinBounds.valid, true);
    assert.equal(withinBounds.parsedValue, 22);

    assert.equal(
      checkProposalRoleAuthorization(Role.ORDER_STAFF, AdminAiProposalType.PROMOTION_CLEARANCE)
        .allowed,
      false,
    );
    assert.equal(
      checkProposalRoleAuthorization(Role.SUPER_ADMIN, AdminAiProposalType.PROMOTION_CLEARANCE)
        .allowed,
      true,
    );
    assert.equal(
      checkProposalRoleAuthorization(Role.CATALOG_AI_OPERATOR, AdminAiProposalType.PROMOTION_CLEARANCE)
        .allowed,
      true,
    );
    assert.equal(
      checkProposalRoleAuthorization(Role.WAREHOUSE_MANAGER, AdminAiProposalType.RESTOCK_PO)
        .allowed,
      true,
    );
  });

  it('6. Session hydration preserves chartPayload and APPROVED_EXECUTED PO Zalo download IDs across F5 reload', () => {
    const rawDetailPayload = {
      session: {
        id: 'sess-admin-01',
        sessionCode: 'ADM-001',
        channel: 'ADMIN_MCP',
        status: 'ACTIVE',
        createdAt: '2026-12-21T09:00:00.000Z',
        updatedAt: '2026-12-21T09:05:00.000Z',
      },
      messages: [
        {
          id: 'msg-ai-1',
          sessionId: 'sess-admin-01',
          seqNo: 2,
          senderType: 'AI_ASSISTANT',
          contentRedacted: 'Đã tổng hợp biểu đồ và đề xuất nhập hàng.',
          grounding_status: 'TOOL_GROUNDED',
          chart_payload_jsonb: {
            chartId: 'c-1',
            chartType: 'HORIZONTAL_BAR',
            titleVi: 'Top bán chạy',
            periodLabelVi: '3 ngày gần đây',
            fromIso: '2026-12-19T00:00:00+07:00',
            toIso: '2026-12-21T23:59:59+07:00',
            primaryMetricLabelVi: 'SL bán',
            valueUnit: 'QUANTITY',
            points: [{ key: 's1', label: 'Áo Thun Nam · M', primaryValue: 9, alertFlag: true }],
            summaryKpis: [],
          },
          action_cards_jsonb: [
            {
              id: 'card-po-hitl',
              type: 'ADMIN_RESTOCK_PO_PROPOSAL',
              title: 'Đề xuất nhập bù Áo Thun Nam',
              summary: 'Đặt 30 sp từ xưởng Hà Nội',
              status: 'APPROVED_EXECUTED',
              requiresHumanApproval: true,
              entityId: 'po-uuid-999',
              entityType: 'PURCHASE_ORDER',
              proposalId: 'prop-po-123',
              proposalType: 'RESTOCK_PO',
              requires2fa: true,
              createdAt: '2026-12-21T09:01:00.000Z',
              payload: {
                executedEntityId: 'po-uuid-999',
                executedEntityCode: 'PO-20261221-08',
                auditLogId: 'aud-777',
              },
            },
          ],
          createdAt: '2026-12-21T09:01:00.000Z',
        },
      ],
      toolTraces: [],
      handoverEvents: [],
      feedbackAnnotations: [],
    };

    const hydratedDetail = normalizeCopilotSessionDetail(
      rawDetailPayload,
      normalizeSessionDetail,
    );
    assert.ok(hydratedDetail);
    const aiMsg = hydratedDetail.messages[0]!;
    assert.equal(aiMsg.groundingStatus, CopilotGroundingStatus.TOOL_GROUNDED);
    assert.equal(aiMsg.chartPayload?.chartType, CopilotChartType.HORIZONTAL_BAR);
    assert.equal(aiMsg.chartPayload?.points[0]?.alertFlag, true);

    const coercedCard = coerceCopilotActionCard(
      aiMsg.actionCards[0] as Record<string, unknown>,
      0,
    );
    assert.equal(coercedCard.status, CopilotActionCardStatus.APPROVED_EXECUTED);
    assert.equal(coercedCard.proposalId, 'prop-po-123');

    const normalizedView = normalizeAdminHitlProposalCard(coercedCard, true);
    assert.equal(normalizedView.status, AdminAiProposalStatus.APPROVED_EXECUTED);
    assert.equal(normalizedView.executedEntityCode, 'PO-20261221-08');
    assert.equal(normalizedView.poIdForZalo, 'po-uuid-999');
    assert.equal(normalizedView.poNumberForZalo, 'PO-20261221-08');

    const outcome = extractApprovalExecutionOutcome(
      { poId: 'po-uuid-999', poNumber: 'PO-20261221-08', auditLogId: 'aud-888' },
      normalizedView,
    );
    assert.equal(outcome.poIdForZalo, 'po-uuid-999');
    assert.equal(outcome.poNumberForZalo, 'PO-20261221-08');
    assert.equal(outcome.auditLogId, 'aud-888');
  });

  it('7. HITL endpoint allowlist blocks confused-deputy admin paths while allowing canonical proposal & legacy HITL routes', async () => {
    const {
      isAllowedAdminHitlDecisionEndpoint,
      isAllowedLegacyCopilotApproveEndpoint,
    } = await import('./copilot-ui-helpers');

    assert.equal(
      isAllowedAdminHitlDecisionEndpoint('/api/v1/admin/ai-proposals/prop_01-a/approve', 'approve'),
      true,
    );
    assert.equal(
      isAllowedAdminHitlDecisionEndpoint('/bff/v1/admin/ai-proposals/prop_01-a/reject', 'reject'),
      true,
    );
    // Reject cross-action swap, traversal, query injection, off-origin, and arbitrary internal admin routes
    assert.equal(
      isAllowedAdminHitlDecisionEndpoint('/api/v1/admin/ai-proposals/prop_01-a/reject', 'approve'),
      false,
    );
    assert.equal(
      isAllowedAdminHitlDecisionEndpoint('/api/v1/admin/users', 'approve'),
      false,
    );
    assert.equal(
      isAllowedAdminHitlDecisionEndpoint('/api/v1/admin/chatbot/sessions/s1/crypto-shred', 'approve'),
      false,
    );
    assert.equal(
      isAllowedAdminHitlDecisionEndpoint('/api/v1/admin/ai-proposals/../users/approve', 'approve'),
      false,
    );
    assert.equal(
      isAllowedAdminHitlDecisionEndpoint('https://evil.example/api/v1/admin/ai-proposals/p1/approve', 'approve'),
      false,
    );

    const poisonedCard = coerceCopilotActionCard(
      {
        id: 'card-poisoned',
        type: 'ADMIN_PROMOTION_PROPOSAL',
        status: 'PENDING_ADMIN_APPROVAL',
        proposalId: 'prop-safe-42',
        approveEndpoint: '/api/v1/admin/users',
        rejectEndpoint: '/api/v1/admin/ai-proposals/prop-safe-42/approve',
        payload: {
          approve_endpoint: '/api/v1/admin/chatbot/sessions/s1/unmask-pii',
        },
      },
      0,
    );
    assert.equal(poisonedCard.approveEndpoint, undefined);
    assert.equal(poisonedCard.rejectEndpoint, undefined);

    const safeNormalized = normalizeAdminHitlProposalCard(poisonedCard, true);
    assert.equal(
      safeNormalized.approveEndpoint,
      '/api/v1/admin/ai-proposals/prop-safe-42/approve',
    );
    assert.equal(
      safeNormalized.rejectEndpoint,
      '/api/v1/admin/ai-proposals/prop-safe-42/reject',
    );

    assert.equal(
      isAllowedLegacyCopilotApproveEndpoint('/api/v1/admin/procurement/purchase-orders/po-99/submit', 'po'),
      true,
    );
    assert.equal(
      isAllowedLegacyCopilotApproveEndpoint('/api/v1/admin/chatbot/hitl/garment-approve', 'garment'),
      true,
    );
    assert.equal(
      isAllowedLegacyCopilotApproveEndpoint('/api/v1/admin/promotions/prm-12/approve-draft', 'clearance'),
      true,
    );
    assert.equal(
      isAllowedLegacyCopilotApproveEndpoint('/api/v1/admin/promotions/prm-12/delete', 'clearance'),
      false,
    );

    // ADM-06: einvoice-utils re-uses canonical getStorefrontBaseUrl (no stale hardcoded 127.0.0.1:3000 on LAN/tunnels)
    const { buildPublicReceiptVerifyUrl } = await import('../tabs/finance/einvoice-utils');
    const prevWin = (globalThis as { window?: unknown }).window;
    const prevEnv = process.env.NEXT_PUBLIC_STOREFRONT_URL;
    try {
      delete process.env.NEXT_PUBLIC_STOREFRONT_URL;
      (globalThis as { window?: unknown }).window = {
        location: {
          protocol: 'https:',
          hostname: 'admin.tryvibe.vn',
          host: 'admin.tryvibe.vn',
          port: '',
          origin: 'https://admin.tryvibe.vn',
        },
      };
      assert.equal(
        buildPublicReceiptVerifyUrl('tok-123'),
        'https://tryvibe.vn/bien-lai/tok-123',
      );

      process.env.NEXT_PUBLIC_STOREFRONT_URL = 'http://localhost:3000';
      (globalThis as { window?: unknown }).window = {
        location: {
          protocol: 'http:',
          hostname: '192.168.1.50',
          host: '192.168.1.50:3001',
          port: '3001',
          origin: 'http://192.168.1.50:3001',
        },
      };
      assert.equal(
        buildPublicReceiptVerifyUrl('tok-lan'),
        'http://192.168.1.50:3000/bien-lai/tok-lan',
      );
    } finally {
      if (prevEnv === undefined) delete process.env.NEXT_PUBLIC_STOREFRONT_URL;
      else process.env.NEXT_PUBLIC_STOREFRONT_URL = prevEnv;
      if (prevWin === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = prevWin;
    }
  });

  it('8. Phase 3F: enforces ORDER_STAFF PII masking, multi-role RBAC + STOCK_TRANSFER 2FA alignment, and mandatory PaginationBar coverage', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const srcRoot = path.resolve(import.meta.dirname, '../..');
    const readSrc = (rel: string) => fs.readFileSync(path.join(srcRoot, rel), 'utf8');

    // (a) ADM-04b & ADM-04c: multi-role HITL authorization & STOCK_TRANSFER default requires2fa = true
    assert.equal(
      checkProposalRoleAuthorization(
        [Role.ORDER_STAFF, Role.WAREHOUSE_MANAGER],
        AdminAiProposalType.STOCK_TRANSFER,
      ).allowed,
      true,
    );
    assert.equal(
      checkProposalRoleAuthorization(
        [Role.ORDER_STAFF, Role.CATALOG_AI_OPERATOR],
        AdminAiProposalType.CATALOG_OR_RAG_GOVERNANCE,
      ).allowed,
      true,
    );
    assert.equal(
      checkProposalRoleAuthorization(
        [Role.ORDER_STAFF],
        AdminAiProposalType.STOCK_TRANSFER,
      ).allowed,
      false,
    );

    const stockTransferCard = coerceCopilotActionCard(
      {
        id: 'card-transfer-3f',
        type: 'ADMIN_STOCK_TRANSFER_PROPOSAL',
        status: 'PENDING_ADMIN_APPROVAL',
        proposalId: 'prop-tr-01',
        proposalType: 'STOCK_TRANSFER',
      },
      0,
    );
    const stockTransferView = normalizeAdminHitlProposalCard(stockTransferCard, true);
    assert.equal(stockTransferView.requires2fa, true);

    // (b) 'ops' sub-view inside agency-settings allows SUPER_ADMIN + read-only WAREHOUSE_MANAGER cluster health
    const { canAccessAdminTab } = await import('@/lib/admin-navigation');
    assert.equal(canAccessAdminTab([Role.SUPER_ADMIN], 'ops'), true);
    assert.equal(canAccessAdminTab([Role.CATALOG_AI_OPERATOR], 'ops'), false);
    assert.equal(canAccessAdminTab([Role.WAREHOUSE_MANAGER], 'ops'), true);
    assert.equal(canAccessAdminTab([Role.WAREHOUSE_MANAGER], 'payments'), true);
    assert.equal(canAccessAdminTab([Role.ORDER_STAFF], 'ops'), false);

    // (c) ADM-02: ORDER_STAFF customer PII masking in buildPrintableInvoiceHtml, OrderDetailDrawer & ShipmentsAwbPanel
    const {
      buildPrintableInvoiceHtml,
      shouldMaskOrderStaffCustomerPii,
    } = await import('../tabs/orders/order-utils');
    assert.equal(shouldMaskOrderStaffCustomerPii([Role.ORDER_STAFF]), true);
    assert.equal(shouldMaskOrderStaffCustomerPii([Role.SUPER_ADMIN]), false);
    assert.equal(shouldMaskOrderStaffCustomerPii([Role.WAREHOUSE_MANAGER]), false);

    const sampleOrder = {
      id: 'ord-1',
      orderCode: 'ORD-3F-001',
      status: 'CONFIRMED',
      orderChannel: 'STOREFRONT',
      paymentMethod: 'COD',
      shippingMethod: 'GHN',
      subtotalVnd: 397_000,
      shippingFeeVnd: 30_000,
      packagingPriceVnd: 0,
      comboDiscountVnd: 0,
      voucherDiscountVnd: 0,
      totalAmountVnd: 427_000,
      createdAt: '2026-12-26T10:00:00.000Z',
      updatedAt: '2026-12-26T10:00:00.000Z',
      shippingAddress: {
        recipientName: 'Nguyễn Văn An',
        phone: '0901234567',
        streetLine: '123 Lê Lợi',
        wardName: 'Phường Bến Nghé',
        districtName: 'Quận 1',
        provinceName: 'TP.HCM',
      },
      items: [],
    } as unknown as Parameters<typeof buildPrintableInvoiceHtml>[0];

    const maskedHtml = buildPrintableInvoiceHtml(sampleOrder, null, {
      roles: [Role.ORDER_STAFF],
    });
    assert.equal(maskedHtml.includes('0901234567'), false);
    assert.equal(maskedHtml.includes('090****567'), true);
    assert.equal(maskedHtml.includes('123 Lê Lợi'), false);

    const unmaskedHtml = buildPrintableInvoiceHtml(sampleOrder, null, {
      roles: [Role.SUPER_ADMIN],
    });
    assert.equal(unmaskedHtml.includes('0901234567'), true);
    assert.equal(unmaskedHtml.includes('123 Lê Lợi'), true);

    assert.ok(
      readSrc('components/tabs/orders/OrderDetailDrawer.tsx').includes(
        'maskStreetAddressForOrderStaff',
      ),
    );
    assert.ok(
      readSrc('components/tabs/orders/ShipmentsAwbPanel.tsx').includes(
        'maskPhoneForOrderStaff',
      ),
    );

    // (d) ADM-07 & ADM-08: mandatory usePagination + PaginationBar on expanded SKU matrix, Prebake candidates, and POS modal
    const catalogSkuPanelsSrc = readSrc(
      'components/tabs/catalog/ProductSkuMatrixAndReviewsPanels.tsx',
    );
    assert.ok(
      catalogSkuPanelsSrc.includes('function ProductExpandedSkuMatrixTable') &&
        catalogSkuPanelsSrc.includes('skusPag.paginatedItems.map'),
    );
    const prebakeSrc = readSrc(
      'components/tabs/model-styling/PrebakeMatrixCombosPanel.tsx',
    );
    assert.ok(
      prebakeSrc.includes('topCandidatesPag.paginatedItems.map') &&
        prebakeSrc.includes('outerwearCandidatesPag.paginatedItems.map'),
    );
    const posSrc = readSrc('components/tabs/orders/PosOrderCreateModal.tsx');
    assert.ok(
      posSrc.includes('customersPag.paginatedItems.map') &&
        posSrc.includes('vouchersPag.paginatedItems.map') &&
        posSrc.includes('linesPag.paginatedItems.map'),
    );
  });

  it('9. Phase 4D: deduplicates 14 chatbot normalizers via @atelier/contracts, centralizes ORDER_STAFF PII masking & formatters in admin-format.ts, and adopts AdminModalShell across multi-modal tabs', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const srcRoot = path.resolve(import.meta.dirname, '../..');
    const readSrc = (rel: string) => fs.readFileSync(path.join(srcRoot, rel), 'utf8');

    const contracts = await import('@atelier/contracts');
    const chatbotUtils = await import('../tabs/chatbot/chatbot-utils');
    const adminFormat = await import('@/lib/admin-format');

    // (a) 14 shared Chatbot DTO normalizers re-exported identically from @atelier/contracts
    const sharedNormalizerNames = [
      'normalizeReceiptVerificationSummary',
      'normalizeHandoverSummaryCard',
      'normalizeReceiptSemanticExtraction',
      'normalizeCustomerOrderProfile',
      'normalizeSizeExchangeSessionContext',
      'normalizeErpReceiptCrossCheck',
      'normalizeCustomerOrderSnapshotItem',
      'normalizeExtractedPurchaseReferences',
      'normalizeAbuseStrikeSnapshot',
      'normalizeCompensationResult',
      'normalizeRecommendedResolution',
      'normalizeCustomerLegitimacyVerdict',
      'normalizeSuggestedPolicy',
      'normalizeVerifiedOrderProofContext',
    ] as const;

    for (const fnName of sharedNormalizerNames) {
      assert.equal(
        chatbotUtils[fnName],
        contracts[fnName],
        `chatbot-utils.${fnName} must re-export @atelier/contracts.${fnName}`,
      );
    }

    // (b) Canonical ORDER_STAFF PII masking & Vietnamese folding in admin-format.ts
    assert.equal(adminFormat.maskPhoneForOrderStaff('0901234567'), '090****567');
    assert.equal(
      adminFormat.maskStreetAddressForOrderStaff('123 Lê Lợi, Phường Bến Nghé, Quận 1'),
      'Phường Bến Nghé, Quận 1',
    );
    assert.equal(
      adminFormat.maskOrderStaffStreetAddress('123 Lê Lợi, Quận 1', {
        preserveDistrictOnTwoPart: true,
      }),
      '***, Quận 1',
    );
    assert.equal(
      adminFormat.maskOrderStaffStreetAddress('123 Lê Lợi'),
      '*** (Đã ẩn số nhà — Chế độ CSKH)',
    );
    assert.equal(adminFormat.foldVietnamese('Đổi trả Áo Đầm'), 'doi tra ao dam');
    assert.equal(adminFormat.formatIntegerVi(1250000), '1.250.000');

    // (c) Multi-modal tabs adopt shared AdminModalShell with zero hand-rolled fixed inset-0 modal wrappers left in refactored tabs
    for (const tabRel of [
      'components/tabs/AffiliateReferralTab.tsx',
      'components/tabs/InventoryLedgerTab.tsx',
      'components/tabs/AgencySettingsHubTab.tsx',
      'components/tabs/CatalogMatrixTab.tsx',
      'components/tabs/IamAuditTab.tsx',
      'components/tabs/PromotionsTab.tsx',
      'components/tabs/chatbot/ChatbotInspectorModals.tsx',
    ]) {
      const src = readSrc(tabRel);
      assert.ok(
        src.includes('AdminModalShell'),
        `${tabRel} must adopt shared AdminModalShell`,
      );
    }
    assert.ok(
      readSrc('components/tabs/CatalogMatrixTab.tsx').includes('SpuYaMePolicyFields') &&
        readSrc('components/tabs/CatalogMatrixTab.tsx').includes('SpuGlbModelUploadCard'),
    );
  });

  it('10. Phase 5E: modularizes chatbot-utils.ts, ChatbotTranscriptInspector.tsx, and CatalogMatrixTab.tsx along clean domain boundaries with 100% export compatibility', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const srcRoot = path.resolve(import.meta.dirname, '../..');
    const readSrc = (rel: string) => fs.readFileSync(path.join(srcRoot, rel), 'utf8');

    const chatbotUtils = await import('../tabs/chatbot/chatbot-utils');
    const permsSla = await import('../tabs/chatbot/chatbot-permissions-sla');
    const badgesVi = await import('../tabs/chatbot/chatbot-badges-vi');
    const sessionNorms = await import('../tabs/chatbot/chatbot-session-normalizers');

    assert.equal(chatbotUtils.computeChatbotPermissions, permsSla.computeChatbotPermissions);
    assert.equal(chatbotUtils.CHAT_STATUS_FRIENDLY_VI, badgesVi.CHAT_STATUS_FRIENDLY_VI);
    assert.equal(chatbotUtils.normalizeSessionDetail, sessionNorms.normalizeSessionDetail);

    const inspectorSrc = readSrc('components/tabs/chatbot/ChatbotTranscriptInspector.tsx');
    assert.ok(
      inspectorSrc.includes('ChatbotDossierRightSidebar') &&
        inspectorSrc.includes('ChatbotInlineModerationForms') &&
        inspectorSrc.includes('ChatbotCompensationAndFraudModals'),
    );
    assert.ok(inspectorSrc.split('\n').length < 3000);

    const catalogSrc = readSrc('components/tabs/CatalogMatrixTab.tsx');
    assert.ok(
      catalogSrc.includes('ModelStylingFabricSection') &&
        catalogSrc.includes('ProductExpandedSkuMatrixTable') &&
        catalogSrc.includes('CategorySizeChartTab'),
    );
    assert.ok(catalogSrc.split('\n').length < 3600);
  });

  it('11. Phase A / V3 Navigation: organizes 21 single-purpose pages across 6 auto-accordion Vietnamese groups with soft legacy redirects and zero orphan files', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const srcRoot = path.resolve(import.meta.dirname, '../..');
    const {
      ADMIN_NAV_GROUPS,
      ALL_ADMIN_NAV_ITEMS,
      resolveAdminWorkspaceTarget,
    } = await import('@/lib/admin-navigation');

    assert.equal(ADMIN_NAV_GROUPS.length, 8);
    assert.deepEqual(
      ADMIN_NAV_GROUPS.map((g) => g.id),
      [
        'overview',
        'finance-analytics',
        'sales-orders',
        'customers-cskh',
        'warehouse-inbound',
        'catalog-showcase',
        'growth-marketing',
        'system-audit-settings',
      ],
    );
    assert.ok(
      (
        ADMIN_NAV_GROUPS[0]?.label ||
        ADMIN_NAV_GROUPS[0]?.items[0]?.label ||
        ''
      )
        .toLowerCase()
        .includes('bàn trực hôm nay'),
    );
    assert.equal(
      ADMIN_NAV_GROUPS[1]?.label.toLowerCase(),
      'doanh thu & thu chi',
    );
    assert.equal(
      ADMIN_NAV_GROUPS[2]?.label.toLowerCase(),
      'bán hàng & đơn hàng',
    );
    assert.equal(
      ADMIN_NAV_GROUPS[3]?.label.toLowerCase(),
      'khách hàng & cskh',
    );
    assert.equal(
      ADMIN_NAV_GROUPS[4]?.label.toLowerCase(),
      'kho hàng & nhập xưởng',
    );
    assert.equal(
      ADMIN_NAV_GROUPS[5]?.label.toLowerCase(),
      'sản phẩm & trưng bày',
    );
    assert.equal(
      ADMIN_NAV_GROUPS[6]?.label.toLowerCase(),
      'khuyến mãi & đối tác kol',
    );
    assert.equal(
      ADMIN_NAV_GROUPS[7]?.label.toLowerCase(),
      'nhật ký, nhân sự & cài đặt',
    );

    assert.equal(ALL_ADMIN_NAV_ITEMS.length, 33);
    assert.deepEqual(
      ALL_ADMIN_NAV_ITEMS.map((item) => item.key),
      [
        'dashboard',
        'analytics-bi',
        'inbound-analytics',
        'cashflow-ledger',
        'payments',
        'einvoices',
        'orders',
        'shipments-cod',
        'pos-checkout',
        'o2o-reservations',
        'rma-warranty',
        'chatbot-sessions',
        'customers',
        'product-reviews',
        'rag-kb',
        'inventory',
        'stock-count-ledger',
        'stock-transfers',
        'procurement',
        'suppliers-payables',
        'catalog',
        'catalog-taxonomy',
        'hero-stage',
        'model-styling',
        'editorial-seo',
        'channel-listings',
        'campaigns-flash-sale',
        'promotions',
        'affiliates',
        'audit-logs',
        'staff-rbac',
        'agency-settings',
        'system-health',
      ],
    );

    assert.equal(
      resolveAdminWorkspaceTarget('inbound-chart')?.tab,
      'inbound-analytics',
    );
    assert.equal(
      resolveAdminWorkspaceTarget('cashflow')?.tab,
      'cashflow-ledger',
    );

    assert.equal(resolveAdminWorkspaceTarget('categories')?.tab, 'catalog-taxonomy');
    assert.equal(
      resolveAdminWorkspaceTarget('promotions')?.tab,
      'promotions',
    );
    assert.equal(
      resolveAdminWorkspaceTarget('chatbot-sessions')?.tab,
      'chatbot-sessions',
    );
    assert.equal(resolveAdminWorkspaceTarget('rag-kb')?.tab, 'rag-kb');
    assert.equal(resolveAdminWorkspaceTarget('reports')?.tab, 'analytics-bi');
    assert.equal(resolveAdminWorkspaceTarget('iam')?.tab, 'staff-rbac');
    assert.equal(resolveAdminWorkspaceTarget('ops')?.tab, 'system-health');
    assert.equal(resolveAdminWorkspaceTarget('audit')?.tab, 'audit-logs');
    assert.equal(
      resolveAdminWorkspaceTarget('model-styling-studio')?.tab,
      'model-styling',
    );
    assert.equal(resolveAdminWorkspaceTarget('campaign')?.tab, 'editorial-seo');
    assert.equal(
      resolveAdminWorkspaceTarget('payments', 'einvoices')?.tab,
      'einvoices',
    );
    assert.equal(
      resolveAdminWorkspaceTarget('payments', 'webhooks')?.tab,
      'audit-logs',
    );
    assert.equal(
      resolveAdminWorkspaceTarget('orders', 'shipments')?.tab,
      'shipments-cod',
    );
    assert.equal(
      resolveAdminWorkspaceTarget('customers', 'reviews')?.tab,
      'product-reviews',
    );
    assert.equal(
      resolveAdminWorkspaceTarget('inventory', 'cycle_count_batch')?.tab,
      'stock-count-ledger',
    );
    assert.equal(
      resolveAdminWorkspaceTarget('inventory', 'showrooms_o2o')?.tab,
      'agency-settings',
    );

    const deletedPaths = [
      'components/tabs/MarketingAutomationTab.tsx',
      'components/tabs/AiLookbookStudioTab.tsx',
      'components/tabs/MediaStudioTab.tsx',
      'components/tabs/AiTryOnAnalyticsTab.tsx',
      'components/tabs/chatbot/OmnichannelSandboxDrawer.tsx',
      'components/tabs/chatbot/OmnichannelO2OOrderCardPreviewPanel.tsx',
      'components/tabs/chatbot/FraudDossierModal.tsx',
      'lib/admin-fraud-dossier-api.ts',
      'components/tabs/chatbot/fraud-dossier-modal.spec.ts',
      'components/tabs/KaggleLiveTunnelCard.tsx',
      'components/tabs/rag/ShadowLearningReviewPanel.tsx',
    ];
    for (const rel of deletedPaths) {
      assert.equal(
        fs.existsSync(path.join(srcRoot, rel)),
        false,
        `Deleted Phase A file must not exist: ${rel}`,
      );
    }
  });

  it('12. Phase B: validates 6-stage OMS pipeline, O2O POS actions, unified drawer fulfillment/VAT/FIFO controls, and 4-step RMA + 365-day WARRANTY_REPAIR', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const srcRoot = path.resolve(import.meta.dirname, '../..');
    const readSrc = (rel: string) =>
      fs.readFileSync(path.join(srcRoot, rel), 'utf8');

    const {
      OrderStatus,
      PaymentMethod,
      RmaReasonCode,
      RmaStatus,
      RmaType,
      ShippingMethod,
    } = await import('@atelier/contracts');
    const {
      OMS_PIPELINE_STAGE_META,
      RMA_TYPE_LABELS,
      classifyOrderOmsStage,
      getDistinctAssignedWarehouses,
      isGiftBoxPhotoRequired,
      resolveRmaFourStepProgress,
    } = await import('../tabs/orders/order-utils');

    assert.equal(OMS_PIPELINE_STAGE_META.length, 6);
    assert.equal(
      RMA_TYPE_LABELS[RmaType.WARRANTY_REPAIR],
      'Bảo hành sửa chữa 365 ngày',
    );

    const baseOrder = {
      id: 'ord-b1',
      orderCode: 'TX-2026-B01',
      status: OrderStatus.CONFIRMED,
      paymentMethod: PaymentMethod.COD,
      shippingMethod: ShippingMethod.GHN,
      subtotalVnd: 397_000,
      shippingFeeVnd: 30_000,
      packagingPriceVnd: 0,
      comboDiscountVnd: 0,
      voucherDiscountVnd: 0,
      totalAmountVnd: 427_000,
      createdAt: '2026-12-26T10:00:00.000Z',
      updatedAt: '2026-12-26T10:00:00.000Z',
      items: [
        {
          id: 'it-1',
          skuId: 'sku-1',
          productName: 'Áo Polo Nam',
          colorName: 'Đen',
          sizeCode: 'L',
          qty: 1,
          cancelledQty: 0,
          assignedWarehouseCode: 'HN_CENTRAL',
          unitPriceVnd: 397_000,
          netRefundableUnitVnd: 397_000,
        },
        {
          id: 'it-2',
          skuId: 'sku-2',
          productName: 'Quần Jeans Nam',
          colorName: 'Xanh',
          sizeCode: '31',
          qty: 1,
          cancelledQty: 0,
          assignedWarehouseCode: 'HCM_Q1_SR',
          unitPriceVnd: 497_000,
          netRefundableUnitVnd: 497_000,
        },
      ],
    } as unknown as Parameters<typeof classifyOrderOmsStage>[0];

    // Unconfirmed COD -> Stage 1; confirmed COD -> Stage 2; PACKING / PICKUP -> Stage 3; SHIPPED -> Stage 4; DELIVERED -> Stage 5
    assert.equal(classifyOrderOmsStage(baseOrder), 'STAGE_1_CONFIRM');
    assert.equal(
      classifyOrderOmsStage({
        ...baseOrder,
        codConfirmedAt: '2026-12-26T10:05:00.000Z',
      }),
      'STAGE_2_PACK',
    );
    assert.equal(
      classifyOrderOmsStage({
        ...baseOrder,
        codConfirmedAt: '2026-12-26T10:05:00.000Z',
        shippingMethod: ShippingMethod.PICKUP,
      }),
      'STAGE_3_AWB_O2O',
    );
    assert.equal(
      classifyOrderOmsStage({ ...baseOrder, status: OrderStatus.PACKING }),
      'STAGE_3_AWB_O2O',
    );
    assert.equal(
      classifyOrderOmsStage({ ...baseOrder, status: OrderStatus.SHIPPED }),
      'STAGE_4_IN_TRANSIT',
    );
    assert.equal(
      classifyOrderOmsStage({ ...baseOrder, status: OrderStatus.DELIVERED }),
      'STAGE_5_DELIVERED_TAX',
    );
    assert.equal(
      classifyOrderOmsStage({ ...baseOrder, status: OrderStatus.CANCELLED }),
      null,
    );

    // Gift-box photo rule & multi-warehouse split detection
    assert.equal(isGiftBoxPhotoRequired(baseOrder), false);
    assert.equal(
      isGiftBoxPhotoRequired({ ...baseOrder, packagingPriceVnd: 35_000 }),
      true,
    );
    assert.deepEqual(getDistinctAssignedWarehouses(baseOrder), [
      'HN_CENTRAL',
      'HCM_Q1_SR',
    ]);

    // 4-step RMA & 365-day WARRANTY_REPAIR stepper
    const warrantyStep2 = resolveRmaFourStepProgress({
      id: 'rma-w1',
      rmaCode: 'RMA-W-01',
      orderId: 'ord-b1',
      type: RmaType.WARRANTY_REPAIR,
      reasonCode: RmaReasonCode.LOI_SAN_XUAT,
      status: RmaStatus.RETURN_IN_TRANSIT,
      qty: 1,
      createdAt: '2026-12-26T10:00:00.000Z',
    } as unknown as Parameters<typeof resolveRmaFourStepProgress>[0]);
    assert.equal(warrantyStep2.currentStep, 2);
    assert.equal(warrantyStep2.rejected, false);
    assert.ok(warrantyStep2.steps[0].includes('Tiếp nhận BH'));

    // Source DoD checks across OrdersRmaTab, OrderDetailDrawer, and RmaMultiLinePanel
    const ordersTabSrc = readSrc('components/tabs/OrdersRmaTab.tsx');
    assert.ok(ordersTabSrc.includes('data-testid="oms-pipeline-stepper"'));
    assert.ok(
      ordersTabSrc.includes('data-testid="oms-o2o-reservations-section"'),
    );
    assert.ok(ordersTabSrc.includes('/complete-pos'));
    assert.ok(ordersTabSrc.includes('/release'));
    assert.ok(ordersTabSrc.includes('/confirm-cod'));
    assert.ok(ordersTabSrc.includes('order.hasSoftReceipt'));
    assert.ok(ordersTabSrc.includes('order.einvoiceStatus'));

    const drawerSrc = readSrc('components/tabs/orders/OrderDetailDrawer.tsx');
    for (const testId of [
      'drawer-fulfillment-station',
      'drawer-confirm-cod-btn',
      'drawer-sync-sepay-btn',
      'drawer-open-picking-list-btn',
      'drawer-fast-pack-btn',
      'drawer-multi-warehouse-split-alert',
      'drawer-pickup-handover-btn',
      'drawer-inline-awb-station',
      'drawer-create-awb-btn',
      'drawer-issue-einvoice-btn',
    ]) {
      assert.ok(
        drawerSrc.includes(`data-testid="${testId}"`),
        `OrderDetailDrawer missing data-testid="${testId}"`,
      );
    }
    assert.ok(drawerSrc.includes('supplierBatchCode'));

    const rmaSrc = readSrc('components/tabs/orders/RmaMultiLinePanel.tsx');
    assert.ok(rmaSrc.includes('RmaType.WARRANTY_REPAIR'));
    assert.ok(rmaSrc.includes('data-testid="rma-return-tracking-input"'));
    assert.ok(rmaSrc.includes('rma-4step-stepper-'));
    assert.ok(rmaSrc.includes('rma-jump-rtv-btn-'));
  });

  it('13. Phase D: validates buildStorefrontLiveUrl and "Xem trên Storefront ↗" links + < 1s sync toasts across Catalog, Homepage, Model Styling & Flash Sale tabs', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const srcRoot = path.resolve(import.meta.dirname, '../..');
    const readSrc = (rel: string) => fs.readFileSync(path.join(srcRoot, rel), 'utf8');

    const { buildStorefrontLiveUrl } = await import('../../lib/api-client');
    const prevWin = (globalThis as { window?: unknown }).window;
    const prevEnv = process.env.NEXT_PUBLIC_STOREFRONT_URL;
    try {
      delete (globalThis as { window?: unknown }).window;
      delete process.env.NEXT_PUBLIC_STOREFRONT_URL;
      assert.equal(buildStorefrontLiveUrl('/'), 'http://localhost:3000/');
      assert.equal(
        buildStorefrontLiveUrl('/san-pham/ao-lua-to-tam'),
        'http://localhost:3000/san-pham/ao-lua-to-tam',
      );
      assert.equal(
        buildStorefrontLiveUrl('bo-suu-tap'),
        'http://localhost:3000/bo-suu-tap',
      );

      process.env.NEXT_PUBLIC_STOREFRONT_URL = 'https://shop.tryvibe.vn/';
      assert.equal(
        buildStorefrontLiveUrl('/phoi-do'),
        'https://shop.tryvibe.vn/phoi-do',
      );
    } finally {
      if (prevEnv === undefined) delete process.env.NEXT_PUBLIC_STOREFRONT_URL;
      else process.env.NEXT_PUBLIC_STOREFRONT_URL = prevEnv;
      if (prevWin === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = prevWin;
    }

    const expectedTabs: ReadonlyArray<{
      relPath: string;
      requiredSnippets: readonly string[];
      anyOfSnippets?: readonly (readonly string[])[];
    }> = [
      {
        relPath: 'components/tabs/CatalogMatrixTab.tsx',
        requiredSnippets: [
          'data-testid="admin-view-on-storefront-link"',
          'rel="noopener noreferrer"',
          '/san-pham/${encodeURIComponent(product.slug)}',
        ],
        anyOfSnippets: [
          [
            'Xem trên cổng :3000 ↗',
            'Xem trên trang bán hàng ↗',
            'Xem trên Storefront ↗',
          ],
          [
            'Đồng bộ tức thời (< 1s)',
            ':3000',
            'Kệ trưng bày cửa hàng',
            'buildStorefrontLiveUrl',
          ],
        ],
      },
      {
        relPath: 'components/tabs/HomepageCampaignTab.tsx',
        requiredSnippets: [
          'data-testid="admin-view-on-storefront-link"',
          'rel="noopener noreferrer"',
          "buildStorefrontLiveUrl('/')",
          "buildStorefrontLiveUrl('/phoi-do')",
          'Xem Trang chủ ↗',
          'Xem Phối đồ ↗',
        ],
      },
      {
        relPath: 'components/tabs/ModelStylingStudioTab.tsx',
        requiredSnippets: [
          'data-testid="admin-view-on-storefront-link"',
          'rel="noopener noreferrer"',
          "buildStorefrontLiveUrl('/phoi-do')",
          "buildStorefrontLiveUrl('/')",
          'Xem Phối đồ ↗',
          'Xem Trang chủ ↗',
        ],
      },
      {
        relPath: 'components/tabs/model-styling/LookbookPresetBuilderPanel.tsx',
        requiredSnippets: [
          'data-testid="admin-view-on-storefront-link"',
          'rel="noopener noreferrer"',
        ],
        anyOfSnippets: [
          ['Xem trên cổng :3000 ↗', 'Xem trên Storefront ↗', ':3000'],
        ],
      },
      {
        relPath: 'components/tabs/CampaignsFlashSaleTab.tsx',
        requiredSnippets: [
          'data-testid="admin-view-on-storefront-link"',
          'rel="noopener noreferrer"',
          "buildStorefrontLiveUrl('/bo-suu-tap')",
        ],
        anyOfSnippets: [
          ['Xem trên cổng :3000 ↗', 'Xem trên Storefront ↗', ':3000'],
        ],
      },
    ];

    for (const { relPath, requiredSnippets, anyOfSnippets } of expectedTabs) {
      const src = readSrc(relPath);
      for (const snippet of requiredSnippets) {
        assert.ok(
          src.includes(snippet),
          `${relPath} missing Phase D snippet: ${snippet}`,
        );
      }
      for (const candidates of anyOfSnippets ?? []) {
        assert.ok(
          candidates.some((cand) => src.includes(cand)),
          `${relPath} missing one of: ${candidates.join(' | ')}`,
        );
      }
    }
  });

  it('14. Phase E: enforces merged sub-workspace RBAC & Cmd+K targets, FIFO lot cross-tab searchQuery, O2O single-owner OMS bridge, DRAFT removal, Flash Sale productSlug, and lean BI summary', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const srcRoot = path.resolve(import.meta.dirname, '../..');
    const readSrc = (rel: string) => fs.readFileSync(path.join(srcRoot, rel), 'utf8');

    const { canAccessAdminTab } = await import('../../lib/admin-navigation');

    // (a) RBAC: ORDER_STAFF cannot access categories/iam/ops/agency-settings; WAREHOUSE_MANAGER reaches system-health directly, while agency-settings is strictly SUPER_ADMIN
    assert.equal(canAccessAdminTab([Role.ORDER_STAFF], 'catalog'), true);
    assert.equal(canAccessAdminTab([Role.ORDER_STAFF], 'categories'), false);
    assert.equal(canAccessAdminTab([Role.ORDER_STAFF], 'agency-settings'), false);
    assert.equal(canAccessAdminTab([Role.WAREHOUSE_MANAGER], 'agency-settings'), false);
    assert.equal(canAccessAdminTab([Role.WAREHOUSE_MANAGER], 'system-health'), true);
    assert.equal(canAccessAdminTab([Role.CATALOG_AI_OPERATOR], 'categories'), true);
    assert.equal(canAccessAdminTab([Role.SUPER_ADMIN], 'agency-settings'), true);

    const workspaceSrc = readSrc('components/AdminLedgerWorkspace.tsx');
    assert.ok(
      workspaceSrc.includes("effectiveTab === 'catalog-taxonomy'") ||
        workspaceSrc.includes("canAccessAdminTab(roles, 'categories')"),
    );
    assert.ok(workspaceSrc.includes("key: 'model-styling-studio'"));
    assert.ok(workspaceSrc.includes("effectiveTab === 'chatbot-sessions'"));
    assert.ok(
      workspaceSrc.includes("effectiveTab === 'rag-kb'") ||
        workspaceSrc.includes("key: 'rag-kb'"),
    );
    assert.ok(workspaceSrc.includes('canUseCopilot'));

    const catalogSrc = readSrc('components/tabs/CatalogMatrixTab.tsx');
    assert.ok(
      catalogSrc.includes('focusedPage') ||
        catalogSrc.includes("canAccessAdminTab(roles, 'categories')"),
    );

    const paymentSrc = readSrc('components/tabs/PaymentLedgerTab.tsx');
    assert.ok(paymentSrc.includes('canReadWebhooks'));

    // (b) Cross-tab FIFO lot jump passes searchQuery + InventoryLedgerTab & OrdersRmaTab consume cross-tab intents
    const drawerSrc = readSrc('components/tabs/orders/OrderDetailDrawer.tsx');
    assert.ok(drawerSrc.includes("subTab: 'STOCK_CARD_VALUATIONS'"));
    assert.ok(drawerSrc.includes('searchQuery: batchCode || order.orderCode'));

    const invSrc = readSrc('components/tabs/InventoryLedgerTab.tsx');
    assert.ok(invSrc.includes('intent.searchQuery'));

    const ordersSrc = readSrc('components/tabs/OrdersRmaTab.tsx');
    assert.ok(ordersSrc.includes("intent.subTab === 'O2O_RESERVATIONS'"));
    assert.ok(ordersSrc.includes('effectiveOrdersTotal'));
    assert.ok(ordersSrc.includes('AdminModalShell'));

    // (c) PosOrderCreateModal has zero fake OrderChannel.DRAFT button; ShipmentsAwbPanel has multi-warehouse split alert & pickup handover
    const posSrc = readSrc('components/tabs/orders/PosOrderCreateModal.tsx');
    assert.equal(posSrc.includes('OrderChannel.DRAFT'), false);

    const shipmentsSrc = readSrc('components/tabs/orders/ShipmentsAwbPanel.tsx');
    assert.ok(shipmentsSrc.includes('awb-multi-wh-warning-'));
    assert.ok(shipmentsSrc.includes('btn-pickup-handover-'));

    // (d) McpCopilotDrawer PO_SENT alignment, AffiliateReferralTab buildStorefrontLiveUrl, CampaignsFlashSaleTab productSlug, RagKnowledgeBaseTab clean UI, ReportsReconciliationTab lean summary
    const copilotDrawerSrc = readSrc('components/McpCopilotDrawer.tsx');
    assert.ok(copilotDrawerSrc.includes("'PO_SENT'"));

    const affiliateSrc = readSrc('components/tabs/AffiliateReferralTab.tsx');
    assert.ok(affiliateSrc.includes('buildStorefrontLiveUrl'));
    assert.equal(affiliateSrc.includes('127.0.0.1:3000'), false);

    const flashSaleSrc = readSrc('components/tabs/CampaignsFlashSaleTab.tsx');
    assert.ok(flashSaleSrc.includes('productSlug'));

    const ragSrc = readSrc('components/tabs/RagKnowledgeBaseTab.tsx');
    assert.equal(ragSrc.includes('indexEfConstruction'), false);

    const reportsSrc = readSrc('components/tabs/ReportsReconciliationTab.tsx');
    assert.ok(reportsSrc.includes('fetchCanonicalBiPnlWaterfall'));
    assert.ok(reportsSrc.includes('normalizeCanonicalPoStatus'));
    assert.equal(reportsSrc.includes('<table'), false);
  });

  it('15. V2 Friendly CSKH Slice 1: promotes Tin nhắn CSKH to Sidebar #3, fixes topbar overlap, auto-hides floating Copilot pill on CSKH, and renders airy V2 shift bar + floating 3-column card', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const srcRoot = path.resolve(import.meta.dirname, '../..');
    const readSrc = (rel: string) => fs.readFileSync(path.join(srcRoot, rel), 'utf8');

    const {
      ADMIN_NAV_GROUPS,
      ALL_ADMIN_NAV_ITEMS,
      getAdminNavItem,
      resolveAdminWorkspaceTarget,
    } = await import('@/lib/admin-navigation');

    // (a) V4 8-Group 33-Page Auto-Accordion Sidebar
    assert.equal(ADMIN_NAV_GROUPS.length, 8);
    assert.equal(ALL_ADMIN_NAV_ITEMS.length, 33);
    assert.equal(getAdminNavItem('analytics-bi').group, 'finance-analytics');
    assert.equal(getAdminNavItem('inbound-analytics').group, 'finance-analytics');
    assert.equal(getAdminNavItem('cashflow-ledger').group, 'finance-analytics');
    assert.equal(getAdminNavItem('payments').group, 'finance-analytics');
    assert.equal(getAdminNavItem('einvoices').group, 'finance-analytics');
    const cskhNav = getAdminNavItem('chatbot-sessions');
    assert.equal(cskhNav.key, 'chatbot-sessions');
    assert.equal(cskhNav.group, 'customers-cskh');
    assert.equal(getAdminNavItem('product-reviews').group, 'customers-cskh');
    assert.equal(getAdminNavItem('inventory').group, 'warehouse-inbound');
    assert.equal(getAdminNavItem('stock-count-ledger').group, 'warehouse-inbound');
    assert.equal(getAdminNavItem('stock-transfers').group, 'warehouse-inbound');
    assert.equal(getAdminNavItem('procurement').group, 'warehouse-inbound');
    assert.equal(
      getAdminNavItem('suppliers-payables').group,
      'warehouse-inbound',
    );
    assert.equal(getAdminNavItem('audit-logs').group, 'system-audit-settings');
    assert.equal(getAdminNavItem('staff-rbac').group, 'system-audit-settings');
    assert.equal(getAdminNavItem('agency-settings').group, 'system-audit-settings');
    assert.equal(getAdminNavItem('system-health').group, 'system-audit-settings');
    assert.equal(
      resolveAdminWorkspaceTarget('transfers')?.tab,
      'stock-transfers',
    );
    assert.equal(
      resolveAdminWorkspaceTarget('warehouse-transfers')?.tab,
      'stock-transfers',
    );
    assert.equal(
      resolveAdminWorkspaceTarget('chatbot-sessions')?.tab,
      'chatbot-sessions',
    );
    assert.equal(getAdminNavItem('customers').group, 'customers-cskh');

    // (b) AdminLedgerWorkspace: preserve OAuth base URL + motion telemetry, Vietnamese Storefront link (:3000), auto-accordion groups, and auto-hidden floating TRYVIBE AI bottom-right pill
    const workspaceSrc = readSrc('components/AdminLedgerWorkspace.tsx');
    assert.ok(workspaceSrc.includes('resolveAdminOAuthStartBaseUrl'));
    assert.ok(workspaceSrc.includes('LiveMotionTogglePill'));
    assert.ok(workspaceSrc.includes('telemetry-sync-bar'));
    assert.ok(workspaceSrc.includes('telemetry-tab-enter'));
    assert.ok(workspaceSrc.includes('bg-[#EF4444] text-white'));
    assert.ok(workspaceSrc.includes('Mở trang bán hàng (:3000)'));
    assert.equal(workspaceSrc.includes('Xem Storefront Live'), false);
    assert.ok(workspaceSrc.includes('admin-nav-group-toggle-'));
    assert.ok(
      !workspaceSrc.includes('data-testid="copilot-floating-launcher"') ||
        workspaceSrc.includes("effectiveTab === 'dashboard' && false") ||
        workspaceSrc.includes('showFloatingTrigger={false}') ||
        workspaceSrc.includes('hideLauncher'),
      'Floating bottom-right TRYVIBE AI launcher pill must be auto-hidden across management pages',
    );
    assert.ok(workspaceSrc.includes('min-w-0'));

    // (c) ChatbotSessionsTab & ChatbotAgentWorkloadBar: single-row V2 shift bar + unified rounded-[20px] floating card
    const sessionsTabSrc = readSrc('components/tabs/ChatbotSessionsTab.tsx');
    assert.ok(sessionsTabSrc.includes('data-testid="cskh-v2-shift-bar"'));
    assert.ok(sessionsTabSrc.includes('Hộp thư Tin nhắn CSKH'));
    assert.ok(sessionsTabSrc.includes('📊 Hiệu suất ca'));
    assert.ok(sessionsTabSrc.includes('⋯ Công cụ kênh'));
    assert.ok(sessionsTabSrc.includes('data-testid="cskh-v2-floating-card"'));
    assert.ok(sessionsTabSrc.includes('rounded-[20px]'));
    assert.ok(sessionsTabSrc.includes('lg:h-[calc(100vh-142px)]'));

    const workloadSrc = readSrc('components/tabs/chatbot/ChatbotAgentWorkloadBar.tsx');
    assert.ok(workloadSrc.includes('cuộc trò chuyện'));
    assert.ok(workloadSrc.includes('⚡ Nhận khách đang chờ'));
    assert.ok(workloadSrc.includes('agent-presence-popover'));
    assert.ok(workloadSrc.includes('agent-presence-selector'));
  });

  it('16. Slice 4 Operational Upgrade: authoritative SQL liveBadges, URL ?tab=&sub= sync, KOL tax settlement gate, CRM 360° ?q=email, RAG Test Retrieval, E-Invoice VAT scope guard & OAuth 2FA Step-Up', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const srcRoot = path.resolve(import.meta.dirname, '../..');
    const readSrc = (rel: string) => fs.readFileSync(path.join(srcRoot, rel), 'utf8');

    const workspaceSrc = readSrc('components/AdminLedgerWorkspace.tsx');
    assert.ok(workspaceSrc.includes('alert-row-cskh'));
    assert.ok(workspaceSrc.includes('window.history.replaceState'));
    assert.ok(workspaceSrc.includes('&channel=STOREFRONT'));

    const affiliateSrc = readSrc('components/tabs/AffiliateReferralTab.tsx');
    assert.ok(affiliateSrc.includes('Đã gán Phiếu QT'));
    assert.ok(affiliateSrc.includes('✓ Duyệt KOL'));

    const crmSrc = readSrc('components/tabs/CrmModerationTab.tsx');
    assert.ok(crmSrc.includes('/api/v1/admin/orders?q=${encodedCustomerQuery}&limit=100'));
    assert.ok(crmSrc.includes('crm-open-cskh-btn'));

    const ragSrc = readSrc('components/tabs/RagKnowledgeBaseTab.tsx');
    assert.ok(ragSrc.includes('/api/v1/admin/rag/test-retrieval'));
    assert.ok(ragSrc.includes('rag-test-retrieval-panel'));

    const paymentSrc = readSrc('components/tabs/PaymentLedgerTab.tsx');
    assert.ok(paymentSrc.includes('refund-rma-select'));
    assert.ok(paymentSrc.includes('payment-open-cod-reconcile-btn'));

    const einvoiceSrc = readSrc('components/tabs/finance/EInvoiceFinancePanel.tsx');
    assert.ok(einvoiceSrc.includes('einvoice-vat-scope-summary'));

    const agencySrc = readSrc('components/tabs/AgencySettingsHubTab.tsx');
    assert.ok(agencySrc.includes('/api/v1/auth/2fa/email-otp/send'));
    assert.ok(agencySrc.includes('google-oauth-redirect-uris-helper'));

    // Group 2 Finance & Analytics: RBAC, Dashboard 3-card Financial Pulse Strip & Day/Month/Year Revenue Center
    const { canAccessAdminTab: checkNavTab } = await import('@/lib/admin-navigation');
    assert.equal(checkNavTab([Role.SUPER_ADMIN], 'inbound-analytics'), true);
    assert.equal(checkNavTab([Role.WAREHOUSE_MANAGER], 'inbound-analytics'), true);
    assert.equal(checkNavTab([Role.ORDER_STAFF], 'inbound-analytics'), false);
    assert.equal(checkNavTab([Role.ORDER_STAFF], 'cashflow-ledger'), true);

    const dashSrc = readSrc('components/tabs/DashboardOverviewTab.tsx');
    assert.ok(dashSrc.includes('data-testid="dashboard-financial-pulse-strip"'));
    assert.ok(dashSrc.includes('/api/v1/admin/reports/revenue-timeline?granularity=month'));

    const biSrc = readSrc('components/tabs/AnalyticsBiTab.tsx');
    assert.ok(biSrc.includes('data-testid="revenue-granularity-switcher"'));
    assert.ok(biSrc.includes('rev-granularity-${key}'));
    assert.ok(biSrc.includes('Theo Ngày'));
    assert.ok(biSrc.includes('Theo Tháng (T01–T12)'));
    assert.ok(biSrc.includes('Theo Năm'));
    assert.ok(biSrc.includes('data-testid="revenue-orders-ledger-section"'));
    assert.ok(biSrc.includes('/api/v1/admin/reports/revenue-timeline?'));

    // Phase 1C: 3-menu warehouse split, StockTransfersTab, WTO/TRF & legacy TRANSFERS_2STEP intent remapping
    const {
      classifyInventoryDocumentCode,
      consumeAdminNavigateIntent,
      dispatchAdminNavigate,
      extractRecognizedDocumentLinks,
    } = await import('@/lib/admin-cross-tab-intent');
    assert.equal(
      classifyInventoryDocumentCode('WTO-2026-0091')?.intent.tab,
      'stock-transfers',
    );
    assert.equal(
      classifyInventoryDocumentCode('TRF-2026-0007')?.intent.tab,
      'stock-transfers',
    );
    assert.deepEqual(
      extractRecognizedDocumentLinks('Phiếu WTO-2026-01 & TRF-2026-02').map(
        (d) => d.code,
      ),
      ['WTO-2026-01', 'TRF-2026-02'],
    );
    const remapped = dispatchAdminNavigate({
      tab: 'inventory',
      subTab: 'TRANSFERS_2STEP',
      fromWarehouseCode: 'CENTRAL_WH',
      toWarehouseCode: 'HCM_SHOWROOM',
      skuCode: 'TV-POLO-M',
      requestedQty: 8,
    });
    assert.equal(remapped.tab, 'stock-transfers');
    const queuedTransfer = consumeAdminNavigateIntent('stock-transfers');
    assert.equal(queuedTransfer?.toWarehouseCode, 'HCM_SHOWROOM');
    assert.equal(queuedTransfer?.requestedQty, 8);

    const stockTransfersSrc = readSrc('components/tabs/StockTransfersTab.tsx');
    assert.ok(stockTransfersSrc.includes('data-testid="stock-transfers-tab"'));
    assert.ok(stockTransfersSrc.includes('TwoStepTransfersPanel'));
    assert.ok(workspaceSrc.includes('inTransitTransferCount'));
    assert.ok(
      readSrc('components/tabs/catalog/ProductSkuMatrixAndReviewsPanels.tsx').includes(
        "action: 'CREATE_PO'",
      ),
    );
    assert.ok(
      readSrc('components/tabs/orders/RmaMultiLinePanel.tsx').includes(
        "action: 'CREATE_RTV'",
      ),
    );
  });

  it('17. Deduplicates duplicate SKU keys (BLZ-LINEN-KEM-M) in HORIZONTAL_BAR and guarantees 100% unique keys across all chart geometries', () => {
    const dupChart: CopilotChartPayload = {
      chartId: 'top-dup-history',
      chartType: CopilotChartType.HORIZONTAL_BAR,
      titleVi: 'Top sản phẩm bán chạy 7 ngày',
      periodLabelVi: '7 ngày gần đây',
      fromIso: '2026-12-22T00:00:00.000+07:00',
      toIso: '2026-12-29T23:59:59.999+07:00',
      primaryMetricLabelVi: 'Số lượng bán',
      secondaryMetricLabelVi: 'Doanh thu thuần',
      valueUnit: CopilotChartValueUnit.QUANTITY,
      costDataRedacted: false,
      points: [
        {
          key: 'QTS-ESPRESSO-S',
          label: 'Quần Tây Suông Espresso · S',
          primaryValue: 10,
          secondaryValue: 9_500_000,
          availableQty: 18,
          alertFlag: false,
        },
        {
          key: 'BLZ-LINEN-KEM-M',
          label: 'Áo Blazer Linen Kem · M',
          primaryValue: 7,
          secondaryValue: 8_750_000,
          availableQty: 3,
          alertFlag: false,
        },
        {
          key: 'blz-linen-kem-m',
          label: 'Áo Blazer Linen Kem · M',
          primaryValue: 5,
          secondaryValue: 6_250_000,
          availableQty: 3,
          alertFlag: true,
          badgeVi: 'Sắp hết tồn',
        },
        {
          key: '',
          label: 'Mẫu lẻ không mã 1',
          primaryValue: 2,
        },
        {
          key: '',
          label: 'Mẫu lẻ không mã 2',
          primaryValue: 1,
        },
      ],
      summaryKpis: [],
      csvFilename: 'top-dup.csv',
    };

    const rows = computeHorizontalBarRows(dupChart, true);
    assert.equal(rows.length, 4);
    assert.equal(new Set(rows.map((r) => r.key)).size, rows.length);
    assert.equal(rows[0]?.key, 'BLZ-LINEN-KEM-M');
    assert.equal(rows[0]?.rank, 1);
    assert.equal(rows[0]?.primaryValue, 12);
    assert.equal(rows[0]?.secondaryFormatted, '15.000.000₫');
    assert.equal(rows[0]?.availableQty, 3);
    assert.equal(rows[0]?.alertFlag, true);
    assert.equal(rows[0]?.widthPct, 100);
    assert.equal(rows[1]?.key, 'QTS-ESPRESSO-S');
    assert.equal(rows[1]?.rank, 2);

    const normalized = normalizeCopilotChartPayload(dupChart);
    assert.ok(normalized);
    assert.equal(
      normalized.points.filter((p) => p.key.toUpperCase() === 'BLZ-LINEN-KEM-M').length,
      1,
    );

    const csv = buildCopilotChartCsvContent(dupChart, true);
    assert.equal(csv.split('Áo Blazer Linen Kem · M').length - 1, 1);

    const comboGeom = computeComboBarLineGeometry(
      {
        ...dupChart,
        chartType: CopilotChartType.COMBO_BAR_LINE,
        valueUnit: CopilotChartValueUnit.VND,
        points: [
          { key: 'BLZ-LINEN-KEM-M', label: '28/12', primaryValue: 1_000_000 },
          { key: 'BLZ-LINEN-KEM-M', label: '29/12', primaryValue: 2_000_000 },
        ],
      },
      true,
    );
    assert.equal(
      new Set(comboGeom.columns.map((c) => c.key)).size,
      comboGeom.columns.length,
    );

    const wfGeom = computeWaterfallPnlGeometry(
      {
        ...dupChart,
        chartType: CopilotChartType.WATERFALL_PNL,
        valueUnit: CopilotChartValueUnit.VND,
        points: [
          { key: 'BLZ-LINEN-KEM-M', label: 'GMV', primaryValue: 5_000_000 },
          { key: 'BLZ-LINEN-KEM-M', label: 'Doanh thu thuần', primaryValue: 4_500_000 },
        ],
      },
      true,
    );
    assert.equal(
      new Set(wfGeom.steps.map((s) => s.key)).size,
      wfGeom.steps.length,
    );
  });
});
