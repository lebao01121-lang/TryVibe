import { Role } from '@atelier/contracts';
import { describe, expect, it } from 'vitest';
import type { BffPassThroughClient } from './bff-client.js';
import type { McpCopilotConfig } from './config.js';
import { extractSkuCodesFromPrompt } from './nhap-ai-v2.js';
import { parsePurchaseNumbers, planActionFromRequest } from './orchestrator.js';
import type { CopilotRagService } from './rag-service.js';
import { createLiveToolExecutors } from './tools.js';

const NAME = 'Quần Culottes Linen Hữu Cơ';
const CODE = 'AT-AOCALE-C1-M';
const SKU_ID = '86f73860-abcd-4361-87f1-41a47c66aa9a';

describe('parsePurchaseNumbers', () => {
  it.each([
    [`Tạo đơn nhập hàng nháp: 12 ${NAME} size M, đơn giá 500000 đồng`, 12, 500_000],
    [`nhap 10 cai Quan Culottes Linen Huu Co size M gia 900k`, 10, 900_000],
    [`Lập nháp PO ${NAME} size M, số lượng: 1.200, giá 1tr2`, 1_200, 1_200_000],
    [`15 cái mã ${CODE}, giá nhập 1,25 triệu`, 15, 1_250_000],
    [`đặt nhập 8 ${CODE}, 560.000đ/cái`, 8, 560_000],
    [`nhập ${NAME} size M x10, giá 1tr250`, 10, 1_250_000],
    [`nhập ${NAME} size M 10 cái x 562,5k`, 10, 562_500],
    [`${NAME} size M còn 3 cái, giá bán 1.550.000đ, nhập thêm 20 cái giá 500.000đ`, 20, 500_000],
    [`Nhập 10 cái ${CODE} giá 500k, tổng 5 triệu, ngân sách 20 triệu`, 10, 500_000],
    [`${CODE} tồn kho còn 2 cái, bán 5 sp/ngày, lập nháp nhập thêm`, undefined, undefined],
    [`Lập nháp NHAP_AI v2 cho SKU ${CODE}`, undefined, undefined],
    [`nhập thêm ${NAME} đủ bán 14 ngày theo bảng giá 2026`, undefined, undefined],
  ])('reads "%s"', (message, quantity, requestedUnitCostVnd) => {
    expect(parsePurchaseNumbers(message, [NAME, CODE])).toEqual({
      ...(quantity ? { quantity } : {}),
      ...(requestedUnitCostVnd ? { requestedUnitCostVnd } : {}),
    });
  });

  it('asks when a sentence has two quantities or two prices', () => {
    expect(() => parsePurchaseNumbers(`15 cái ${CODE} và 10 cái ${NAME}`, [CODE, NAME])).toThrow(
      '15 và 10',
    );
    expect(() => parsePurchaseNumbers(`10 cái ${CODE}, giá 500k hoặc giá 450k`, [CODE])).toThrow(
      '500.000 và 450.000',
    );
  });

  // The Admin Portal's own 1-click prompts also carry stock levels, days and sales rates
  it.each([
    [
      `Lập nháp PO NHAP_AI bổ sung khoảng 25 chiếc cho sản phẩm "Áo Cardigan" (SKU ${CODE}, màu Kem, size M) dựa trên tín hiệu Phòng Thử Đồ AI (26 lượt ướm, tỷ lệ thêm giỏ 61.5%, tồn kho khả dụng hiện tại: 2).`,
      25,
    ],
    [
      `Chạy công cụ suggest_nhap_ai_from_tryon_demand và lập đề xuất nhập hàng NHAP_AI-AOCALE-M (trạng thái NHAP_AI chờ duyệt HITL) cho mẫu "Áo Cardigan" (Kem · Size M, SKU ${CODE}): 54 lượt thử đồ AI (gồm 3 lượt LIVE_VIDEO_HOTSWAP) nhưng tồn kho còn 2 (cầu/tồn 27x). Đề xuất nhập 35 chiếc.`,
      35,
    ],
    [
      `Tổng hợp toàn bộ hàng chờ tín hiệu thử đồ cao / tồn kho thấp bằng suggest_nhap_ai_from_tryon_demand và lập phiếu nhập hàng NHAP_AI chờ Quản trị viên phê duyệt (HITL): NHAP_AI-AOCALE-M (${CODE} · Kem Size M: 54 lượt thử / tồn 2 -> đề xuất +35).`,
      undefined,
    ],
    [
      `Lập nháp NHAP_AI v2 cho SKU ${CODE} (skuId: ${SKU_ID}, sản phẩm "Áo Cardigan", size M, kho CENTRAL_WH): tồn khả dụng 2 <= ROP 13 (đang về 3, PO đang mở 0, bán TB 2.00 sp/ngày, độ lệch chuẩn σ=0.80, Lead Time NCC 5 ngày, DOI 1.0 ngày, STR 78.5%, GMROI 3.40x (EXCELLENT)). Hãy dùng bảng giá MOQ tier NCC hoặc WAC chuẩn từ ERP (tuyệt đối không giả định giá vốn) và tạo đơn nhập nháp NHAP_AI chờ duyệt HITL.`,
      undefined,
    ],
  ])(
    'takes only the code and the suggested quantity from a 1-click prompt (%#)',
    (message, quantity) => {
      expect(extractSkuCodesFromPrompt(message)).toEqual([CODE]);
      expect(parsePurchaseNumbers(message, [CODE])).toEqual(quantity ? { quantity } : {});
    },
  );
});

describe('planActionFromRequest', () => {
  it.each([
    ['Quy trình duyệt đơn nhập hàng như thế nào?', 'POLICY_RAG_QA'],
    ['Cho tôi biết quy trình nhập hàng', 'POLICY_RAG_QA'],
    ['NHAP_AI là gì', 'POLICY_RAG_QA'],
    [`Tạo đơn nhập hàng theo đúng quy trình cho ${NAME} size M`, 'PO_DRAFT_ONLY'],
    [`Tạo đơn nhập hàng nháp: 12 ${NAME} size M`, 'PO_DRAFT_ONLY'],
    [
      'Kiểm tra các sản phẩm đang được thử đồ AI nhiều trong tuần qua mà tồn kho thấp và lập nháp đơn nhập hàng',
      'DEMAND_AND_PO_DRAFT',
    ],
  ])('"%s" -> %s', (message, plan) => {
    expect(planActionFromRequest(message)).toBe(plan);
  });
});

describe('stock and try-on numbers', () => {
  const row = (warehouseCode: string, availableQty: number) => ({
    skuId: SKU_ID,
    skuCode: CODE,
    warehouseCode,
    availableQty,
    safetyThreshold: 3,
  });
  const rows = [row('HN_ATELIER', 9), row('CENTRAL_WH', 2), row('HCM_SHOWROOM', 7)];
  const executors = createLiveToolExecutors(
    {
      getJson: async (path: string) => ({
        ok: true,
        status: 200,
        data: { items: /stock-levels|nhap-ai-inputs/.test(path) ? rows : [] },
      }),
      postJson: async (_path: string, body: unknown) => ({ ok: true, status: 201, data: body }),
    } as unknown as BffPassThroughClient,
    { resolveCitations: async () => [] } as unknown as CopilotRagService,
    { defaultSupplierId: 'sup-a' } as McpCopilotConfig,
  );

  it('drafts a purchase from the stock of the receiving warehouse', async () => {
    const draft = (warehouseCode?: string) =>
      executors.createPurchaseOrderDraft(
        {
          warehouseCode,
          rationale: 'test',
          items: [{ skuCode: CODE, quantity: 5, unitCostVnd: 500_000 }],
        },
        [Role.SUPER_ADMIN],
      );
    expect((await draft()).rationale).toContain('Tồn 2 ');
    expect((await draft('HN_ATELIER')).rationale).toContain('Tồn 9 ');
  });

  it('reports no try-ons when nobody has tried anything', async () => {
    const demand = await executors.getTryOnDemandAnalytics({}, [Role.SUPER_ADMIN]);
    expect(demand.signals).toMatchObject([
      { skuCode: CODE, tryOnSessions: 0, addToCartCount: 0, currentAvailableQty: 2 },
    ]);
    expect(demand.highDemandLowStock).toEqual([]);
    expect(demand.signalCounts.MO_PHONG_THU).toBe(0);
  });
});
