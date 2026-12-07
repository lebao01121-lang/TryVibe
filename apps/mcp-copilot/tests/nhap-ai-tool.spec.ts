import { afterEach, describe, expect, it, vi } from 'vitest';
import { AiSecurityHarness } from '@atelier/ai-harness';
import { Role } from '@atelier/contracts';
import { loadConfig } from '../src/config.js';
import type { BffPassThroughClient } from '../src/bff-client.js';
import type { CopilotRagService } from '../src/rag-service.js';
import {
  SUGGEST_NHAP_AI_TRYON_DEMAND_TOOL_NAME,
  createLiveToolExecutors,
  registerAtelierMcpTools,
} from '../src/tools.js';

describe('Stage 4 MCP Copilot NHAP_AI Try-On Demand Tool (suggest_nhap_ai_from_tryon_demand)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function createHarnessAndExecutors() {
    const config = {
      ...loadConfig(),
      aiTryonServiceUrl: 'http://127.0.0.1:4009',
      internalServiceSecret: 'test-internal-secret',
    };
    const bffClient = {
      getJson: vi.fn(),
      postJson: vi.fn(),
    } as unknown as BffPassThroughClient;
    const ragService = {
      resolveCitations: vi.fn().mockResolvedValue([
        {
          sourceId: 'rag_doc_nhap_ai_hitl_sop',
          title: 'SOP NHAP_AI HITL',
          snippet: 'Mọi đề xuất NHAP_AI bắt buộc Admin duyệt (HITL).',
          score: 0.04,
        },
      ]),
    } as unknown as CopilotRagService;

    const executors = createLiveToolExecutors(bffClient, ragService, config);
    const harness = new AiSecurityHarness({
      defaultRole: Role.SUPER_ADMIN,
    });
    const mcpServer = registerAtelierMcpTools(harness, bffClient, ragService, executors);
    return { config, executors, harness, mcpServer };
  }

  it('calls AI_TRYON_SERVICE_URL/v1/tryon/demand-signals and formats HITL-locked NHAP_AI proposal', async () => {
    const { executors, harness } = createHarnessAndExecutors();

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new globalThis.Response(
        JSON.stringify({
          ok: true,
          generatedAt: '2026-12-01T12:00:00.000Z',
          draftPrefix: 'NHAP_AI',
          signals: [
            {
              spuId: 'spu-aodai-01',
              title: 'Áo Dài Lụa Bảo Lộc Cổ Đô',
              skuCode: 'AT-AODAI-C1-M',
              colorName: 'Xanh Cố Đô',
              size: 'M',
              tryonCount: 54,
              stockQty: 2,
              demandRatio: 27,
              recommendedQty: 35,
              priority: 'CRITICAL',
              draftCode: 'NHAP_AI-AODAI-M',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );

    const result = await executors.suggestNhapAiFromTryOnDemand(
      { limit: 10, minTryonCount: 5 },
      [Role.SUPER_ADMIN],
    );

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0]?.[0])).toBe(
      'http://127.0.0.1:4009/v1/tryon/demand-signals?limit=10',
    );
    expect(result.sourceMode).toBe('live-ai-tryon');
    expect(result.draftPrefix).toBe('NHAP_AI');
    expect(result.status).toBe('NHAP_AI');
    expect(result.requiresHumanApproval).toBe(true);
    expect(result.createdByActorType).toBe('AI_COPILOT');
    expect(result.totalRecommendedUnits).toBe(35);
    expect(result.proposals).toHaveLength(1);
    expect(result.proposals[0]?.draftCode).toBe('NHAP_AI-AODAI-M');

    // Verify tool is registered in AiSecurityHarness ToolRegistry
    expect(harness.toolRegistry.get(SUGGEST_NHAP_AI_TRYON_DEMAND_TOOL_NAME)).toBeDefined();
  });

  it('gracefully falls back when AI_TRYON_SERVICE_URL is offline while enforcing HITL NHAP_AI lock', async () => {
    const { executors } = createHarnessAndExecutors();

    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new Error('ECONNREFUSED'));

    const result = await executors.suggestNhapAiFromTryOnDemand(
      { limit: 5, operatorNote: 'Kiểm tra gấp cuối tuần' },
      [Role.WAREHOUSE_MANAGER],
    );

    expect(result.sourceMode).toBe('offline-fallback');
    expect(result.status).toBe('NHAP_AI');
    expect(result.draftPrefix).toBe('NHAP_AI');
    expect(result.requiresHumanApproval).toBe(true);
    expect(result.proposals.length).toBeGreaterThan(0);
    expect(result.proposals.every((p) => p.draftCode.startsWith('NHAP_AI'))).toBe(true);
  });
});
