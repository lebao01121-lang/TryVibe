import { describe, expect, it } from 'vitest';
import {
  AdminAiProposalDtoSchema,
  AdminAiProposalEditableFieldSchema,
  AdminAiProposalImpactMetricSchema,
  AdminAiProposalStatus,
  AdminAiProposalStatusSchema,
  AdminAiProposalType,
  AdminAiProposalTypeSchema,
  ApproveAdminAiProposalRequestSchema,
  ChatMessageDtoSchema,
  ChatSenderType,
  CopilotActionCardSchema,
  CopilotActionCardStatus,
  CopilotActionCardStatusSchema,
  CopilotActionCardType,
  CopilotActionCardTypeSchema,
  CopilotChartPayloadSchema,
  CopilotChartSeriesPointSchema,
  CopilotChartSummaryKpiSchema,
  CopilotChartType,
  CopilotChartTypeSchema,
  CopilotChatResponseDtoSchema,
  CopilotGroundingStatus,
  CopilotGroundingStatusSchema,
  McpToolName,
  McpToolSchemas,
  Permission,
  RejectAdminAiProposalRequestSchema,
} from './index';

describe('@atelier/contracts — Admin AI Copilot BI Inline Charts & 100% HITL Proposals', () => {
  it('registers all 8 new Admin BI & HITL McpToolName entries with exact RBAC permissions while preserving all 9 legacy tools', () => {
    expect(Object.values(McpToolName)).toHaveLength(17);

    // 3 Read-Only BI Tools
    expect(McpToolSchemas[McpToolName.ADMIN_GET_TOP_SELLING_PRODUCTS]).toMatchObject({
      name: 'admin_get_top_selling_products',
      audience: 'ADMIN',
      mode: 'READ_ONLY',
      requiredPermissions: [
        Permission.COPILOT_ACCESS,
        Permission.CATALOG_PRODUCT_READ,
      ],
    });
    expect(McpToolSchemas[McpToolName.ADMIN_GET_REVENUE_PNL_CHART]).toMatchObject({
      name: 'admin_get_revenue_pnl_chart',
      audience: 'ADMIN',
      mode: 'READ_ONLY',
      requiredPermissions: [
        Permission.COPILOT_ACCESS,
        Permission.TRYON_SIGNALS_READ,
      ],
    });
    expect(McpToolSchemas[McpToolName.ADMIN_GET_OPERATIONAL_BOTTLENECKS_DIGEST]).toMatchObject({
      name: 'admin_get_operational_bottlenecks_digest',
      audience: 'ADMIN',
      mode: 'READ_ONLY',
      requiredPermissions: [
        Permission.COPILOT_ACCESS,
        Permission.INVENTORY_STOCK_READ,
      ],
    });

    // 5 Propose-Only HITL Tools
    expect(McpToolSchemas[McpToolName.ADMIN_PROPOSE_RESTOCK_PO]).toMatchObject({
      name: 'admin_propose_restock_po',
      audience: 'ADMIN',
      mode: 'MUTATING_DRAFT',
      requiredPermissions: [Permission.INVENTORY_PO_CREATE],
    });
    expect(McpToolSchemas[McpToolName.ADMIN_PROPOSE_STOCK_TRANSFER]).toMatchObject({
      name: 'admin_propose_stock_transfer',
      audience: 'ADMIN',
      mode: 'MUTATING_DRAFT',
      requiredPermissions: [Permission.INVENTORY_STOCK_WRITE],
    });
    expect(McpToolSchemas[McpToolName.ADMIN_PROPOSE_PROMOTION_OR_CLEARANCE]).toMatchObject({
      name: 'admin_propose_promotion_or_clearance',
      audience: 'ADMIN',
      mode: 'MUTATING_DRAFT',
      requiredPermissions: [Permission.MARKETING_CAMPAIGN_MANAGE],
    });
    expect(McpToolSchemas[McpToolName.ADMIN_PROPOSE_RMA_OR_REFUND_RESOLUTION]).toMatchObject({
      name: 'admin_propose_rma_or_refund_resolution',
      audience: 'ADMIN',
      mode: 'MUTATING_DRAFT',
      requiredPermissions: [Permission.ORDER_RMA_MANAGE],
    });
    expect(McpToolSchemas[McpToolName.ADMIN_PROPOSE_CATALOG_OR_RAG_GOVERNANCE]).toMatchObject({
      name: 'admin_propose_catalog_or_rag_governance',
      audience: 'ADMIN',
      mode: 'MUTATING_DRAFT',
      requiredPermissions: [Permission.CATALOG_PRODUCT_WRITE],
    });
  });

  it('validates CopilotChartPayloadSchema across HORIZONTAL_BAR, COMBO_BAR_LINE & WATERFALL_PNL', () => {
    for (const ct of Object.values(CopilotChartType)) {
      expect(CopilotChartTypeSchema.parse(ct)).toBe(ct);
    }

    const point = CopilotChartSeriesPointSchema.parse({
      key: 'AT-AOBLLI-C1-M',
      label: 'Áo Blazer Linen Dáng Suông (Size M)',
      primaryValue: 48_500_000,
      secondaryValue: 22_000_000,
      tertiaryValue: 26_500_000,
      unitCount: 19,
      availableQty: 2,
      badgeVi: 'Sắp hết hàng (Tồn 2)',
      alertFlag: true,
    });
    expect(point.alertFlag).toBe(true);

    const kpi = CopilotChartSummaryKpiSchema.parse({
      labelVi: 'Doanh thu thuần 7 ngày',
      valueFormatted: '184.500.000₫',
      deltaPct: 14.2,
      tone: 'positive',
    });
    expect(kpi.tone).toBe('positive');

    const chart = CopilotChartPayloadSchema.parse({
      chartId: 'chart-rev-pnl-01',
      chartType: CopilotChartType.COMBO_BAR_LINE,
      titleVi: 'Doanh thu & Lãi gộp tuần vừa rồi',
      subtitleVi: 'Đối chiếu Moving WAC từ sổ cái tồn kho',
      periodLabelVi: 'Tuần vừa rồi (14/12 – 20/12)',
      fromIso: '2026-12-14T00:00:00.000+07:00',
      toIso: '2026-12-20T23:59:59.999+07:00',
      primaryMetricLabelVi: 'Doanh thu thuần',
      secondaryMetricLabelVi: 'Lãi gộp',
      tertiaryMetricLabelVi: 'Giá vốn Moving WAC',
      valueUnit: 'VND',
      costDataRedacted: false,
      points: [point],
      summaryKpis: [kpi],
      csvFilename: 'doanh-thu-tuan-vua-roi.csv',
    });
    expect(chart.points).toHaveLength(1);
    expect(chart.summaryKpis).toHaveLength(1);
  });

  it('validates 100% HITL proposal schemas, backward-compatible CopilotActionCardSchema, CopilotChatResponseDtoSchema & ChatMessageDtoSchema', () => {
    for (const t of Object.values(AdminAiProposalType)) {
      expect(AdminAiProposalTypeSchema.parse(t)).toBe(t);
    }
    for (const s of Object.values(AdminAiProposalStatus)) {
      expect(AdminAiProposalStatusSchema.parse(s)).toBe(s);
    }
    for (const cs of Object.values(CopilotActionCardStatus)) {
      expect(CopilotActionCardStatusSchema.parse(cs)).toBe(cs);
    }
    for (const gs of Object.values(CopilotGroundingStatus)) {
      expect(CopilotGroundingStatusSchema.parse(gs)).toBe(gs);
    }

    // Legacy NHAP_AI action card remains 100% backward-compatible
    const legacyCard = CopilotActionCardSchema.parse({
      id: 'card-legacy-01',
      type: CopilotActionCardType.PO_DRAFT_CREATED,
      title: 'Bản nháp PO NHAP_AI',
      summary: 'Chờ Quản lý kho duyệt',
      status: 'NHAP_AI',
      requiresHumanApproval: true,
      entityId: 'po-1',
      entityType: 'purchase_order',
      payload: { poNumber: 'PO-AI-001' },
      approveEndpoint: '/api/v1/admin/procurement/purchase-orders/po-1/submit',
      createdAt: '2026-12-21T10:00:00.000Z',
    });
    expect(legacyCard.status).toBe('NHAP_AI');

    // New HITL proposal subtypes & PENDING_ADMIN_APPROVAL lifecycle
    for (const cardType of [
      CopilotActionCardType.ADMIN_HITL_PROPOSAL,
      CopilotActionCardType.ADMIN_RESTOCK_PO_PROPOSAL,
      CopilotActionCardType.ADMIN_STOCK_TRANSFER_PROPOSAL,
      CopilotActionCardType.ADMIN_PROMOTION_PROPOSAL,
      CopilotActionCardType.ADMIN_RMA_REFUND_PROPOSAL,
      CopilotActionCardType.ADMIN_CATALOG_RAG_PROPOSAL,
    ]) {
      expect(CopilotActionCardTypeSchema.parse(cardType)).toBe(cardType);
    }

    const hitlCard = CopilotActionCardSchema.parse({
      id: 'card-hitl-01',
      type: CopilotActionCardType.ADMIN_RESTOCK_PO_PROPOSAL,
      title: 'Đề xuất nhập bổ sung 76 sản phẩm Áo Blazer Linen',
      summary: 'Mô phỏng DOI tăng từ 1.0 ngày lên 22.5 ngày',
      status: CopilotActionCardStatus.PENDING_ADMIN_APPROVAL,
      requiresHumanApproval: true,
      requires2fa: true,
      proposalId: 'prop-001',
      proposalType: AdminAiProposalType.RESTOCK_PO,
      entityId: null,
      entityType: 'purchase_order_proposal',
      payload: { recommendedQty: 76 },
      approveEndpoint: '/api/v1/admin/ai-proposals/prop-001/approve',
      rejectEndpoint: '/api/v1/admin/ai-proposals/prop-001/reject',
      createdAt: '2026-12-21T10:00:00.000Z',
    });
    expect(hitlCard.requires2fa).toBe(true);
    expect(hitlCard.rejectEndpoint).toBe('/api/v1/admin/ai-proposals/prop-001/reject');

    const metric = AdminAiProposalImpactMetricSchema.parse({
      labelVi: 'Số ngày đủ bán (DOI)',
      beforeText: '1,0 ngày',
      afterText: '22,5 ngày',
      deltaText: '+21,5 ngày',
      tone: 'positive',
    });
    const editable = AdminAiProposalEditableFieldSchema.parse({
      key: 'orderedQty',
      labelVi: 'Số lượng đặt nhập',
      inputType: 'INTEGER',
      value: 76,
      min: 20,
      max: 500,
      unitVi: 'chiếc',
    });

    const proposal = AdminAiProposalDtoSchema.parse({
      proposalId: 'prop-001',
      proposalCode: 'AIP-20261221-0001',
      sessionId: 'sess-admin-01',
      messageId: 'msg-admin-02',
      proposalType: AdminAiProposalType.RESTOCK_PO,
      proposedByTool: McpToolName.ADMIN_PROPOSE_RESTOCK_PO,
      status: AdminAiProposalStatus.PENDING_ADMIN_APPROVAL,
      requires2fa: true,
      title: 'Đề xuất nhập bổ sung SKU AT-AOBLLI-C1-M',
      summary: 'Chờ Quản trị viên phê duyệt kèm 2FA',
      impactSimulation: {
        summaryVi: 'Cân đối tồn kho an toàn trước cao điểm cuối tuần',
        metrics: [metric],
        warningsVi: [],
      },
      editableParams: [editable],
      approveEndpoint: '/api/v1/admin/ai-proposals/prop-001/approve',
      rejectEndpoint: '/api/v1/admin/ai-proposals/prop-001/reject',
      createdAt: '2026-12-21T10:00:00.000Z',
    });
    expect(proposal.status).toBe('PENDING_ADMIN_APPROVAL');

    const approveReq = ApproveAdminAiProposalRequestSchema.parse({
      editedParams: { orderedQty: 80 },
      otpCode: '123456',
      otpMethod: 'TOTP',
      note: 'Duyệt tăng lên 80 chiếc cho showroom Hà Nội',
    });
    expect(approveReq.otpMethod).toBe('TOTP');

    const rejectReq = RejectAdminAiProposalRequestSchema.parse({
      reason: 'Tạm hoãn chờ đối soát tồn kho cuối tuần',
    });
    expect(rejectReq.reason).toContain('Tạm hoãn');

    const chartPayload = CopilotChartPayloadSchema.parse({
      chartId: 'chart-top-3d',
      chartType: 'HORIZONTAL_BAR',
      titleVi: 'Top sản phẩm bán chạy 3 ngày gần đây',
      periodLabelVi: '3 ngày gần đây (19/12 – 21/12)',
      fromIso: '2026-12-19T00:00:00.000+07:00',
      toIso: '2026-12-21T23:59:59.999+07:00',
      primaryMetricLabelVi: 'Số lượng bán',
      valueUnit: 'QUANTITY',
      points: [],
      summaryKpis: [],
    });

    const chatResp = CopilotChatResponseDtoSchema.parse({
      reply: 'Dưới đây là thống kê 3 ngày gần đây.',
      sessionId: 'sess-admin-01',
      tierUsed: 1,
      modelUsed: 'qwen3.5:4b',
      fallbackUsed: false,
      cacheHit: false,
      guardrailBlocked: false,
      guardrailReason: null,
      actionCards: [hitlCard],
      toolTraces: [],
      citations: [],
      chartPayload,
      groundingStatus: 'TOOL_GROUNDED',
      correlationId: 'corr-admin-bi-01',
      createdAt: '2026-12-21T10:00:01.000Z',
    });
    expect(chatResp.groundingStatus).toBe('TOOL_GROUNDED');
    expect(chatResp.chartPayload?.chartType).toBe('HORIZONTAL_BAR');

    // F5 session reload persistence on ChatMessageDtoSchema
    const reloadedMsg = ChatMessageDtoSchema.parse({
      id: 'msg-admin-02',
      sessionId: 'sess-admin-01',
      seqNo: 2,
      senderType: ChatSenderType.AI_ASSISTANT,
      contentRedacted: 'Dưới đây là thống kê 3 ngày gần đây.',
      actionCards: [hitlCard],
      chartPayload,
      groundingStatus: 'TOOL_GROUNDED',
      createdAt: '2026-12-21T10:00:01.000Z',
    });
    expect(reloadedMsg.groundingStatus).toBe('TOOL_GROUNDED');
    expect(reloadedMsg.chartPayload?.chartId).toBe('chart-top-3d');
  });
});
