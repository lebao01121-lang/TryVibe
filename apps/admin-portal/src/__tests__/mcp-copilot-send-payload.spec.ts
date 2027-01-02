import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ChatChannel,
  ChatSenderType,
  ChatSessionStatus,
  CopilotChartType,
  CopilotChartValueUnit,
  CopilotGroundingStatus,
  type ChatSessionDetailDto,
} from '@atelier/contracts';
import {
  extractChatResponseFromSendPayload,
  hydrateSessionDetailToState,
} from '@/components/McpCopilotDrawer';

describe('McpCopilotDrawer — chatResponse Unwrapping & Empty Bubble Guard', () => {
  it('extracts reply, chartPayload, toolTraces, citations, modelUsed and tokensPerSec from POST /sessions/:id/messages raw.chatResponse envelope', () => {
    const rawSendPayload: Record<string, unknown> = {
      session: {
        id: 'a389fc93-9d9d-41b5-bf3e-9d1ced53a6e1',
        sessionCode: 'ADM-20261222-EB72DC',
        channel: ChatChannel.ADMIN_MCP,
        status: ChatSessionStatus.ACTIVE,
      },
      userMessage: {
        id: 'msg-user-01',
        contentRedacted: 'xuất doanh thu hôm nay',
      },
      assistantMessage: {
        id: 'msg-ai-01',
        traceId: 'trace-rev-today-01',
        contentRedacted:
          'Báo cáo doanh thu hôm nay: Tổng doanh thu thuần **4.250.000 ₫** trên **8 đơn hàng**.',
        modelName: 'qwen3.5:4b',
        actionCards: [],
        ragCitations: [],
      },
      toolTraces: [
        {
          id: 'tr-01',
          toolName: 'admin_get_revenue_pnl_chart',
          status: 'SUCCESS',
          hitlRequired: false,
          latencyMs: 38,
          createdAt: '2026-12-29T13:30:00.000Z',
        },
      ],
      chatResponse: {
        sessionId: 'a389fc93-9d9d-41b5-bf3e-9d1ced53a6e1',
        correlationId: 'corr-01',
        traceId: 'trace-rev-today-01',
        reply:
          'Báo cáo doanh thu hôm nay: Tổng doanh thu thuần **4.250.000 ₫** trên **8 đơn hàng**.',
        tierUsed: 2,
        modelUsed: 'qwen3.5:4b',
        aiProvider: 'ollama',
        tokensPerSec: 42.6,
        cacheHit: false,
        fallbackUsed: false,
        guardrailBlocked: false,
        groundingStatus: CopilotGroundingStatus.TOOL_GROUNDED,
        chartPayload: {
          chartId: 'rev-pnl-today',
          chartType: CopilotChartType.COMBO_BAR_LINE,
          titleVi: 'Doanh thu & Lợi nhuận gộp hôm nay',
          periodLabelVi: 'Hôm nay (Asia/Ho_Chi_Minh)',
          fromIso: '2026-12-29T00:00:00.000+07:00',
          toIso: '2026-12-29T23:59:59.999+07:00',
          primaryMetricLabelVi: 'Doanh thu thuần',
          secondaryMetricLabelVi: 'Lợi nhuận gộp',
          valueUnit: CopilotChartValueUnit.VND,
          points: [
            {
              key: '2026-12-29-12h',
              label: '12:00',
              primaryValue: 4_250_000,
              secondaryValue: 1_890_000,
            },
          ],
          kpis: [
            {
              labelVi: 'Doanh thu thuần',
              formattedValue: '4.250.000 ₫',
            },
          ],
        },
        citations: [
          {
            sourceId: 'bi-ledger-today',
            title: 'Sổ cái Đơn hàng & Thanh toán (Hôm nay)',
            snippet: '8 đơn hoàn tất · 4.250.000 ₫',
            score: 0.99,
          },
        ],
        actionCards: [],
      },
      aiMuted: false,
      skippedLlm: false,
    };

    const extracted = extractChatResponseFromSendPayload(
      rawSendPayload,
      'fallback-session',
    );

    assert.equal(extracted.hasRenderableContent, true);
    assert.equal(extracted.skippedLlm, false);
    assert.equal(extracted.aiMuted, false);
    assert.equal(extracted.userMessageId, 'msg-user-01');
    assert.equal(extracted.messageId, 'msg-ai-01');
    assert.equal(
      extracted.response.sessionId,
      'a389fc93-9d9d-41b5-bf3e-9d1ced53a6e1',
    );
    assert.ok(extracted.response.reply.includes('4.250.000 ₫'));
    assert.equal(extracted.response.modelUsed, 'qwen3.5:4b');
    assert.equal(extracted.response.tokensPerSec, 42.6);
    assert.equal(
      extracted.response.groundingStatus,
      CopilotGroundingStatus.TOOL_GROUNDED,
    );
    assert.ok(extracted.response.chartPayload);
    assert.equal(extracted.response.chartPayload.chartId, 'rev-pnl-today');
    assert.equal(extracted.response.chartPayload.points.length, 1);
    // Falls back to top-level raw.toolTraces when chatResponse.toolTraces is omitted
    assert.equal(extracted.response.toolTraces.length, 1);
    assert.equal(
      extracted.response.toolTraces[0]?.toolName,
      'admin_get_revenue_pnl_chart',
    );
    assert.equal(extracted.response.toolTraces[0]?.authorized, true);
    assert.equal(extracted.response.citations.length, 1);
  });

  it('flags muted / skippedLlm or completely empty 200 responses as non-renderable and skips blank DB assistant messages during hydration', () => {
    const mutedPayload: Record<string, unknown> = {
      session: {
        id: 'a389fc93-9d9d-41b5-bf3e-9d1ced53a6e1',
        status: ChatSessionStatus.AGENT_HANDLING,
      },
      userMessage: {
        id: 'msg-user-muted-02',
        contentRedacted: 'xuất doanh thu hôm nay',
      },
      assistantMessage: null,
      chatResponse: null,
      toolTraces: [],
      aiMuted: true,
      skippedLlm: true,
    };

    const extractedMuted = extractChatResponseFromSendPayload(
      mutedPayload,
      'fallback-session',
    );
    assert.equal(extractedMuted.skippedLlm, true);
    assert.equal(extractedMuted.aiMuted, true);
    assert.equal(extractedMuted.hasRenderableContent, false);
    assert.equal(extractedMuted.userMessageId, 'msg-user-muted-02');

    const emptyPayload = extractChatResponseFromSendPayload(
      {
        chatResponse: {
          reply: '   ',
          chartPayload: null,
          actionCards: [],
        },
        aiMuted: false,
        skippedLlm: false,
      },
      'fallback-session',
    );
    assert.equal(emptyPayload.hasRenderableContent, false);

    // hydrateSessionDetailToState filters out corrupted/blank AI_ASSISTANT rows while keeping valid ones
    const mockDetail = {
      session: {
        id: 'sess-01',
        sessionCode: 'ADM-TEST-01',
        channel: ChatChannel.ADMIN_MCP,
        status: ChatSessionStatus.ACTIVE,
        modelName: 'qwen3.5:4b',
      },
      messages: [
        {
          id: 'u-1',
          sessionId: 'sess-01',
          senderType: ChatSenderType.USER,
          contentRedacted: 'xuất doanh thu hôm nay',
          actionCards: [],
          ragCitations: [],
          createdAt: '2026-12-29T13:26:00.000Z',
        },
        {
          id: 'a-blank',
          sessionId: 'sess-01',
          senderType: ChatSenderType.AI_ASSISTANT,
          contentRedacted: '   ',
          chartPayload: null,
          actionCards: [],
          ragCitations: [],
          createdAt: '2026-12-29T13:26:01.000Z',
        },
        {
          id: 'a-valid',
          sessionId: 'sess-01',
          senderType: ChatSenderType.AI_ASSISTANT,
          contentRedacted: 'Doanh thu thuần hôm nay đạt 4.250.000 ₫.',
          chartPayload: null,
          actionCards: [],
          ragCitations: [],
          createdAt: '2026-12-29T13:26:02.000Z',
        },
      ],
      toolTraces: [],
      feedbackAnnotations: [],
      handoverEvents: [],
    } as unknown as ChatSessionDetailDto;

    const hydrated = hydrateSessionDetailToState(mockDetail);
    assert.equal(hydrated.turns.length, 2);
    assert.deepEqual(
      hydrated.turns.map((t) => t.id),
      ['u-1', 'a-valid'],
    );
  });
});
