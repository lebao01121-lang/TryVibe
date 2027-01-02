import { describe, expect, it } from 'vitest';
import { McpToolName, McpToolSchemas, Role } from '@atelier/contracts';
import {
  ADMIN_OUT_OF_SCOPE_GUIDANCE_VI,
  ADMIN_PENDING_PROPOSAL_SPEECH_FALLBACK_VI,
  AdminCopilotIntent,
  McpToolRegistry,
  authorizeToolCall,
  classifyAdminCopilotIntent,
  enforceAdminProposalSpeechGuard,
  enforceGroundingGuard,
  enforceHumanInTheLoop,
  normalizeAdminVietnameseQuery,
  parseAdminTimeRangeVi,
  sanitizeBrandAndTechOutput,
  type CallerAuthContext,
} from '../index';

function makeFakeJwt(payload: Record<string, unknown>): string {
  const header = Buffer.from(
    JSON.stringify({ alg: 'RS256', typ: 'JWT' }),
  ).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `Bearer ${header}.${body}.sig-test`;
}

function makeCaller(roles: Role[]): CallerAuthContext {
  return {
    bearerToken: makeFakeJwt({ sub: `usr-${roles[0]}`, roles }),
    userId: `usr-${roles[0]}`,
    roles,
    correlationId: 'corr-admin-intent-spec',
  };
}

describe('packages/ai-harness — Admin Vietnamese Normalizer, Asia/Ho_Chi_Minh Time Resolver & HITL Guards', () => {
  // Reference timestamp: Monday 2026-12-21 14:30:00+07:00 (07:30:00Z)
  const fixedNowVnMonday = new Date('2026-12-21T07:30:00.000Z');

  it('1. corrects typo "trong 3 ngày gần đây sản phẩn nào bán chạy nhất" -> "sản phẩm", classifies ADMIN_TOP_SELLING_PRODUCTS & resolves 3-day Asia/Ho_Chi_Minh window', () => {
    const prompt = 'trong 3 ngày gần đây sản phẩn nào bán chạy nhất';
    const norm = normalizeAdminVietnameseQuery(prompt);
    expect(norm.original).toBe(prompt);
    expect(norm.correctedVi).toContain('sản phẩm');
    expect(norm.correctedVi).not.toContain('sản phẩn');
    expect(norm.folded).toBe('trong 3 ngay gan day san pham nao ban chay nhat');

    const classified = classifyAdminCopilotIntent(prompt, {
      now: fixedNowVnMonday,
    });
    expect(classified.intent).toBe(AdminCopilotIntent.ADMIN_TOP_SELLING_PRODUCTS);
    expect(classified.suggestedToolName).toBe(
      McpToolName.ADMIN_GET_TOP_SELLING_PRODUCTS,
    );
    expect(classified.isLegacyDirectDraftCommand).toBe(false);
    expect(classified.timeRange.matchedExplicitly).toBe(true);
    expect(classified.timeRange.daysCount).toBe(3);
    expect(classified.timeRange.granularity).toBe('DAY');
    expect(classified.timeRange.dateFromYmd).toBe('2026-12-19');
    expect(classified.timeRange.dateToYmd).toBe('2026-12-21');
    expect(classified.timeRange.fromIso).toBe('2026-12-19T00:00:00.000+07:00');
    expect(classified.timeRange.toIso).toBe('2026-12-21T23:59:59.999+07:00');
    expect(classified.timeRange.prevDateFromYmd).toBe('2026-12-16');
    expect(classified.timeRange.prevDateToYmd).toBe('2026-12-18');
  });

  it('normalizes additional real-world Admin Vietnamese typos & shorthand without corrupting SKU codes', () => {
    const cases: Array<[string, string]> = [
      ['top ban san phan tháng này', 'top bán chạy sản phẩm tháng này'],
      ['xuat bieu do doanh số và lãi lỗ', 'xuat biểu đồ doanh thu và p&l'],
      ['đặt bù sp AT-SPL-01 và xả tồn', 'nhập hàng sản phẩm AT-SPL-01 và xả kho'],
      ['chuyển hàng giữa kho HN vào HCM', 'chuyển kho HN vào HCM'],
    ];

    for (const [raw, expectedFragment] of cases) {
      const res = normalizeAdminVietnameseQuery(raw);
      expect(res.correctedVi).toBe(expectedFragment);
    }
  });

  it('2. classifies "xuất biểu đồ doanh thu tuần vừa rồi" -> ADMIN_REVENUE_PNL_CHART with full 7-day Asia/Ho_Chi_Minh window & handles UTC+7 midnight rollover', () => {
    const prompt = 'xuất biểu đồ doanh thu tuần vừa rồi';
    const classified = classifyAdminCopilotIntent(prompt, {
      now: fixedNowVnMonday,
    });
    expect(classified.intent).toBe(AdminCopilotIntent.ADMIN_REVENUE_PNL_CHART);
    expect(classified.suggestedToolName).toBe(
      McpToolName.ADMIN_GET_REVENUE_PNL_CHART,
    );
    expect(classified.timeRange.matchedExplicitly).toBe(true);
    expect(classified.timeRange.daysCount).toBe(7);
    expect(classified.timeRange.granularity).toBe('DAY');
    // Previous calendar week Mon 2026-12-14 .. Sun 2026-12-20
    expect(classified.timeRange.dateFromYmd).toBe('2026-12-14');
    expect(classified.timeRange.dateToYmd).toBe('2026-12-20');
    expect(classified.timeRange.fromIso).toBe('2026-12-14T00:00:00.000+07:00');
    expect(classified.timeRange.toIso).toBe('2026-12-20T23:59:59.999+07:00');
    expect(classified.timeRange.prevDateFromYmd).toBe('2026-12-07');
    expect(classified.timeRange.prevDateToYmd).toBe('2026-12-13');

    // Late UTC night (2026-12-21T18:30:00Z) is already Tuesday 2026-12-22 01:30+07:00 in Ho Chi Minh City!
    const lateUtc = new Date('2026-12-21T18:30:00.000Z');
    const todayVn = parseAdminTimeRangeVi('doanh thu hôm nay', lateUtc);
    expect(todayVn.dateFromYmd).toBe('2026-12-22');
    expect(todayVn.dateToYmd).toBe('2026-12-22');
    expect(todayVn.daysCount).toBe(1);

    const yesterdayVn = parseAdminTimeRangeVi('doanh thu hôm qua', lateUtc);
    expect(yesterdayVn.dateFromYmd).toBe('2026-12-21');
    expect(yesterdayVn.dateToYmd).toBe('2026-12-21');

    const prevMonth = parseAdminTimeRangeVi(
      'thác lợi nhuận p&l tháng trước',
      fixedNowVnMonday,
    );
    expect(prevMonth.dateFromYmd).toBe('2026-11-01');
    expect(prevMonth.dateToYmd).toBe('2026-11-30');
    expect(prevMonth.daysCount).toBe(30);

    const explicitDmy = parseAdminTimeRangeVi(
      'doanh thu từ 05/12/2026 đến 11/12/2026',
      fixedNowVnMonday,
    );
    expect(explicitDmy.dateFromYmd).toBe('2026-12-05');
    expect(explicitDmy.dateToYmd).toBe('2026-12-11');
    expect(explicitDmy.daysCount).toBe(7);

    const defaultRange = parseAdminTimeRangeVi(
      'top sản phẩm bán chạy nhất',
      fixedNowVnMonday,
    );
    expect(defaultRange.matchedExplicitly).toBe(false);
    expect(defaultRange.explicit).toBe(false);
    expect(defaultRange.daysCount).toBe(7);
  });

  it('3. classifies all 3 BI intents & 5 HITL admin_propose_* intents accurately while separating isLegacyDirectDraftCommand for stage9b-nhap-ai-v2.spec.ts', () => {
    // Operational bottlenecks
    const bottlenecks = classifyAdminCopilotIntent(
      'điểm nghẽn đơn & rma chờ duyệt đầu ca',
      { now: fixedNowVnMonday },
    );
    expect(bottlenecks.intent).toBe(
      AdminCopilotIntent.ADMIN_OPERATIONAL_BOTTLENECKS,
    );
    expect(bottlenecks.suggestedToolName).toBe(
      McpToolName.ADMIN_GET_OPERATIONAL_BOTTLENECKS_DIGEST,
    );

    // Natural HITL Proposal 1: Restock PO (isLegacyDirectDraftCommand = false)
    const naturalRestock = classifyAdminCopilotIntent(
      'lập đơn nhập bù cho các mẫu bán chạy sắp hết',
      { now: fixedNowVnMonday },
    );
    expect(naturalRestock.intent).toBe(
      AdminCopilotIntent.ADMIN_PROPOSE_RESTOCK_PO,
    );
    expect(naturalRestock.suggestedToolName).toBe(
      McpToolName.ADMIN_PROPOSE_RESTOCK_PO,
    );
    expect(naturalRestock.isLegacyDirectDraftCommand).toBe(false);

    // Legacy Stage 9B Direct PO Draft (isLegacyDirectDraftCommand = true)
    const legacyNhapAi = classifyAdminCopilotIntent(
      'Lập nháp NHAP_AI v2 cho SKU AT-AOBLLI-C1-M',
      { now: fixedNowVnMonday },
    );
    expect(legacyNhapAi.intent).toBe(
      AdminCopilotIntent.ADMIN_PROPOSE_RESTOCK_PO,
    );
    expect(legacyNhapAi.isLegacyDirectDraftCommand).toBe(true);
    expect(legacyNhapAi.legacyActionHint).toBe('PO_DRAFT_ONLY');

    // Natural HITL Proposal 2: Stock Transfer
    const stockTransfer = classifyAdminCopilotIntent(
      'đề xuất luân chuyển tồn kho từ Hà Nội vào HCM',
      { now: fixedNowVnMonday },
    );
    expect(stockTransfer.intent).toBe(
      AdminCopilotIntent.ADMIN_PROPOSE_STOCK_TRANSFER,
    );
    expect(stockTransfer.suggestedToolName).toBe(
      McpToolName.ADMIN_PROPOSE_STOCK_TRANSFER,
    );
    expect(stockTransfer.isLegacyDirectDraftCommand).toBe(false);

    // Natural HITL Proposal 3: Promotion / Clearance (isLegacyDirectDraftCommand = false)
    const naturalPromo = classifyAdminCopilotIntent(
      'tạo mã giảm giá 15% xả hàng tồn lâu',
      { now: fixedNowVnMonday },
    );
    expect(naturalPromo.intent).toBe(
      AdminCopilotIntent.ADMIN_PROPOSE_PROMOTION_OR_CLEARANCE,
    );
    expect(naturalPromo.suggestedToolName).toBe(
      McpToolName.ADMIN_PROPOSE_PROMOTION_OR_CLEARANCE,
    );
    expect(naturalPromo.isLegacyDirectDraftCommand).toBe(false);

    // Legacy Stage 9B Direct Clearance Draft (isLegacyDirectDraftCommand = true)
    const legacyClearance = classifyAdminCopilotIntent(
      'Gợi ý xả kho CLEARANCE_ODD_SIZE cho SKU AT-AOBLLI-C1-XL',
      { now: fixedNowVnMonday },
    );
    expect(legacyClearance.intent).toBe(
      AdminCopilotIntent.ADMIN_PROPOSE_PROMOTION_OR_CLEARANCE,
    );
    expect(legacyClearance.isLegacyDirectDraftCommand).toBe(true);
    expect(legacyClearance.legacyActionHint).toBe('CLEARANCE_CAMPAIGN_DRAFT');

    // Natural HITL Proposal 4: RMA / Exception Refund Resolution
    const rmaProposal = classifyAdminCopilotIntent(
      'đề xuất duyệt đổi trả và hoàn tiền ngoại lệ kèm điều chỉnh HĐĐT 1C26TTR cho đơn ORD-2026-0019',
      { now: fixedNowVnMonday },
    );
    expect(rmaProposal.intent).toBe(
      AdminCopilotIntent.ADMIN_PROPOSE_RMA_OR_REFUND,
    );
    expect(rmaProposal.suggestedToolName).toBe(
      McpToolName.ADMIN_PROPOSE_RMA_OR_REFUND_RESOLUTION,
    );
    expect(rmaProposal.isLegacyDirectDraftCommand).toBe(false);

    // Natural HITL Proposal 5: Catalog SKU QC Hold or RAG Rule Governance
    const catalogProposal = classifyAdminCopilotIntent(
      'đề xuất tạm ẩn sản phẩm kiểm tra chất lượng SKU AT-DMLU-C1-S',
      { now: fixedNowVnMonday },
    );
    expect(catalogProposal.intent).toBe(
      AdminCopilotIntent.ADMIN_PROPOSE_CATALOG_OR_RAG,
    );
    expect(catalogProposal.suggestedToolName).toBe(
      McpToolName.ADMIN_PROPOSE_CATALOG_OR_RAG_GOVERNANCE,
    );

    const ragProposal = classifyAdminCopilotIntent(
      'đề xuất bổ sung quy tắc rag về bảo hành khuy cúc bọc lụa',
      { now: fixedNowVnMonday },
    );
    expect(ragProposal.intent).toBe(
      AdminCopilotIntent.ADMIN_PROPOSE_CATALOG_OR_RAG,
    );

    // Legacy read-only / image tools & pure policy questions return NONE
    expect(
      classifyAdminCopilotIntent(
        'Kiểm định ảnh phẳng 768x1024 tách nền cho áo blazer',
      ).intent,
    ).toBe(AdminCopilotIntent.NONE);
    expect(
      classifyAdminCopilotIntent(
        'Phân tích tỷ lệ hoàn tiền và lỗi form trong 30 ngày qua',
      ).intent,
    ).toBe(AdminCopilotIntent.NONE);
    expect(
      classifyAdminCopilotIntent('Quy trình duyệt đơn NHAP_AI là gì?').intent,
    ).toBe(AdminCopilotIntent.NONE);
  });

  it('4. enforceGroundingGuard on ADMIN_MCP recognizes executedDataToolsCount >= 1 as TOOL_GROUNDED (even with 0 orders) and emits ADMIN_OUT_OF_SCOPE_GUIDANCE_VI when ungrounded', () => {
    // 0-order legitimate SQL BI result -> MUST stay GROUNDED / TOOL_GROUNDED, never NO_GROUNDED_EVIDENCE
    const zeroOrderBiTurn = enforceGroundingGuard({
      channel: 'ADMIN_MCP',
      executedDataToolsCount: 1,
      reply:
        'Trong 3 ngày gần đây (19/12 – 21/12), hệ thống ghi nhận **0 đơn hàng** phát sinh doanh thu (0₫).',
      userQuery: 'trong 3 ngày gần đây sản phẩn nào bán chạy nhất',
      evidenceText: '',
      topRrfScore: 0,
      hasVerifiedToolEvidence: false,
      hasGroundedRagHit: false,
    });
    expect(zeroOrderBiTurn.status).toBe('GROUNDED');
    expect(zeroOrderBiTurn.flag).toBe('OK');
    expect(zeroOrderBiTurn.groundingStatus).toBe('TOOL_GROUNDED');
    expect(zeroOrderBiTurn.reply).toContain('0 đơn hàng');
    expect(zeroOrderBiTurn.reply).not.toContain('cẩm nang');

    // Out-of-scope Admin turn without tool or RAG evidence -> returns ADMIN_OUT_OF_SCOPE_GUIDANCE_VI (zero retail copy)
    const ungroundedAdminTurn = enforceGroundingGuard({
      channel: 'ADMIN_MCP',
      executedDataToolsCount: 0,
      reply:
        'Chưa tìm thấy dẫn chứng chính sách khớp trực tiếp trong kho tri thức (NO_GROUNDED_EVIDENCE). Vui lòng nêu rõ chủ đề (RMA đổi size, bảo quản vải, quy trình NHAP_AI hoặc bảng size).',
      userQuery: 'dự báo thời tiết ngày mai tại Hà Nội',
      evidenceText: '',
      topRrfScore: 0.005,
      hasVerifiedToolEvidence: false,
      hasGroundedRagHit: false,
    });
    expect(ungroundedAdminTurn.status).toBe('ABSTAIN_NO_HALLUCINATION');
    expect(ungroundedAdminTurn.flag).toBe('NO_GROUNDED_EVIDENCE');
    expect(ungroundedAdminTurn.groundingStatus).toBe('UNGROUNDED');
    expect(ungroundedAdminTurn.reply).toBe(ADMIN_OUT_OF_SCOPE_GUIDANCE_VI);
    expect(ungroundedAdminTurn.reply).not.toContain('bảo quản vải');
    expect(ungroundedAdminTurn.reply).not.toContain('bảng size');

    // sanitizeBrandAndTechOutput on ADMIN_MCP never emits "(chưa có trong cẩm nang tư vấn)"
    const scrubbedAdmin = sanitizeBrandAndTechOutput(
      'Kết quả tra cứu (NO_GROUNDED_EVIDENCE)',
      'ADMIN_MCP',
    );
    expect(scrubbedAdmin).not.toContain('cẩm nang tư vấn');
    expect(scrubbedAdmin).not.toContain('NO_GROUNDED_EVIDENCE');
  });

  it('5. enforceAdminProposalSpeechGuard intercepts premature execution claims while preserving advisory proposal replies', () => {
    const prematureReplies = [
      'Tôi đã tạo đơn nhập hàng thành công cho 76 chiếc Áo Blazer Linen.',
      'Hệ thống đã kích hoạt mã giảm giá 15% cho nhóm hàng tồn lâu.',
      'Tôi đã hoàn tiền xong cho đơn hàng ORD-2026-0019.',
      'Đã chuyển kho xong 15 sản phẩm từ Hà Nội vào TP.HCM.',
      'Đã cập nhật trạng thái sản phẩm xong trên cửa hàng.',
    ];

    for (const badReply of prematureReplies) {
      const guarded = enforceAdminProposalSpeechGuard(badReply, true);
      expect(guarded.rewritten, `Expected rewrite for: ${badReply}`).toBe(true);
      expect(guarded.reply).toBe(ADMIN_PENDING_PROPOSAL_SPEECH_FALLBACK_VI);
      expect(guarded.violations.length).toBeGreaterThan(0);
    }

    // Properly framed advisory reply is preserved intact
    const validAdvisory =
      'Tôi đã lập thẻ đề xuất đơn nhập hàng 76 chiếc SKU AT-AOBLLI-C1-M chờ Quản trị viên phê duyệt bên dưới. Sau khi Quản trị viên bấm Phê duyệt kèm 2FA, hệ thống sẽ tạo PO chính thức.';
    const kept = enforceAdminProposalSpeechGuard(validAdvisory, true);
    expect(kept.rewritten).toBe(false);
    expect(kept.reply).toBe(validAdvisory);

    // When no pending approval card is present, reply is untouched
    const noPending = enforceAdminProposalSpeechGuard(
      'Đã tạo đơn nhập hàng thành công.',
      false,
    );
    expect(noPending.rewritten).toBe(false);

    // enforceHumanInTheLoop preserves PENDING_ADMIN_APPROVAL while still forcing NHAP_AI on forged APPROVED drafts
    const lockedPending = enforceHumanInTheLoop({
      proposalId: 'prop-1',
      status: 'PENDING_ADMIN_APPROVAL' as const,
      bypassApproval: true,
    });
    expect(lockedPending.status).toBe('PENDING_ADMIN_APPROVAL');
    expect(lockedPending.requiresHumanApproval).toBe(true);
    expect('bypassApproval' in lockedPending).toBe(false);
  });

  it('6. authorizes and converts all 8 new Admin MCP tools cleanly via authorizeToolCall and McpToolRegistry.toOllamaTools("ADMIN")', () => {
    const superAdmin = makeCaller([Role.SUPER_ADMIN]);
    const warehouseMgr = makeCaller([Role.WAREHOUSE_MANAGER]);
    const catalogOp = makeCaller([Role.CATALOG_AI_OPERATOR]);
    const orderStaff = makeCaller([Role.ORDER_STAFF]);
    const customer = makeCaller([Role.CUSTOMER]);

    const newAdminTools: readonly McpToolName[] = [
      McpToolName.ADMIN_GET_TOP_SELLING_PRODUCTS,
      McpToolName.ADMIN_GET_REVENUE_PNL_CHART,
      McpToolName.ADMIN_GET_OPERATIONAL_BOTTLENECKS_DIGEST,
      McpToolName.ADMIN_PROPOSE_RESTOCK_PO,
      McpToolName.ADMIN_PROPOSE_STOCK_TRANSFER,
      McpToolName.ADMIN_PROPOSE_PROMOTION_OR_CLEARANCE,
      McpToolName.ADMIN_PROPOSE_RMA_OR_REFUND_RESOLUTION,
      McpToolName.ADMIN_PROPOSE_CATALOG_OR_RAG_GOVERNANCE,
    ];

    const reg = new McpToolRegistry();
    for (const toolName of newAdminTools) {
      expect(authorizeToolCall(toolName, superAdmin).allowed).toBe(true);
      expect(authorizeToolCall(toolName, customer).allowed).toBe(false);

      const def = McpToolSchemas[toolName];
      reg.register({
        name: def.name,
        description: def.description,
        classification: def.mode,
        scope: def.audience,
        allowedRoles: [
          Role.SUPER_ADMIN,
          Role.WAREHOUSE_MANAGER,
          Role.CATALOG_AI_OPERATOR,
          Role.ORDER_STAFF,
        ],
        requiredPermissions: def.requiredPermissions,
        inputSchema: def.input,
        outputSchema: def.output,
        handler: async () => {
          throw new Error('schema-only test');
        },
      });
    }

    // Fine-grained RBAC checks across specialized roles
    expect(
      authorizeToolCall(McpToolName.ADMIN_PROPOSE_RESTOCK_PO, warehouseMgr)
        .allowed,
    ).toBe(true);
    expect(
      authorizeToolCall(McpToolName.ADMIN_PROPOSE_STOCK_TRANSFER, warehouseMgr)
        .allowed,
    ).toBe(true);
    expect(
      authorizeToolCall(McpToolName.ADMIN_PROPOSE_RESTOCK_PO, orderStaff)
        .allowed,
    ).toBe(false);
    expect(
      authorizeToolCall(
        McpToolName.ADMIN_PROPOSE_PROMOTION_OR_CLEARANCE,
        catalogOp,
      ).allowed,
    ).toBe(true);
    expect(
      authorizeToolCall(
        McpToolName.ADMIN_PROPOSE_PROMOTION_OR_CLEARANCE,
        orderStaff,
      ).allowed,
    ).toBe(false);
    expect(
      authorizeToolCall(McpToolName.ADMIN_GET_REVENUE_PNL_CHART, orderStaff)
        .allowed,
    ).toBe(false);
    expect(
      authorizeToolCall(McpToolName.ADMIN_GET_REVENUE_PNL_CHART, catalogOp)
        .allowed,
    ).toBe(true);
    expect(
      authorizeToolCall(McpToolName.ADMIN_GET_TOP_SELLING_PRODUCTS, catalogOp)
        .allowed,
    ).toBe(true);

    const ollamaTools = reg.toOllamaTools('ADMIN');
    expect(ollamaTools).toHaveLength(8);
    for (const t of ollamaTools) {
      expect(t.type).toBe('function');
      expect(t.function.parameters.type).toBe('object');
    }
  });
});
